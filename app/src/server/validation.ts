import { z } from "zod";
import {
  CATEGORIES,
  type ConfirmDraftInput,
  type ItemInput,
  type ItemsDraftPayload,
  LIMITS,
  type LogWearInput,
  type LookDraftPayload,
  type LookUpdateInput,
  type NewLookInput,
  PRODUCT_IMAGE_KEY,
  SEASONS,
} from "../shared/domain";
import { isCalendarDate } from "../shared/dates";
import { mergeTags, tagKey } from "../shared/tags";
import { AppError } from "./errors";

// 空文字は「未入力」として null にそろえる
const optionalText = (max: number, label: string) =>
  z
    .string({ error: `${label}は文字で入れる` })
    .trim()
    .max(max, `${label}は ${max} 文字までにする`)
    .nullish()
    .transform((v) => (v ? v : null));

const requiredText = (max: number, label: string, emptyMessage: string) =>
  z
    .string({ error: emptyMessage })
    .trim()
    .min(1, emptyMessage)
    .max(max, `${label}は ${max} 文字までにする`);

// メモ（コーデの着方・アイテムのサイズ感）。省くと undefined（今のまま）、null か空なら null（消す）
const noteSchema = z
  .string({ error: "メモは文字で入れる" })
  .trim()
  .max(LIMITS.note, `メモは ${LIMITS.note} 文字までにする`)
  .nullable()
  .optional()
  .transform((v) => (v === undefined ? undefined : v ? v : null));

const httpsUrl = z
  .string({ error: "URL は文字で入れる" })
  .trim()
  .max(LIMITS.url, `URL は ${LIMITS.url} 文字までにする`)
  .refine((v) => v === "" || /^https?:\/\//.test(v), "URL は http:// か https:// で始める")
  .nullish()
  .transform((v) => (v ? v : null));

const PRICE_MESSAGE = "価格は 0 以上の整数で入れる";
const priceSchema = z
  .number({ error: PRICE_MESSAGE })
  .int(PRICE_MESSAGE)
  .min(0, PRICE_MESSAGE)
  .max(LIMITS.price, `価格は ${LIMITS.price} 円までにする`)
  .nullish()
  .transform((v) => v ?? null);

const categorySchema = z.enum(CATEGORIES, { error: "種類は 7 つの中から選ぶ" });

export const seasonsSchema = z
  .array(z.enum(SEASONS, { error: "季節は春・夏・秋・冬から選ぶ" }), { error: "季節を 1 つ以上選ぶ" })
  .min(1, "季節を 1 つ以上選ぶ")
  // 重複を除き、春夏秋冬の順にそろえる
  .transform((v) => SEASONS.filter((s) => v.includes(s)));

const idSchema = z.string({ error: "アイテムの指定が正しくない" }).min(1, "アイテムの指定が正しくない").max(64, "アイテムの指定が正しくない");

const RECT_MESSAGE = "切り抜き範囲は 0〜1 の割合で入れる";
const unit = z.number({ error: RECT_MESSAGE }).min(0, RECT_MESSAGE).max(1, RECT_MESSAGE);
export const rectSchema = z
  .object({
    x: unit.describe("左端（元の画像の幅に対する割合）"),
    y: unit.describe("上端（元の画像の高さに対する割合）"),
    w: unit.gt(0, RECT_MESSAGE).describe("幅（元の画像の幅に対する割合）"),
    h: unit.gt(0, RECT_MESSAGE).describe("高さ（元の画像の高さに対する割合）"),
  }, { error: "切り抜き範囲は x・y・w・h で入れる" })
  .refine((r) => r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001, "切り抜き範囲が画像からはみ出している");

// アイテムの項目（登録案の新しいアイテムと、アイテムの作成・更新で共通）
const itemFields = {
  category: categorySchema,
  subcategory: optionalText(LIMITS.subcategory, "細目"),
  brand: optionalText(LIMITS.brand, "ブランド"),
  name: requiredText(LIMITS.name, "アイテムの名前", "アイテムの名前を入れる"),
  color: optionalText(LIMITS.color, "色"),
  size: optionalText(LIMITS.size, "サイズ"),
  price: priceSchema,
  productUrl: httpsUrl,
};

const productImageKeySchema = z
  .string({ error: "商品画像のキーは文字で入れる" })
  .regex(PRODUCT_IMAGE_KEY, "商品画像のキーは import_product_image が返したもの（items/…）を入れる")
  .nullish()
  .transform((v) => v ?? null);

const newItemShape = {
  category: itemFields.category.describe("種類: outer（アウター）・tops（トップス）・inner（インナー）・pants（パンツ）・shoes（シューズ）・bag（バッグ）・acc（アクセサリー）"),
  subcategory: itemFields.subcategory.describe("細目（アクセサリーのネックレス・指輪・帽子など。任意）"),
  brand: itemFields.brand.describe("ブランド（分からなければ省く）"),
  name: itemFields.name.describe("商品名。分からなければ「黒のワイドパンツ」のような説明"),
  color: itemFields.color.describe("色（任意）"),
  size: itemFields.size.describe("サイズ（任意。同じアイテムの判定には使わない）"),
  price: itemFields.price.describe("価格（円、0 以上の整数。任意）"),
  productUrl: itemFields.productUrl.describe("商品ページの URL（任意）"),
  crop: rectSchema.nullish().transform((v) => v ?? null).describe("元の画像の中で、この商品単体が写っている範囲（任意）"),
  imageKey: productImageKeySchema.describe("import_product_image が返した商品画像のキー（任意）。確定のときにアイテムの画像になる"),
};
const newItemSchema = z.object(newItemShape);

// 代用の候補（コーデの登録案のアイテムだけ）。省いた・null は候補なし。保存済みの古い登録案は持たないので任意にする
const suggestedSubstituteSchema = z
  .string({ error: "代用の候補はアイテムの ID で入れる" })
  .min(1, "代用の候補はアイテムの ID で入れる")
  .max(64, "代用の候補の ID が正しくない")
  .nullish()
  .describe(
    "代用の候補（任意）。このアイテムを本人が持っていないときに、手持ちで合わせられる所有のアイテムの ID（search_items の owned: true で探す）。" +
      "お手本と同じ種類のものだけ。使うかは確定の前に本人が選ぶ",
  );

// コーデの登録案の新しいアイテム（代用の候補を持てる）
const lookNewItemSchema = newItemSchema.extend({ suggestedSubstituteId: suggestedSubstituteSchema });

const existingItemSchema = z
  .object({
    existingItemId: z.string({ error: "アイテムの指定が正しくない" }).min(1, "アイテムの指定が正しくない").max(64, "アイテムの指定が正しくない").describe("登録済みのアイテムの ID（search_items で探す）"),
    suggestedSubstituteId: suggestedSubstituteSchema,
  })
  .strict();

// タグ。前後の空白を除き、空は拒否する。表記の違うだけの同じタグは 1 つにまとめ（先に出た表記を残す）、
// まとめた後の数で上限を確かめる
export const tagsSchema = z
  .array(
    z
      .string({ error: "タグは文字で入れる" })
      .trim()
      .min(1, "空のタグは付けられない")
      .max(LIMITS.tag, `タグは 1 つ ${LIMITS.tag} 文字までにする`),
    { error: "タグは文字の配列で入れる" },
  )
  .transform((tags) => mergeTags(tags))
  .refine((tags) => tags.length <= LIMITS.tagsPerLook, `タグは 1 つのコーデに ${LIMITS.tagsPerLook} 個までにする`);

const DUPLICATE_ITEM = "同じアイテムを 1 つのコーデに 2 回入れられない";

// コーデの表紙の範囲の決め方（save_drafts のコーデの crop と update_look_cover で共通）。
// 表紙は範囲の全体を 4:5 の枠に収めて出す（余りはぼかした同じ写真で埋める）ので、枠に合わせて削らない
export const LOOK_CROP_RULE =
  "表紙には範囲の全体が出る（4:5 の枠に収め、余りはぼかした同じ写真で埋める）。" +
  "範囲は、コーデ全体（頭から靴まで）が入るように取る。4:5 に合わせるために服を削らない。インスタのボタン・黒帯・文字は除く。";

const titleSchema = requiredText(LIMITS.title, "名前", "名前を入れる");

export const lookDraftPayloadSchema = z.object({
  // 省いた登録案（種類を持つ前の保存と AI の呼び出し）も、コーデとして扱う
  kind: z.literal("look", { error: "コーデの登録案の kind は look にする（アイテムだけの登録案は itemDrafts に入れる）" }).default("look").describe("登録案の種類。コーデは look（省いてよい）"),
  title: titleSchema.describe("コーデの名前（例: ニット × グレーデニム）"),
  seasons: seasonsSchema.describe("季節（1 つ以上）: spring・summer・autumn・winter"),
  sourceAccount: optionalText(LIMITS.account, "アカウント名").describe("インスタのアカウント名（@ は付けない。任意）"),
  sourceUrl: httpsUrl.describe("元の投稿の URL（任意）"),
  crop: rectSchema.describe(`コーデの表紙にする範囲（元の画像の幅と高さに対する割合）。${LOOK_CROP_RULE}`),
  items: z
    .array(z.union([existingItemSchema, lookNewItemSchema]), { error: "アイテムを 1 つ以上入れる" })
    .min(1, "アイテムを 1 つ以上入れる")
    .max(LIMITS.itemsPerLook, `アイテムは ${LIMITS.itemsPerLook} 点までにする`)
    .describe("アイテム。登録済みなら { existingItemId }、新しいものなら商品の内容")
    // 同じ登録済みアイテムを 2 回指すと、1 つのコーデに同じアイテムの枠が 2 つできるため拒否する
    .refine((items) => {
      const ids = items.flatMap((item) => ("existingItemId" in item ? [item.existingItemId] : []));
      return new Set(ids).size === ids.length;
    }, DUPLICATE_ITEM),
  tags: tagsSchema
    .default([])
    .describe(`タグ（任意）。本人がコーデを分類する自由な言葉で、写真アプリのアルバム分けのようなもの（例: セットアップ、デート）。1 つ ${LIMITS.tag} 文字まで、${LIMITS.tagsPerLook} 個まで`),
}) satisfies z.ZodType<LookDraftPayload, unknown>;

const OWNED_NOT_ALLOWED = "所有かどうかは登録案に入れられない。確定の前に本人がアプリで選ぶ（owned を外す）";
const EXISTING_NOT_ALLOWED = "アイテムだけの登録案には、登録済みのアイテム（existingItemId）は入れられない。新しいアイテムの内容だけを入れる";

// アイテムだけの登録案の、知らない項目の誤り。所有と登録済みのアイテムは、理由が分かる文で拒否する
function itemsDraftItemKeys(issue: { code?: string; keys?: string[] }): string | undefined {
  if (issue.code !== "unrecognized_keys") return undefined;
  const keys = issue.keys ?? [];
  if (keys.includes("owned")) return OWNED_NOT_ALLOWED;
  if (keys.includes("existingItemId")) return EXISTING_NOT_ALLOWED;
  return `アイテムに知らない項目がある: ${keys.join(", ")}`;
}

// アイテムだけの登録案のアイテム。決まった項目以外（所有・登録済みのアイテムの ID を含む）は、黙って捨てずに拒否する。
// 「渡せない項目」を入力の定義（JSON Schema）に書くと not: {} になり、AI の側が読めないおそれがあるため、定義には出さない
const itemsDraftItemSchema = z.strictObject(newItemShape, { error: itemsDraftItemKeys });

function itemsDraftKeys(issue: { code?: string; keys?: string[] }): string | undefined {
  if (issue.code !== "unrecognized_keys") return undefined;
  return `アイテムだけの登録案は items だけを持つ（名前・季節・タグ・切り抜き範囲は入れない）: ${(issue.keys ?? []).join(", ")}`;
}

// アイテムだけの登録案。知らない項目は黙って捨てずに拒否する（所有を渡されても通さない）
export const itemsDraftPayloadSchema = z.strictObject(
  {
    kind: z.literal("items", { error: "アイテムだけの登録案の kind は items にする" }).default("items").describe("登録案の種類。アイテムだけは items（省いてよい）"),
    items: z
      .array(itemsDraftItemSchema, { error: "アイテムを 1 つ以上入れる" })
      .min(1, "アイテムを 1 つ以上入れる")
      .max(LIMITS.itemsPerLook, `アイテムは ${LIMITS.itemsPerLook} 点までにする`)
      .describe(
        "新しいアイテムの配列（商品の内容）。1 枚に複数の商品が写っていれば、商品ごとに要素を分け、それぞれ crop（この商品が写っている範囲）を付ける。" +
          "登録済みのアイテムの ID と、所有かどうか（owned）は渡せない",
      ),
  },
  { error: itemsDraftKeys },
) satisfies z.ZodType<ItemsDraftPayload, unknown>;

export type ParsedLookDraftPayload = z.output<typeof lookDraftPayloadSchema>;
export type ParsedItemsDraftPayload = z.output<typeof itemsDraftPayloadSchema>;
export type ParsedDraftPayload = ParsedLookDraftPayload | ParsedItemsDraftPayload;
export type ParsedNewItem = z.output<typeof newItemSchema>;

// 登録案の種類を、kind で振り分ける。kind が items のときだけアイテムだけの登録案とし、それ以外（省いたものを含む）はコーデ
const itemsKind = (body: unknown): boolean =>
  typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "items";

export function safeParseDraftPayload(body: unknown): { success: true; data: ParsedDraftPayload } | { success: false; error: z.ZodError } {
  return itemsKind(body) ? itemsDraftPayloadSchema.safeParse(body) : lookDraftPayloadSchema.safeParse(body);
}

export function parseDraftPayload(body: unknown): ParsedDraftPayload {
  const parsed = safeParseDraftPayload(body);
  if (!parsed.success) throw new AppError(400, firstIssue(parsed.error));
  return parsed.data;
}

// 登録案の確定の要求。所有はアイテムごとの true／false の並び（コーデもアイテムだけも。省くと、すべて気になる）
// 代用は、コーデの登録案のアイテムごとの、使う代用のアイテムの ID か null の並び（省くと、AI の候補をすべて使う）
export const confirmDraftSchema = z.object({
  owned: z
    .array(z.boolean({ error: "所有かどうかは true か false で指定する" }), { error: "所有かどうかはアイテムごとの並びで指定する" })
    .max(LIMITS.itemsPerLook, `アイテムは ${LIMITS.itemsPerLook} 点までにする`)
    .optional(),
  substitutes: z
    .array(idSchema.nullable(), { error: "代用はアイテムごとの並びで指定する" })
    .max(LIMITS.itemsPerLook, `アイテムは ${LIMITS.itemsPerLook} 点までにする`)
    .optional(),
}) satisfies z.ZodType<ConfirmDraftInput, unknown>;

// コーデの枠に入れるアイテムの並び。1 つのコーデに同じアイテムは 1 回だけ
const itemIdsSchema = z
  .array(idSchema, { error: "アイテムを 1 つ以上入れる" })
  .min(1, "アイテムを 1 つ以上入れる")
  .max(LIMITS.itemsPerLook, `アイテムは ${LIMITS.itemsPerLook} 点までにする`)
  .refine((ids) => new Set(ids).size === ids.length, DUPLICATE_ITEM);

// 「自分で組む」コーデの作成。出どころは持たない
export const newLookSchema = z.object({
  title: titleSchema,
  seasons: seasonsSchema,
  itemIds: itemIdsSchema,
  // 省くとタグ無しで作る
  tags: tagsSchema.optional(),
}) satisfies z.ZodType<NewLookInput, unknown>;

export const lookUpdateSchema = z.object({
  title: titleSchema,
  seasons: seasonsSchema,
  sourceAccount: optionalText(LIMITS.account, "アカウント名"),
  sourceUrl: httpsUrl,
  itemIds: itemIdsSchema,
  // 省くと今のタグのまま
  tags: tagsSchema.optional(),
  // 着方のメモ。省くと今のメモのまま
  note: noteSchema,
}) satisfies z.ZodType<LookUpdateInput, unknown>;

// 一覧・検索のタグの指定。照合用の値（tagKey）にそろえて返す。空なら指定なし
export function parseTagQuery(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const tag = raw.trim();
  if (tag === "") return null;
  if (tag.length > LIMITS.tag) throw new AppError(400, "タグの指定が正しくない");
  return tagKey(tag);
}

export type ParsedNewLook = z.output<typeof newLookSchema>;
export type ParsedLookUpdate = z.output<typeof lookUpdateSchema>;

// アイテムの更新。所有はここでは変えない（所有の切り替えの API で代用の解除と一緒に変える）
// メモは、省くと今のメモのまま（作成では無し）
export const itemUpdateSchema = z.object({ ...itemFields, note: noteSchema });
export const newItemInputSchema = itemUpdateSchema.extend({
  owned: z.boolean({ error: "所有かどうかは true か false で指定する" }).optional().default(false),
  frame: z.boolean({ error: "枠だけかどうかは true か false で指定する" }).optional().default(false),
}) satisfies z.ZodType<ItemInput, unknown>;

export type ParsedItemUpdate = z.output<typeof itemUpdateSchema>;
export type ParsedNewItemInput = z.output<typeof newItemInputSchema>;

export const ownedSchema = z.object({ owned: z.boolean({ error: "所有かどうかは true か false で指定する" }) });
// アイテムをまとめる先（残すアイテム）
export const mergeItemSchema = z.object({
  intoItemId: z.string({ error: "まとめる先のアイテムを選ぶ" }).min(1, "まとめる先のアイテムを選ぶ").max(64, "まとめる先のアイテムを選ぶ"),
});
// コーデに足すアイテム
export const lookItemSchema = z.object({ itemId: z.string({ error: "足すアイテムを選ぶ" }).min(1, "足すアイテムを選ぶ").max(64, "足すアイテムを選ぶ") });

// 枠のお手本を入れ替えるアイテム
export const replaceSlotItemSchema = z.object({ itemId: z.string({ error: "入れ替えるアイテムを選ぶ" }).min(1, "入れ替えるアイテムを選ぶ").max(64, "入れ替えるアイテムを選ぶ") });
export const substituteSchema = z.object({ itemId: z.string({ error: "代用にするアイテムを選ぶ" }).min(1, "代用にするアイテムを選ぶ").max(64, "代用にするアイテムを選ぶ") });

// 着た写真の日付（任意）。YYYY-MM-DD の実在する日付だけを受け付ける
export const wornOnSchema = z
  .string({ error: "日付は YYYY-MM-DD の形で入れる" })
  .trim()
  .refine((v) => v === "" || isCalendarDate(v), "日付は YYYY-MM-DD の形で入れる")
  .nullish()
  .transform((v) => (v ? v : null));

// 着た日（必須）。YYYY-MM-DD の実在する日付。未来かどうかは、着た記録の処理で確かめる
export const wearDateSchema = z
  .string({ error: "日付は YYYY-MM-DD の形で入れる" })
  .trim()
  .refine((v) => isCalendarDate(v), "日付は YYYY-MM-DD の形で入れる");

// 本人の着た記録の追加。日付を省くと日本時間の今日
export const logWearSchema = z.object({ wornOn: wearDateSchema.optional() }) satisfies z.ZodType<LogWearInput, unknown>;

// 着た写真の日付の変更。null か空で日付を外す
export const wornDateSchema = z.object({ wornOn: wornOnSchema });

// 本人が 2 枚の未整理を 1 件にまとめる。infoInboxId は、アカウント名などが写った情報用の 1 枚
export const mergeInboxSchema = z.object({
  infoInboxId: z.string({ error: "まとめる未整理を選ぶ" }).trim().min(1, "まとめる未整理を選ぶ").max(64, "まとめる未整理の指定が正しくない"),
});

// 季節をまたぐコーデの検索の言葉
export const LOOK_SEARCH_QUERY_MAX = 40;
export function parseLookSearchQuery(raw: string | undefined): string {
  const q = (raw ?? "").trim();
  if (q === "") throw new AppError(400, "探す言葉を入れる");
  if (q.length > LOOK_SEARCH_QUERY_MAX) throw new AppError(400, `探す言葉は ${LOOK_SEARCH_QUERY_MAX} 文字までにする`);
  return q;
}

// 検証に通らなければ、最初の理由を 400 で返す
export function parseWith<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(400, firstIssue(parsed.error));
  return parsed.data;
}

// 渡せない項目の誤りは、ほかの項目の誤り（必須の項目が無い、など）より先に伝える。
// 理由が分からないまま、AI が同じ項目を付けて送り直すのを防ぐ
const PRIORITY_MESSAGES: ReadonlySet<string> = new Set([OWNED_NOT_ALLOWED, EXISTING_NOT_ALLOWED]);

// 最初の検証エラーを、画面にそのまま出せる 1 文にする
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues.find((candidate) => PRIORITY_MESSAGES.has(candidate.message)) ?? error.issues[0];
  if (!issue) return "入力に誤りがある";
  const path = issue.path.length ? `（${issue.path.join(".")}）` : "";
  return `${issue.message}${path}`;
}
