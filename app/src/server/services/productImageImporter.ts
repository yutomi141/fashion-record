import { IMAGE_PREFIX, LIMITS } from "../../shared/domain";
import { AppError, notFound } from "../errors";

// 商品画像の取り込み（要件定義書 4.7）。商品ページか画像の URL から画像を取得し、R2 の items/<uuid> に保存する。
// サーバーが外へ取りに行く処理なので、取得先を厳しく限る:
// - https だけ。ポートは既定（443）だけ。ユーザー情報を含む URL は拒否
// - ホスト名が IP アドレスの直書き・localhost・内部向けの名前（.local、.internal など）・ドットの無い名前は拒否
// - リダイレクトは自分でたどり、行き先ごとに同じ検査をする（回数に上限）
// - 画像は JPEG・PNG・WebP だけ（中身の先頭のバイトでも確かめる）、8MB まで。HTML は 1MB までしか読まない
// - 同じ URL は再取得せず、前の結果を返す（product_images）

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export const MAX_REDIRECTS = 5;
export const IMAGE_MAX_BYTES = LIMITS.uploadBytes;
export const HTML_MAX_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// 取得先に名乗る名前（利用者の情報は含めない）
const USER_AGENT = "Mozilla/5.0 (compatible; fukulog-image-import/1.0)";

// 内部向けに使われるホスト名の末尾
const BLOCKED_SUFFIXES = [
  ".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".localdomain",
  ".home.arpa", ".private", ".test", ".invalid", ".example", ".onion",
];

type ImageType = "image/jpeg" | "image/png" | "image/webp";
const IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"];
const HTML_TYPES = ["text/html", "application/xhtml+xml"];
// og:image を探す順
const IMAGE_META_NAMES = ["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"];

export type ItemImageOutcome = "attached" | "already" | "kept";

export type ImportResult = {
  imageKey: string;
  sourceUrl: string;
  imageUrl: string;
  contentType: string;
  bytes: number;
  reused: boolean;
  itemId: string | null;
  itemImage: ItemImageOutcome | null;
};

type ProductImageRow = { url: string; image_key: string; image_url: string; content_type: string; bytes: number };

// 取得先として認めるかを確かめる。認めなければ、理由の文で失敗する
export function checkFetchTarget(url: URL): void {
  if (url.protocol !== "https:") throw new AppError(400, "取得先は https:// の URL だけにする");
  if (url.username || url.password) throw new AppError(400, "ユーザー名やパスワードを含む URL からは取得しない");
  if (url.port !== "") throw new AppError(400, "既定（443）以外のポートからは取得しない");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || /\.\d+$/.test(host)) {
    throw new AppError(400, "IP アドレスを直接書いた URL からは取得しない");
  }
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new AppError(400, `内部向けのアドレス（${host}）からは取得しない`);
  }
}

export function parseTargetUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AppError(400, "URL の形が正しくない");
  }
  url.hash = "";
  checkFetchTarget(url);
  return url;
}

// 先頭のバイトから画像の種類を決める。サーバーが名乗る Content-Type は信用しない
export function sniffImageType(bytes: Uint8Array): ImageType | null {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

const decodeEntities = (value: string) =>
  value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

// ユニクロと GU の商品ページは、画像の指定（og:image）を表示のあとで組み立てるため、サーバーが読むページには無い。
// 画像の URL は商品番号（E の後の 6 桁）と色の番号（colorDisplayCode）で決まるので、ページを読まずに組み立てる。
// 色の番号が URL に無いときは決められないので null を返す（ページを読みにいき、失敗の文で案内する）
const UNIQLO_FAMILY: Record<string, string> = { "www.uniqlo.com": "UQ", "www.gu-global.com": "GU" };
const UNIQLO_PRODUCT_PATH = /^\/jp\/ja\/products\/E(\d{6})-\d{3}(?:\/\d{2})?\/?$/;
const COLOR_CODE = /^\d{2}$/;

export function knownImageUrl(url: URL): URL | null {
  const brand = UNIQLO_FAMILY[url.hostname];
  if (!brand) return null;
  const code = UNIQLO_PRODUCT_PATH.exec(url.pathname)?.[1];
  const color = url.searchParams.get("colorDisplayCode");
  if (!code || !color || !COLOR_CODE.test(color)) return null;
  return new URL(`https://image.uniqlo.com/${brand}/ST3/jp/imagesgoods/${code}/item/jpgoods_${color}_${code}_3x4.jpg`);
}

// 商品ページから画像を取れないと分かっているサイトの案内（取得に失敗したときの文に足す）
export function shopHint(url: URL): string | null {
  const host = url.hostname;
  if (host === "zozo.jp" || host.endsWith(".zozo.jp")) {
    return "ZOZOTOWN の商品ページはサーバーから読めないので、ページに出ている商品画像の URL（https://c.imgz.jp/…）を渡す";
  }
  if (UNIQLO_FAMILY[host]) {
    return "商品ページの URL に色の番号（colorDisplayCode=06 など）を付けて渡すか、商品画像の URL（https://image.uniqlo.com/…）を渡す";
  }
  return null;
}

// HTML の meta から商品画像の URL を探す（og:image を優先）
export function findOgImage(html: string): string | null {
  const found = new Map<string, string>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const match of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs.set((match[1] ?? "").toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
    }
    const key = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
    const content = attrs.get("content");
    if (key && content && !found.has(key)) found.set(key, decodeEntities(content.trim()));
  }
  for (const name of IMAGE_META_NAMES) {
    const value = found.get(name);
    if (value) return value;
  }
  return null;
}

const contentTypeOf = (res: Response) => (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

// 本文を上限まで読む。Content-Length が上限を超えていれば読まない。
// onOverflow が "error" なら上限を超えた時点で失敗し、"truncate" なら読んだところまでを返す
async function readLimited(res: Response, max: number, onOverflow: "error" | "truncate"): Promise<Uint8Array> {
  const tooLarge = () => new AppError(413, `画像が大きすぎる（${Math.floor(max / 1024 / 1024)}MB まで）`);
  const declared = Number(res.headers.get("Content-Length") ?? "");
  if (onOverflow === "error" && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > max) {
      await reader.cancel();
      if (onOverflow === "error") throw tooLarge();
      chunks.push(value.subarray(0, max - total));
      total = max;
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export class ProductImageImporter {
  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
    private readonly fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}

  async import(rawUrl: string, itemId: string | null): Promise<ImportResult> {
    const url = parseTargetUrl(rawUrl);
    if (itemId) {
      const item = await this.db.prepare("SELECT 1 AS found FROM items WHERE id = ?1").bind(itemId).first();
      if (!item) throw notFound("アイテム");
    }

    const cached = await this.db.prepare("SELECT * FROM product_images WHERE url = ?1").bind(url.href).first<ProductImageRow>();
    const row = cached ?? (await this.fetchAndStore(url));
    return {
      imageKey: row.image_key,
      sourceUrl: row.url,
      imageUrl: row.image_url,
      contentType: row.content_type,
      bytes: row.bytes,
      reused: cached !== null,
      itemId,
      itemImage: itemId ? await this.attach(itemId, row.image_key) : null,
    };
  }

  // 画像の無いアイテムにだけ付ける。画像がすでにあるアイテムは変えない
  private async attach(itemId: string, imageKey: string): Promise<ItemImageOutcome> {
    const result = await this.db
      .prepare("UPDATE items SET image_key = ?2, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL WHERE id = ?1 AND image_key IS NULL")
      .bind(itemId, imageKey)
      .run();
    if (result.meta.changes) return "attached";
    const current = await this.db.prepare("SELECT image_key FROM items WHERE id = ?1").bind(itemId).first<{ image_key: string | null }>();
    if (!current) throw notFound("アイテム");
    return current.image_key === imageKey ? "already" : "kept";
  }

  private async fetchAndStore(url: URL): Promise<ProductImageRow> {
    const { bytes, type, imageUrl } = await this.fetchImage(url);
    const key = `${IMAGE_PREFIX.item}/${crypto.randomUUID()}`;
    await this.images.put(key, bytes, { httpMetadata: { contentType: type } });
    try {
      const inserted = await this.db
        .prepare(
          `INSERT INTO product_images (url, image_key, image_url, content_type, bytes) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (url) DO NOTHING`,
        )
        .bind(url.href, key, imageUrl, type, bytes.byteLength)
        .run();
      if (inserted.meta.changes) return { url: url.href, image_key: key, image_url: imageUrl, content_type: type, bytes: bytes.byteLength };
    } catch (e) {
      await this.images.delete(key);
      throw e;
    }
    // ほぼ同時に同じ URL が取り込まれた場合: 先に保存した側を使い、こちらの画像は消す
    await this.images.delete(key);
    const existing = await this.db.prepare("SELECT * FROM product_images WHERE url = ?1").bind(url.href).first<ProductImageRow>();
    if (!existing) throw new AppError(409, "取り込みが重なった。もう一度試す");
    return existing;
  }

  // 商品番号から画像の URL が決まるサイトは、ページを読まずにその画像を取る。
  // それ以外は、URL の先が画像ならそのまま、HTML なら og:image の先を取得する。
  // 商品ページを取れないと分かっているサイトでは、失敗の文に画像の URL を渡す案内を足す
  private async fetchImage(url: URL): Promise<{ bytes: Uint8Array; type: ImageType; imageUrl: string }> {
    const known = knownImageUrl(url);
    if (known) {
      const res = await this.follow(known);
      return this.readImage(res.response, res.url);
    }
    try {
      return await this.fetchFromPage(url);
    } catch (e) {
      const hint = shopHint(url);
      if (hint && e instanceof AppError) throw new AppError(e.status, `${e.message}。${hint}`);
      throw e;
    }
  }

  private async fetchFromPage(url: URL): Promise<{ bytes: Uint8Array; type: ImageType; imageUrl: string }> {
    const first = await this.follow(url);
    const firstType = contentTypeOf(first.response);
    if (!HTML_TYPES.includes(firstType)) return this.readImage(first.response, first.url);

    const html = new TextDecoder().decode(await readLimited(first.response, HTML_MAX_BYTES, "truncate"));
    const found = findOgImage(html);
    if (!found) throw new AppError(404, "商品ページに og:image（商品画像の指定）が見つからない。画像そのものの URL を渡す");
    let imageUrl: URL;
    try {
      imageUrl = new URL(found, first.url);
    } catch {
      throw new AppError(502, "商品ページの og:image の URL が正しくない");
    }
    imageUrl.hash = "";
    checkFetchTarget(imageUrl);
    const second = await this.follow(imageUrl);
    if (HTML_TYPES.includes(contentTypeOf(second.response))) {
      await second.response.body?.cancel();
      throw new AppError(415, "og:image の先が画像ではなかった");
    }
    return this.readImage(second.response, second.url);
  }

  private async readImage(res: Response, url: URL): Promise<{ bytes: Uint8Array; type: ImageType; imageUrl: string }> {
    const declared = contentTypeOf(res);
    // 画像だと名乗っていて、認めない種類（GIF・SVG・AVIF など）なら読まない
    const unknownType = declared === "" || declared === "application/octet-stream" || declared === "binary/octet-stream";
    if (!unknownType && !IMAGE_TYPES.includes(declared)) {
      await res.body?.cancel();
      throw new AppError(415, `JPEG・PNG・WebP の画像だけ取り込める（届いたのは ${declared}）`);
    }
    const bytes = await readLimited(res, IMAGE_MAX_BYTES, "error");
    if (bytes.byteLength === 0) throw new AppError(502, "画像が空だった");
    const type = sniffImageType(bytes);
    if (!type) throw new AppError(415, "JPEG・PNG・WebP の画像だけ取り込める（中身が画像ではなかった）");
    return { bytes, type, imageUrl: url.href };
  }

  // リダイレクトを自分でたどる。行き先ごとに取得先の検査をする
  private async follow(start: URL): Promise<{ response: Response; url: URL }> {
    let current = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      checkFetchTarget(current);
      let response: Response;
      try {
        response = await this.fetcher(current.href, {
          redirect: "manual",
          headers: { Accept: "text/html,image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.5", "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch {
        throw new AppError(502, `${current.hostname} から取得できなかった（接続できないか、時間切れ）`);
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("Location");
        await response.body?.cancel();
        if (!location) throw new AppError(502, "リダイレクトの行き先が無い");
        try {
          current = new URL(location, current);
        } catch {
          throw new AppError(502, "リダイレクトの行き先の URL が正しくない");
        }
        current.hash = "";
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new AppError(502, `${current.hostname} から取得できなかった（${response.status}）`);
      }
      return { response, url: current };
    }
    throw new AppError(502, `リダイレクトが多すぎる（${MAX_REDIRECTS} 回まで）`);
  }
}
