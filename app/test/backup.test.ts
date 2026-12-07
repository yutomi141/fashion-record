import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type AutoBackupStatus, BACKUP_TABLES, BACKUP_VERSION, type BackupData, RESTORE_CONFIRM_WORD, type RestoreCheckResponse, type RestoreResponse } from "../src/shared/backup";
import { AUTO_BACKUP_KEEP, AutoBackupService } from "../src/server/services/autoBackupService";
import type { LookDraftPayload } from "../src/shared/domain";

const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x01]);

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const png = () => new File([PNG], "a.png", { type: "image/png" });
const jpeg = () => new File([JPEG], "a.jpg", { type: "image/jpeg" });

function sendFile(method: "PUT" | "POST", path: string, file: File, extra: Record<string, string> = {}): Promise<Response> {
  const form = new FormData();
  form.set("image", file);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return SELF.fetch(`${BASE}${path}`, { method, body: form });
}

const COLUMNS_SQL = (table: string) => `SELECT * FROM ${table} ORDER BY rowid`;
async function snapshotTables(): Promise<Record<string, unknown[]>> {
  const results = await env.DB.batch(BACKUP_TABLES.map((table) => env.DB.prepare(COLUMNS_SQL(table))));
  return Object.fromEntries(BACKUP_TABLES.map((table, i) => [table, results[i]?.results ?? []]));
}
async function snapshotImages(): Promise<Map<string, { type: string | undefined; bytes: number[] }>> {
  const { objects } = await env.IMAGES.list();
  const found = new Map<string, { type: string | undefined; bytes: number[] }>();
  for (const { key } of objects) {
    const object = await env.IMAGES.get(key);
    if (object) found.set(key, { type: object.httpMetadata?.contentType, bytes: [...new Uint8Array(await object.arrayBuffer())] });
  }
  return found;
}
async function wipeAll(): Promise<void> {
  await env.DB.batch([...BACKUP_TABLES].reverse().map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare("DELETE FROM api_keys").run();
  const { objects } = await env.IMAGES.list();
  if (objects.length) await env.IMAGES.delete(objects.map((o) => o.key));
}

// 季節・タグ・枠（代用あり）・未整理・登録案（確定・未確定）・着た写真・商品画像の記録・API キーをそろえる
async function seed(): Promise<void> {
  const owned = await idOf(await json("POST", "/api/items", { category: "tops", name: "白シャツ", brand: "ブランド", price: 4900, owned: true }));
  expect((await sendFile("PUT", `/api/items/${owned}/image`, png())).status).toBe(200);
  const wanted = await idOf(await json("POST", "/api/items", { category: "tops", name: "ニット", color: "グレー" }));
  const shoes = await idOf(await json("POST", "/api/items", { category: "shoes", name: "ローファー", productUrl: "https://example.com/p/1" }));

  const lookId = await idOf(await json("POST", "/api/looks", { title: "休日の白", seasons: ["spring", "autumn"], itemIds: [wanted, shoes], tags: ["休日", "きれいめ"] }));
  expect((await sendFile("PUT", `/api/looks/${lookId}/image`, jpeg())).status).toBe(200);
  expect((await json("PUT", `/api/looks/${lookId}/crop`, { x: 0.1, y: 0.2, w: 0.5, h: 0.6 })).status).toBe(200);
  const slot = await env.DB.prepare("SELECT id FROM slots WHERE look_id = ?1 AND item_id = ?2").bind(lookId, wanted).first<{ id: string }>();
  expect((await json("PUT", `/api/slots/${slot?.id}/substitute`, { itemId: owned })).status).toBe(200);
  // 靴の枠は「手持ちのどれか」
  const shoesSlot = await env.DB.prepare("SELECT id FROM slots WHERE look_id = ?1 AND item_id = ?2").bind(lookId, shoes).first<{ id: string }>();
  expect((await json("PUT", `/api/slots/${shoesSlot?.id}/any-owned`)).status).toBe(200);
  expect((await sendFile("POST", `/api/looks/${lookId}/worn`, png(), { wornOn: "2026-11-30" })).status).toBe(201);

  // 取り込んだ商品画像（記録と画像）
  const productKey = `items/${crypto.randomUUID()}`;
  await env.IMAGES.put(productKey, WEBP, { httpMetadata: { contentType: "image/webp" } });
  await env.DB.prepare("INSERT INTO product_images (url, image_key, image_url, content_type, bytes) VALUES (?1, ?2, ?3, 'image/webp', ?4)")
    .bind("https://shop.example.com/p/2", productKey, "https://cdn.example.com/2.webp", WEBP.byteLength)
    .run();

  // 登録案から作ったコーデと、未確定の登録案
  const payload = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
    title: "お手本",
    seasons: ["winter"],
    crop: { x: 0, y: 0, w: 1, h: 1 },
    items: [{ category: "outer", name: "コート", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }],
    tags: ["通勤"],
    ...over,
  });
  const inboxA = await idOf(await sendFile("POST", "/api/inbox", png(), { width: "100", height: "200" }));
  const draftA = await idOf(await json("POST", `/api/inbox/${inboxA}/drafts`, payload()));
  expect((await json("POST", `/api/drafts/${draftA}/confirm`)).status).toBe(200);
  const inboxB = await idOf(await sendFile("POST", "/api/inbox", jpeg(), { width: "300", height: "400" }));
  expect(
    (await json("POST", `/api/inbox/${inboxB}/drafts`, payload({ title: "まだ", items: [{ category: "bag", name: "トート", imageKey: productKey }] }))).status,
  ).toBe(201);

  expect((await json("POST", "/api/keys", { name: "Muse" })).status).toBe(201);
}

async function exportAll(): Promise<{ data: BackupData; images: Map<string, File> }> {
  const res = await json("GET", "/api/backup");
  expect(res.status).toBe(200);
  const data = (await res.json()) as BackupData;
  const images = new Map<string, File>();
  for (const image of data.images) {
    const got = await SELF.fetch(`${BASE}/img/${image.key}`);
    expect(got.status).toBe(200);
    images.set(image.key, new File([await got.arrayBuffer()], "image", { type: image.contentType }));
  }
  return { data, images };
}

async function uploadImages(images: Map<string, File>, skip: Set<string> = new Set()): Promise<void> {
  for (const [key, file] of images) {
    if (skip.has(key)) continue;
    expect((await sendFile("PUT", `/api/backup/images/${key}`, file)).status).toBe(200);
  }
}

const check = (data: unknown) => json("POST", "/api/backup/check", data);
const restore = (backup: unknown, confirm?: string) => json("POST", "/api/backup/restore", { backup, confirm });

beforeEach(async () => {
  const { objects } = await env.IMAGES.list();
  if (objects.length) await env.IMAGES.delete(objects.map((o) => o.key));
});

describe("書き出し", () => {
  it("すべてのテーブルの行と、行が指す画像の一覧を返し、API キーを含めない", async () => {
    await seed();
    const { data } = await exportAll();
    expect(data.version).toBe(BACKUP_VERSION);
    expect(Object.keys(data.tables).sort()).toEqual([...BACKUP_TABLES].sort());
    expect(data.tables.looks).toHaveLength(2);
    expect(data.tables.items).toHaveLength(4);
    expect(data.tables.look_tags).toHaveLength(3);
    expect(data.tables.product_images).toHaveLength(1);
    expect(data.missingImages).toEqual([]);
    // アイテムの写真・コーデの写真・着た写真・未整理 2 枚・商品画像
    expect(data.images).toHaveLength(6);
    const text = JSON.stringify(data);
    expect(text).not.toContain("api_keys");
    expect(text).not.toContain("key_hash");
    expect(text).not.toContain("Muse");
  });

  it("保存先に無い画像は、一覧に入れず missingImages に入れる", async () => {
    await seed();
    const row = await env.DB.prepare("SELECT image_key FROM worn_photos").first<{ image_key: string }>();
    await env.IMAGES.delete(row?.image_key ?? "");
    const { data } = await exportAll();
    expect(data.missingImages).toEqual([row?.image_key]);
    expect(data.images.map((i) => i.key)).not.toContain(row?.image_key);
  });
});

describe("復元", () => {
  it("空のデータベースへ復元すると、すべての行と画像が元どおりになる（ID・キーも同じ）", async () => {
    await seed();
    const beforeTables = await snapshotTables();
    const beforeImages = await snapshotImages();
    const { data, images } = await exportAll();

    await wipeAll();
    const checked = (await (await check(data)).json()) as RestoreCheckResponse;
    expect(checked.empty).toBe(true);
    expect(checked.present).toEqual([]);
    expect(checked.incoming).toMatchObject({ looks: 2, items: 4, inbox: 2, drafts: 2, wornPhotos: 1, tags: 3, images: 6 });

    await uploadImages(images);
    const res = await restore(data);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RestoreResponse;
    expect(body.counts.looks).toBe(2);

    expect(await snapshotTables()).toEqual(beforeTables);
    expect(await snapshotImages()).toEqual(beforeImages);
    // API キーは戻らない
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys").first<{ n: number }>())?.n).toBe(0);
    // 画面の API からも同じに見える
    const looks = (await (await json("GET", "/api/looks?season=autumn&filter=all")).json()) as { looks: { tags: string[]; filled: number }[] };
    expect(looks.looks[0]?.tags).toEqual(["休日", "きれいめ"]);
    expect(looks.looks[0]?.filled).toBe(2);
  });

  it("「手持ちのどれか」の列が無い前のファイルも、印なしとして復元する", async () => {
    await seed();
    const { data, images } = await exportAll();
    const old = structuredClone(data) as BackupData & { tables: Record<string, Record<string, unknown>[]> };
    for (const row of old.tables.slots) delete row.any_owned;

    await wipeAll();
    await uploadImages(images);
    expect((await restore(old)).status).toBe(200);
    const flags = await env.DB.prepare("SELECT any_owned FROM slots").all<{ any_owned: number }>();
    expect(flags.results.length).toBeGreaterThan(0);
    expect(flags.results.every((row) => row.any_owned === 0)).toBe(true);
  });

  it("まとめた未整理（merged_into）も元どおりに戻し、列の無い前のファイルはまとめなしとして戻す。壊れた指し先は拒否する", async () => {
    await seed();
    const main = await idOf(await sendFile("POST", "/api/inbox", png(), { width: "100", height: "200" }));
    const info = await idOf(await sendFile("POST", "/api/inbox", png(), { width: "100", height: "200" }));
    await env.DB.prepare("UPDATE inbox SET merged_into = ?1 WHERE id = ?2").bind(main, info).run();
    const { data, images } = await exportAll();

    await wipeAll();
    await uploadImages(images);
    expect((await restore(data)).status).toBe(200);
    expect((await env.DB.prepare("SELECT merged_into FROM inbox WHERE id = ?1").bind(info).first<{ merged_into: string }>())?.merged_into).toBe(main);

    type Raw = BackupData & { tables: Record<string, Record<string, unknown>[]> };
    const old = structuredClone(data) as Raw;
    for (const row of old.tables.inbox) delete row.merged_into;
    expect((await restore(old, "置き換える")).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE merged_into IS NOT NULL").first<number>("n")).toBe(0);

    // 自分自身・無い未整理・まとめてある未整理を指すファイルは拒否する
    const broken = (target: string) => {
      const file = structuredClone(data) as Raw;
      for (const row of file.tables.inbox) if (row.id === info) row.merged_into = target;
      return file;
    };
    const chained = structuredClone(data) as Raw;
    for (const row of chained.tables.inbox) if (row.id !== main && row.id !== info) row.merged_into = info;
    for (const file of [broken(info), broken("00000000-0000-4000-8000-000000000000"), chained]) {
      const res = await check(file);
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toContain("まとめた未整理");
    }
  });

  it("データがあるときは、確認の言葉が無い・違う復元を拒否し、何も変えない", async () => {
    await seed();
    const { data, images } = await exportAll();
    await json("POST", "/api/items", { category: "acc", name: "あとから足した" });
    const before = await snapshotTables();
    await uploadImages(images);

    const checked = (await (await check(data)).json()) as RestoreCheckResponse;
    expect(checked.empty).toBe(false);
    expect(checked.counts.items).toBe(5);

    const missing = await restore(data);
    expect(missing.status).toBe(409);
    expect(await errorOf(missing)).toContain(RESTORE_CONFIRM_WORD);
    expect((await restore(data, "はい")).status).toBe(409);
    expect(await snapshotTables()).toEqual(before);
  });

  it("確認の言葉があれば置き換え、置き換える前の画像を消す", async () => {
    await seed();
    const { data, images } = await exportAll();
    const beforeTables = await snapshotTables();
    // 書き出した後に足したアイテムと画像は、置き換えで消える
    const extra = await idOf(await json("POST", "/api/items", { category: "acc", name: "あとから足した" }));
    await sendFile("PUT", `/api/items/${extra}/image`, png());
    const extraKey = (await env.DB.prepare("SELECT image_key FROM items WHERE id = ?1").bind(extra).first<{ image_key: string }>())?.image_key;

    const checked = (await (await check(data)).json()) as RestoreCheckResponse;
    // 同じ大きさですでにある画像は送り直さなくてよい
    expect(checked.present.sort()).toEqual([...images.keys()].sort());
    const res = await restore(data, RESTORE_CONFIRM_WORD);
    expect(res.status).toBe(200);
    expect(((await res.json()) as RestoreResponse).removedImages).toBe(1);
    expect(await snapshotTables()).toEqual(beforeTables);
    expect(await env.IMAGES.head(extraKey ?? "")).toBeNull();
    // API キーは置き換えでも残る
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys").first<{ n: number }>())?.n).toBe(1);
  });

  it("形式の版が違うファイルは、確認でも復元でも理由つきで拒否する", async () => {
    await seed();
    const { data } = await exportAll();
    await wipeAll();
    const other = { ...data, version: BACKUP_VERSION + 1 };
    const res = await check(other);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("版");
    expect((await restore(other)).status).toBe(400);
    expect((await json("POST", "/api/backup/check", { hello: 1 })).status).toBe(400);
  });

  it("アイテムだけの登録案（確定済みと未確定）を含むデータも、書き出して復元すると元どおりになる", async () => {
    await seed();
    const productKey = (await env.DB.prepare("SELECT image_key FROM product_images").first<{ image_key: string }>())?.image_key ?? "";
    const inboxC = await idOf(await sendFile("POST", "/api/inbox", png(), { width: "100", height: "100" }));
    const confirmed = await idOf(
      await json("POST", `/api/inbox/${inboxC}/drafts`, { kind: "items", items: [{ category: "tops", name: "写真から", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }] }),
    );
    expect((await json("POST", `/api/drafts/${confirmed}/confirm`, { owned: [true] })).status).toBe(200);
    expect(
      (await json("POST", `/api/inbox/${inboxC}/drafts`, { kind: "items", items: [{ category: "bag", name: "商品画像つき", imageKey: productKey }] })).status,
    ).toBe(201);
    const beforeTables = await snapshotTables();
    const beforeImages = await snapshotImages();
    const { data, images } = await exportAll();

    await wipeAll();
    await uploadImages(images);
    expect((await restore(data)).status).toBe(200);
    expect(await snapshotTables()).toEqual(beforeTables);
    expect(await snapshotImages()).toEqual(beforeImages);
    const inbox = (await (await json("GET", "/api/inbox")).json()) as { inbox: { id: string; drafts: { status: string; payload: { kind: string } }[] }[] };
    expect(inbox.inbox.find((entry) => entry.id === inboxC)?.drafts.map((d) => [d.status, d.payload.kind])).toEqual([
      ["confirmed", "items"],
      ["open", "items"],
    ]);
  });

  it("画像が足りないときは書き換えずに拒否し、そろえてやり直せば復元できる", async () => {
    await seed();
    const { data, images } = await exportAll();
    await wipeAll();
    const [skipped] = images.keys();
    await uploadImages(images, new Set([skipped]));
    const res = await restore(data);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("1 枚");
    expect((await snapshotTables()).looks).toEqual([]);

    // やり直し: すでにある画像は送り直さず、足りない 1 枚だけ送る
    const checked = (await (await check(data)).json()) as RestoreCheckResponse;
    expect(checked.present).toHaveLength(images.size - 1);
    await uploadImages(images, new Set(checked.present));
    expect((await restore(data)).status).toBe(200);
  });

  it("行が指す画像が一覧に無いファイル・参照の壊れたファイル・不正な行を拒否する", async () => {
    await seed();
    const { data } = await exportAll();
    await wipeAll();
    const noImage = { ...data, images: data.images.slice(1) };
    const res = await check(noImage);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("画像の一覧に無い");

    const brokenSlot = structuredClone(data);
    brokenSlot.tables.slots[0] = { ...brokenSlot.tables.slots[0], item_id: "no-such-item" };
    expect(await errorOf(await check(brokenSlot))).toContain("枠");

    const bothSubstitutes = structuredClone(data);
    const subRow = bothSubstitutes.tables.slots.find((row) => row.substitute_item_id !== null);
    if (!subRow) throw new Error("代用のある枠が無い");
    subRow.any_owned = 1;
    expect(await errorOf(await check(bothSubstitutes))).toContain("「手持ちのどれか」の枠に代用のアイテムがある");

    const badKey = structuredClone(data);
    badKey.tables.items[0] = { ...badKey.tables.items[0], image_key: "../secret" };
    expect((await check(badKey)).status).toBe(400);

    const badCategory = structuredClone(data);
    badCategory.tables.items[0] = { ...badCategory.tables.items[0], category: "hat" };
    expect((await check(badCategory)).status).toBe(400);

    const apiKeys = structuredClone(data) as BackupData & { tables: Record<string, unknown[]> };
    apiKeys.tables.items[0] = { ...apiKeys.tables.items[0], key_hash: "x" };
    expect((await check(apiKeys)).status).toBe(400);
    expect((await snapshotTables()).items).toEqual([]);
  });

  it("画像の書き込みは決まった置き場所のキーと、受け付ける種類・大きさだけを通す", async () => {
    const uuid = crypto.randomUUID();
    expect((await sendFile("PUT", `/api/backup/images/items/${uuid}`, png())).status).toBe(200);
    expect((await env.IMAGES.head(`items/${uuid}`))?.httpMetadata?.contentType).toBe("image/png");

    expect((await sendFile("PUT", `/api/backup/images/other/${uuid}`, png())).status).toBe(400);
    expect((await sendFile("PUT", "/api/backup/images/items/not-a-uuid", png())).status).toBe(400);
    expect((await sendFile("PUT", `/api/backup/images/items/${uuid}/x`, png())).status).toBe(404);
    const text = new File([new Uint8Array([1, 2, 3])], "a.txt", { type: "text/plain" });
    expect((await sendFile("PUT", `/api/backup/images/worn/${uuid}`, text)).status).toBe(415);
    const big = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "big.png", { type: "image/png" });
    expect((await sendFile("PUT", `/api/backup/images/worn/${uuid}`, big)).status).toBe(413);
    expect(await env.IMAGES.head(`worn/${uuid}`)).toBeNull();
  });

  it("今の件数と、空かどうかを返す", async () => {
    const empty = (await (await json("GET", "/api/backup/status")).json()) as { empty: boolean };
    expect(empty.empty).toBe(true);
    await seed();
    const status = (await (await json("GET", "/api/backup/status")).json()) as { empty: boolean; counts: Record<string, number> };
    expect(status.empty).toBe(false);
    expect(status.counts).toMatchObject({ looks: 2, items: 4, inbox: 2, wornPhotos: 1, tags: 3, images: 6 });
  });
});

describe("毎日の自動バックアップ", () => {
  const withoutBackups = (images: Map<string, unknown>) => new Map([...images].filter(([key]) => !key.startsWith("backups/")));

  it("データを日本時間の日付で控え、画像はまだ控えていないものだけを写す", async () => {
    await seed();
    const service = new AutoBackupService(env.DB, env.IMAGES);
    // 日本時間 12 月 8 日 3 時
    const first = await service.run(new Date("2026-12-07T18:00:00Z"));
    expect(first.date).toBe("2026-12-08");
    const data = (await (await env.IMAGES.get("backups/data/2026-12-08.json"))!.json()) as BackupData;
    expect(data.images.length).toBeGreaterThan(0);
    expect(first.copiedImages).toBe(data.images.length);
    for (const image of data.images) expect(await env.IMAGES.head(`backups/images/${image.key}`)).not.toBeNull();

    const second = await service.run(new Date("2026-12-08T18:00:00Z"));
    expect(second).toMatchObject({ date: "2026-12-09", copiedImages: 0 });
    expect((await json("GET", "/api/backup/auto").then((r) => r.json())) as AutoBackupStatus).toEqual({ dates: ["2026-12-09", "2026-12-08"], keepDays: AUTO_BACKUP_KEEP });
  });

  it("残す日数を超えた古い控えを消す", async () => {
    const service = new AutoBackupService(env.DB, env.IMAGES);
    const start = Date.parse("2026-01-01T18:00:00Z");
    for (let day = 0; day < AUTO_BACKUP_KEEP + 2; day++) await service.run(new Date(start + day * 86_400_000));
    const { dates } = await service.status();
    expect(dates).toHaveLength(AUTO_BACKUP_KEEP);
    // 初日は日本時間の 1 月 2 日。32 日分のうち古い 2 日分が消える
    expect(dates.at(-1)).toBe("2026-01-04");
  });

  it("控えの日に戻すと、消した行も画像も元どおりになる。データがあれば確認の言葉が要る", async () => {
    await seed();
    const before = await snapshotTables();
    const beforeImages = withoutBackups(await snapshotImages());
    await new AutoBackupService(env.DB, env.IMAGES).run(new Date("2026-12-07T18:00:00Z"));

    // 写真のあるアイテムを削除する（画像も消える）
    const item = await env.DB.prepare("SELECT id FROM items WHERE image_key IS NOT NULL LIMIT 1").first<{ id: string }>();
    expect((await json("DELETE", `/api/items/${item?.id}`)).status).toBe(200);
    expect(withoutBackups(await snapshotImages()).size).toBeLessThan(beforeImages.size);

    const refused = await json("POST", "/api/backup/auto/2026-12-08/restore", {});
    expect(refused.status).toBe(409);
    const res = await json("POST", "/api/backup/auto/2026-12-08/restore", { confirm: RESTORE_CONFIRM_WORD });
    expect(res.status).toBe(200);
    expect(await snapshotTables()).toEqual(before);
    expect(withoutBackups(await snapshotImages())).toEqual(beforeImages);

    expect((await json("POST", "/api/backup/auto/2026-01-01/restore", { confirm: RESTORE_CONFIRM_WORD })).status).toBe(404);
    expect((await json("POST", "/api/backup/auto/latest/restore", { confirm: RESTORE_CONFIRM_WORD })).status).toBe(400);
  });

  it("ふだんの復元の片付けでは、自動バックアップの控えを消さない", async () => {
    await seed();
    await new AutoBackupService(env.DB, env.IMAGES).run(new Date("2026-12-07T18:00:00Z"));
    const backups = [...(await snapshotImages()).keys()].filter((key) => key.startsWith("backups/"));
    const exported = (await json("GET", "/api/backup").then((r) => r.json())) as BackupData;
    expect((await json("POST", "/api/backup/restore", { backup: exported, confirm: RESTORE_CONFIRM_WORD })).status).toBe(200);
    expect([...(await snapshotImages()).keys()].filter((key) => key.startsWith("backups/"))).toEqual(backups);
  });
});

describe("代用の候補の書き出しと復元", () => {
  it("候補（ID・日時・補足）も元どおりに戻し、列の無い前のファイルは候補なしで戻す。無いアイテムを指す候補は拒否する", async () => {
    await seed();
    const model = await idOf(await json("POST", "/api/items", { category: "pants", name: "お手本のパンツ" }));
    const mine = await idOf(await json("POST", "/api/items", { category: "pants", name: "手持ちのパンツ", owned: true }));
    const lookId = await idOf(await json("POST", "/api/looks", { title: "候補あり", seasons: ["winter"], itemIds: [model] }));
    await env.DB.prepare("UPDATE slots SET suggested_substitute_id = ?2, suggested_at = '2026-12-01T00:00:00.000Z', suggested_note = '色が近い' WHERE look_id = ?1")
      .bind(lookId, mine)
      .run();
    const before = await snapshotTables();
    const { data, images } = await exportAll();
    expect(data.tables.slots.some((row) => row.suggested_substitute_id === mine && row.suggested_note === "色が近い")).toBe(true);

    await wipeAll();
    await uploadImages(images);
    expect((await restore(data)).status).toBe(200);
    expect(await snapshotTables()).toEqual(before);

    const old = structuredClone(data) as BackupData & { tables: Record<string, Record<string, unknown>[]> };
    for (const row of old.tables.slots) {
      delete row.suggested_substitute_id;
      delete row.suggested_at;
      delete row.suggested_note;
    }
    expect((await restore(old, RESTORE_CONFIRM_WORD)).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM slots WHERE suggested_substitute_id IS NOT NULL").first<{ n: number }>()).toEqual({ n: 0 });

    const broken = structuredClone(data);
    const row = broken.tables.slots.find((r) => r.suggested_substitute_id !== null);
    if (!row) throw new Error("候補のある枠が無い");
    row.suggested_substitute_id = "no-such-item";
    expect(await errorOf(await check(broken))).toContain("枠");
  });
});
