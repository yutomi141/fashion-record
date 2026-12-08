import { z } from "zod";
import {
  BACKUP_FORMAT,
  BACKUP_TABLES,
  BACKUP_VERSION,
  type BackupCounts,
  type BackupData,
  type BackupImage,
  type BackupStatus,
  type BackupTable,
  RESTORE_CONFIRM_WORD,
  type RestoreCheckResponse,
  type RestoreResponse,
  countBackup,
} from "../../shared/backup";
import { isCalendarDate } from "../../shared/dates";
import { CATEGORIES, DISCARD_REASONS, IMAGE_KEY, IMAGE_PREFIX, INBOX_STATUSES, LIMITS, SEASONS, UPLOAD_TYPES } from "../../shared/domain";
import { AppError } from "../errors";
import { firstIssue } from "../validation";
import { ImageStore } from "./imageStore";

// 書き出しと復元。
// - 書き出し: 各テーブルの行と、行が指す画像の一覧を返す。画像そのものは画面が /img/* から 1 枚ずつ取る
// - 復元: 画面が画像を 1 枚ずつ送り（putImage）、最後に行を送る（restore）。
//   行の入れ替えは D1 の batch 1 回（1 つのトランザクション）で行い、途中で失敗したら何も変わらない。
//   古い画像の削除は入れ替えの後に行う。失敗しても残るのは使われない画像だけで、同じファイルでやり直せば直る

// テーブルごとの列。書き出しと復元はこの列だけを扱う
const COLUMNS: Record<BackupTable, readonly string[]> = {
  items: ["id", "category", "subcategory", "brand", "name", "color", "size", "price", "product_url", "image_key", "crop_x", "crop_y", "crop_w", "crop_h", "owned", "created_at", "note", "frame"],
  inbox: ["id", "image_key", "width", "height", "status", "version", "created_at", "merged_into", "discard_reason", "discard_note", "discard_suggested_at"],
  drafts: ["id", "inbox_id", "payload", "status", "edited_by_owner", "created_at", "updated_at"],
  looks: ["id", "title", "source_account", "source_url", "image_key", "crop_x", "crop_y", "crop_w", "crop_h", "draft_id", "created_at", "note"],
  look_seasons: ["look_id", "season"],
  look_tags: ["look_id", "tag_key", "label", "position"],
  slots: ["id", "look_id", "item_id", "substitute_item_id", "position", "any_owned", "suggested_substitute_id", "suggested_at", "suggested_note"],
  worn_photos: ["id", "look_id", "image_key", "worn_on", "created_at"],
  product_images: ["url", "image_key", "image_url", "content_type", "bytes", "created_at"],
  wears: ["id", "worn_on", "look_id", "note", "actor", "created_at"],
  wear_items: ["wear_id", "item_id"],
};

// ── 行の検証。テーブルの制約と同じ範囲を、書き換えの前に確かめる ──
// 文字の長さは、画面の入力の上限より緩くする（過去に入った値を拒まないため）
const TEXT_MAX = 2_000;
const PAYLOAD_MAX = 200_000;
const ID_MAX = 100;

const id = z.string().min(1).max(ID_MAX);
const text = z.string().max(TEXT_MAX);
const optText = text.nullable();
const timestamp = z.string().min(1).max(40);
const flag = z.union([z.literal(0), z.literal(1)]);
const num = z.number().finite();
const imageKey = z.string().regex(IMAGE_KEY, "画像のキーの形が正しくない");
const optImageKey = imageKey.nullable();
const int = z.number().int();

const ROW_SCHEMAS = {
  items: z.strictObject({
    id,
    category: z.enum(CATEGORIES),
    subcategory: optText,
    brand: optText,
    name: text,
    color: optText,
    size: optText,
    price: int.min(0).nullable(),
    product_url: optText,
    image_key: optImageKey,
    crop_x: num.nullable(),
    crop_y: num.nullable(),
    crop_w: num.nullable(),
    crop_h: num.nullable(),
    owned: flag,
    created_at: timestamp,
    // メモ（後から足した列）。無い前のファイルはメモ無し
    note: optText.default(null),
    // 「枠だけ」の印（後から足した列）。無い前のファイルは、ふつうのアイテムとして戻す
    frame: flag.default(0),
  }),
  // merged_into の無い前のファイルは、まとめていない未整理として戻す。破棄の提案の列（後から足した列）も、無ければ提案無し
  inbox: z.strictObject({
    id,
    image_key: optImageKey,
    width: int,
    height: int,
    status: z.enum(INBOX_STATUSES),
    version: int,
    created_at: timestamp,
    merged_into: id.nullable().default(null),
    discard_reason: z.enum(DISCARD_REASONS).nullable().default(null),
    discard_note: optText.default(null),
    discard_suggested_at: timestamp.nullable().default(null),
  }),
  drafts: z.strictObject({
    id,
    inbox_id: id,
    payload: z.string().max(PAYLOAD_MAX),
    status: z.enum(["open", "confirmed", "discarded"]),
    edited_by_owner: flag,
    created_at: timestamp,
    updated_at: timestamp,
  }),
  looks: z.strictObject({
    id,
    title: text,
    source_account: optText,
    source_url: optText,
    image_key: optImageKey,
    crop_x: num,
    crop_y: num,
    crop_w: num,
    crop_h: num,
    draft_id: id.nullable(),
    created_at: timestamp,
    note: optText.default(null),
  }),
  look_seasons: z.strictObject({ look_id: id, season: z.enum(SEASONS) }),
  look_tags: z.strictObject({ look_id: id, tag_key: text.min(1), label: text.min(1), position: int }),
  // any_owned と代用の候補（suggested_*）は後から足した列。足す前に書き出したファイルには無いので、無ければ 0（印なし）・null（候補なし）にする
  slots: z
    .strictObject({
      id,
      look_id: id,
      item_id: id,
      substitute_item_id: id.nullable(),
      position: int,
      any_owned: flag.default(0),
      suggested_substitute_id: id.nullable().default(null),
      suggested_at: timestamp.nullable().default(null),
      suggested_note: optText.default(null),
    })
    .refine((r) => !(r.any_owned === 1 && r.substitute_item_id !== null), "「手持ちのどれか」の枠に代用のアイテムがある"),
  worn_photos: z.strictObject({ id, look_id: id, image_key: imageKey, worn_on: optText, created_at: timestamp }),
  product_images: z.strictObject({
    url: text.min(1),
    image_key: imageKey,
    image_url: text.min(1),
    content_type: z.string().max(100),
    bytes: int.min(0),
    created_at: timestamp,
  }),
  // 着た記録（後から足したテーブル）。無い前のファイルは、空のテーブルとして扱う
  wears: z.strictObject({
    id,
    worn_on: z.string().refine(isCalendarDate, "着た日の形が正しくない"),
    look_id: id.nullable(),
    note: optText,
    actor: z.enum(["owner", "agent"]),
    created_at: timestamp,
  }),
  wear_items: z.strictObject({ wear_id: id, item_id: id }),
} satisfies Record<BackupTable, z.ZodType>;

// 後から足したテーブル。無い前のファイルは、空のテーブルとして読む
const ADDED_TABLES: ReadonlySet<BackupTable> = new Set(["wears", "wear_items"]);

const backupSchema = z.object({
  format: z.literal(BACKUP_FORMAT, { error: "ふくログの書き出しのファイルではない" }),
  version: z.number(),
  exportedAt: z.string().max(40),
  tables: z.object(
    Object.fromEntries(
      BACKUP_TABLES.map((table): [BackupTable, z.ZodType<unknown[]>] => [table, ADDED_TABLES.has(table) ? z.array(z.unknown()).default([]) : z.array(z.unknown())]),
    ) as Record<BackupTable, z.ZodType<unknown[]>>,
  ),
  images: z.array(
    z.strictObject({
      key: imageKey,
      contentType: z.enum(UPLOAD_TYPES, { error: "画像の種類が JPEG・PNG・WebP ではない" }),
      bytes: int.min(1).max(LIMITS.uploadBytes),
    }),
  ),
  missingImages: z.array(imageKey),
});

type ValidBackup = BackupData;

const TABLE_LABEL: Record<BackupTable, string> = {
  items: "アイテム",
  inbox: "未整理",
  drafts: "登録案",
  looks: "コーデ",
  look_seasons: "コーデの季節",
  look_tags: "タグ",
  slots: "枠",
  worn_photos: "着た写真",
  product_images: "商品画像の記録",
  wears: "着た記録",
  wear_items: "着た記録のアイテム",
};

// 送られた内容を検証する。形式の版・行の形・行どうしの参照・画像の一覧を確かめ、通らなければ理由の文で 400
export function validateBackup(body: unknown): ValidBackup {
  if (!body || typeof body !== "object") throw new AppError(400, "ふくログの書き出しのファイルではない");
  const head = body as { format?: unknown; version?: unknown };
  if (head.format !== BACKUP_FORMAT) throw new AppError(400, "ふくログの書き出しのファイルではない");
  if (head.version !== BACKUP_VERSION) {
    throw new AppError(400, `ファイルの形式の版（${String(head.version)}）が、このアプリの版（${BACKUP_VERSION}）と違うため復元できない`);
  }
  const parsed = backupSchema.safeParse(body);
  if (!parsed.success) throw new AppError(400, `ファイルの中身が正しくない: ${firstIssue(parsed.error)}`);

  const tables = {} as Record<BackupTable, Record<string, unknown>[]>;
  for (const table of BACKUP_TABLES) {
    tables[table] = (parsed.data.tables[table] as unknown[]).map((row, index) => {
      const result = ROW_SCHEMAS[table].safeParse(row);
      if (!result.success) throw new AppError(400, `${TABLE_LABEL[table]}の ${index + 1} 件目が正しくない: ${firstIssue(result.error)}`);
      return result.data as Record<string, unknown>;
    });
  }
  const data: ValidBackup = { ...parsed.data, format: BACKUP_FORMAT, tables };
  checkReferences(data);
  return data;
}

const idsOf = (rows: Record<string, unknown>[], column = "id") => new Set(rows.map((row) => String(row[column])));

function requireUnique(rows: Record<string, unknown>[], keyOf: (row: Record<string, unknown>) => string, what: string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) throw new AppError(400, `${what}が重複している`);
    seen.add(key);
  }
}

// 行どうしの参照と、行が指す画像が一覧にあるかを確かめる
function checkReferences(data: ValidBackup): void {
  const t = data.tables;
  requireUnique(t.items, (r) => String(r.id), "アイテムの ID");
  requireUnique(t.inbox, (r) => String(r.id), "未整理の ID");
  requireUnique(t.drafts, (r) => String(r.id), "登録案の ID");
  requireUnique(t.looks, (r) => String(r.id), "コーデの ID");
  requireUnique(t.slots, (r) => String(r.id), "枠の ID");
  requireUnique(t.worn_photos, (r) => String(r.id), "着た写真の ID");
  requireUnique(t.product_images, (r) => String(r.url), "商品画像の記録の URL");
  requireUnique(t.wears, (r) => String(r.id), "着た記録の ID");
  requireUnique(t.wear_items, (r) => `${String(r.wear_id)}\n${String(r.item_id)}`, "着た記録のアイテム");
  // 同じ日に同じコーデの着た記録は 1 つだけ
  requireUnique(
    t.wears.filter((r) => r.look_id !== null),
    (r) => `${String(r.look_id)}\n${String(r.worn_on)}`,
    "同じ日の同じコーデの着た記録",
  );
  requireUnique(t.product_images, (r) => String(r.image_key), "商品画像の記録の画像");
  requireUnique(t.look_seasons, (r) => `${String(r.look_id)}\n${String(r.season)}`, "コーデの季節");
  requireUnique(t.look_tags, (r) => `${String(r.look_id)}\n${String(r.tag_key)}`, "コーデのタグ");
  requireUnique(
    t.looks.filter((r) => r.draft_id !== null),
    (r) => String(r.draft_id),
    "コーデの元の登録案",
  );

  const items = idsOf(t.items);
  const inbox = idsOf(t.inbox);
  const drafts = idsOf(t.drafts);
  const looks = idsOf(t.looks);
  const broken = (what: string) => new AppError(400, `${what}が、ファイルに無い行を指している`);
  if (t.drafts.some((r) => !inbox.has(String(r.inbox_id)))) throw broken("登録案");
  // まとめた未整理は、ファイルにある別の未整理を指し、その未整理自身はまとめられていない（2 段にしない）
  const mergedTargets = new Set(t.inbox.filter((r) => r.merged_into !== null).map((r) => String(r.id)));
  if (t.inbox.some((r) => r.merged_into !== null && (r.merged_into === r.id || !inbox.has(String(r.merged_into)) || mergedTargets.has(String(r.merged_into))))) {
    throw broken("まとめた未整理");
  }
  if (t.looks.some((r) => r.draft_id !== null && !drafts.has(String(r.draft_id)))) throw broken("コーデ");
  for (const table of ["look_seasons", "look_tags", "slots", "worn_photos"] as const) {
    if (t[table].some((r) => !looks.has(String(r.look_id)))) throw broken(TABLE_LABEL[table]);
  }
  const refersItem = (value: unknown) => value === null || items.has(String(value));
  if (t.slots.some((r) => !items.has(String(r.item_id)) || !refersItem(r.substitute_item_id) || !refersItem(r.suggested_substitute_id))) {
    throw broken("枠");
  }
  if (t.wears.some((r) => r.look_id !== null && !looks.has(String(r.look_id)))) throw broken(TABLE_LABEL.wears);
  const wears = idsOf(t.wears);
  if (t.wear_items.some((r) => !wears.has(String(r.wear_id)) || !items.has(String(r.item_id)))) throw broken(TABLE_LABEL.wear_items);

  requireUnique(
    data.images.map((image) => ({ key: image.key })),
    (r) => String(r.key),
    "画像の一覧",
  );
  const listed = new Set([...data.images.map((image) => image.key), ...data.missingImages]);
  const missing = [...referencedImages(data)].filter((key) => !listed.has(key));
  if (missing.length > 0) throw new AppError(400, `行が指す画像のうち ${missing.length} 枚が、ファイルの画像の一覧に無い`);
}

// 行が指している画像のキー（登録案の中の、取り込んだ商品画像を含む）
export function referencedImages(data: Pick<BackupData, "tables">): Set<string> {
  const keys = new Set<string>();
  const add = (key: unknown) => {
    if (typeof key === "string" && IMAGE_KEY.test(key)) keys.add(key);
  };
  for (const table of ["items", "inbox", "looks", "worn_photos", "product_images"] as const) {
    for (const row of data.tables[table]) add(row.image_key);
  }
  for (const row of data.tables.drafts) {
    try {
      const payload = JSON.parse(String(row.payload)) as { items?: { imageKey?: unknown }[] };
      for (const item of payload.items ?? []) add(item?.imageKey);
    } catch {
      // 読めない登録案は、画像を指していないものとして扱う（中身はそのまま戻す）
    }
  }
  return keys;
}

// R2 で一度に消せるキーの数
const R2_DELETE_BATCH = 1000;
// json_each に渡す JSON 1 つの文字数の上限（D1 の 1 つの値の上限 2MB に、日本語の 3 バイトでも収まる大きさ）
const INSERT_CHUNK_CHARS = 400_000;
const IMAGE_PREFIXES = Object.values(IMAGE_PREFIX);

export class BackupService {
  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
  ) {}

  // 書き出す内容。画像は一覧（キー・種類・大きさ）だけを返す
  async exportData(now: Date = new Date()): Promise<BackupData> {
    const results = await this.db.batch(
      // 入れた順（rowid）に並べる。復元でも同じ順に入る
      BACKUP_TABLES.map((table) => this.db.prepare(`SELECT ${COLUMNS[table].join(", ")} FROM ${table} ORDER BY rowid`)),
    );
    const tables = Object.fromEntries(BACKUP_TABLES.map((table, i) => [table, (results[i]?.results ?? []) as Record<string, unknown>[]])) as Record<
      BackupTable,
      Record<string, unknown>[]
    >;
    const stored = await this.listStored(true);
    const images: BackupImage[] = [];
    const missingImages: string[] = [];
    for (const key of [...referencedImages({ tables })].sort()) {
      const object = stored.get(key);
      if (object) images.push({ key, contentType: object.contentType, bytes: object.size });
      else missingImages.push(key);
    }
    return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: now.toISOString(), tables, images, missingImages };
  }

  // 今のデータの件数と、空かどうか。API キーは数えない（復元しても残す）
  async status(): Promise<BackupStatus> {
    const row = await this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM looks) AS looks,
                (SELECT COUNT(*) FROM items) AS items,
                (SELECT COUNT(*) FROM inbox WHERE status != 'discarded') AS inbox,
                (SELECT COUNT(*) FROM drafts) AS drafts,
                (SELECT COUNT(*) FROM worn_photos) AS wornPhotos,
                (SELECT COUNT(DISTINCT tag_key) FROM look_tags) AS tags,
                (${BACKUP_TABLES.map((table) => `(SELECT COUNT(*) FROM ${table})`).join(" + ")}) AS total_rows`,
      )
      .first<Omit<BackupCounts, "images"> & { total_rows: number }>();
    if (!row) throw new Error("件数を数えられなかった");
    const stored = await this.listStored(false);
    const { total_rows, ...counts } = row;
    return { empty: total_rows === 0, counts: { ...counts, images: stored.size } };
  }

  // 復元の前の確認。何も書き換えない。present は、同じ大きさですでに保存先にある画像
  async check(body: unknown): Promise<RestoreCheckResponse> {
    const data = validateBackup(body);
    const [status, stored] = await Promise.all([this.status(), this.listStored(false)]);
    const present = data.images.filter((image) => stored.get(image.key)?.size === image.bytes).map((image) => image.key);
    return { ...status, incoming: countBackup(data), present };
  }

  // 復元する画像 1 枚を、決まったキーに保存する。種類と大きさは、ふだんのアップロードと同じ基準で確かめる
  async putImage(key: string, file: unknown): Promise<void> {
    if (!IMAGE_KEY.test(key)) throw new AppError(400, "画像のキーの形が正しくない");
    const valid = ImageStore.validate(file);
    await this.images.put(key, await valid.arrayBuffer(), { httpMetadata: { contentType: valid.type } });
  }

  // 行を入れ替える。データがあるときは、確認の言葉が無ければ何もしない。
  // 画像がすべてそろっていることを先に確かめ、行の削除と追加は 1 回の batch（1 つのトランザクション）で行う
  async restore(body: unknown): Promise<RestoreResponse> {
    const { backup, confirm } = (body ?? {}) as { backup?: unknown; confirm?: unknown };
    const data = validateBackup(backup);
    const status = await this.status();
    const replace = !status.empty;
    if (replace && confirm !== RESTORE_CONFIRM_WORD) {
      throw new AppError(409, `今のデータがあるため復元しなかった。置き換えるには、確認の言葉「${RESTORE_CONFIRM_WORD}」を入れる`);
    }

    const stored = await this.listStored(false);
    const lacking = data.images.filter((image) => stored.get(image.key)?.size !== image.bytes);
    if (lacking.length > 0) {
      throw new AppError(400, `画像が ${lacking.length} 枚そろっていないため復元しなかった。同じファイルで、もう一度復元する`);
    }

    const statements: D1PreparedStatement[] = [];
    if (replace) {
      // 参照する側から消す
      for (const table of [...BACKUP_TABLES].reverse()) statements.push(this.db.prepare(`DELETE FROM ${table}`));
    }
    // 操作の記録は、戻したデータと合わなくなるので消す（空のデータベースへの復元でも、残っていれば消す）
    statements.push(this.db.prepare("DELETE FROM activity"));
    for (const table of BACKUP_TABLES) statements.push(...this.insertStatements(table, data.tables[table]));
    try {
      await this.db.batch(statements);
    } catch (e) {
      console.error("復元の書き込みに失敗した", e);
      throw new AppError(400, "データを書き込めなかったため、何も変えなかった。ファイルの中身が、このアプリのデータと合っていない可能性がある");
    }

    // 新しい行が指さない画像（置き換える前の画像、やり直しで残った画像）を消す
    const keep = new Set([...referencedImages(data), ...data.images.map((image) => image.key)]);
    const removedImages = await this.removeExcept(keep, stored);
    return { ok: true, counts: countBackup(data), removedImages };
  }

  // json_each で、配列の JSON 1 つから複数の行を入れる。D1 の 1 回の呼び出しで使える文の数に収めるため、行ごとの INSERT にしない
  private insertStatements(table: BackupTable, rows: Record<string, unknown>[]): D1PreparedStatement[] {
    const columns = COLUMNS[table];
    const sql = `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((c) => `json_extract(value, '$.${c}')`).join(", ")} FROM json_each(?1)`;
    const statements: D1PreparedStatement[] = [];
    let chunk: string[] = [];
    let size = 0;
    const flush = () => {
      if (chunk.length === 0) return;
      statements.push(this.db.prepare(sql).bind(`[${chunk.join(",")}]`));
      chunk = [];
      size = 0;
    };
    for (const row of rows) {
      const json = JSON.stringify(Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
      if (size + json.length > INSERT_CHUNK_CHARS) flush();
      chunk.push(json);
      size += json.length + 1;
    }
    flush();
    return statements;
  }

  // 保存先にある画像（決まった接頭辞の下だけ）。withType のときは種類も読む
  private async listStored(withType: boolean): Promise<Map<string, { size: number; contentType: string }>> {
    const found = new Map<string, { size: number; contentType: string }>();
    for (const prefix of IMAGE_PREFIXES) {
      let cursor: string | undefined;
      do {
        const page = await this.images.list({ prefix: `${prefix}/`, cursor, ...(withType ? { include: ["httpMetadata" as const] } : {}) });
        for (const object of page.objects) {
          found.set(object.key, { size: object.size, contentType: object.httpMetadata?.contentType ?? "application/octet-stream" });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    return found;
  }

  // keep に無い画像を消す。行の入れ替えは済んでいるので、失敗してもログに残して続ける（残るのは使われない画像だけ）
  private async removeExcept(keep: Set<string>, stored: Map<string, unknown>): Promise<number> {
    const targets = [...stored.keys()].filter((key) => !keep.has(key));
    let removed = 0;
    for (let i = 0; i < targets.length; i += R2_DELETE_BATCH) {
      const batch = targets.slice(i, i + R2_DELETE_BATCH);
      try {
        await this.images.delete(batch);
        removed += batch.length;
      } catch (e) {
        console.error("置き換える前の画像を消せなかった", e);
      }
    }
    return removed;
  }
}
