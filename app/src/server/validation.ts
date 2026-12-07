import { z } from "zod";
import { CATEGORIES, type DraftPayload, type ItemInput, LIMITS, type LookUpdateInput, type NewLookInput, SEASONS } from "../shared/domain";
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

const unit = z.number().min(0).max(1);
export const rectSchema = z
  .object({ x: unit, y: unit, w: unit.gt(0), h: unit.gt(0) })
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

const newItemSchema = z.object({ ...itemFields, crop: rectSchema.nullish().transform((v) => v ?? null) });

const existingItemSchema = z.object({ existingItemId: z.string().min(1).max(64) }).strict();

const DUPLICATE_ITEM = "同じアイテムを 1 つのコーデに 2 回入れられない";

const titleSchema = requiredText(LIMITS.title, "名前", "名前を入れる");

export const draftPayloadSchema = z.object({
  title: titleSchema,
  seasons: seasonsSchema,
  sourceAccount: optionalText(LIMITS.account, "アカウント名"),
  sourceUrl: httpsUrl,
  crop: rectSchema,
  items: z
    .array(z.union([existingItemSchema, newItemSchema]))
    .min(1, "アイテムを 1 つ以上入れる")
    .max(LIMITS.itemsPerLook)
    // 同じ登録済みアイテムを 2 回指すと、1 つのコーデに同じアイテムの枠が 2 つできるため拒否する
    .refine((items) => {
      const ids = items.flatMap((item) => ("existingItemId" in item ? [item.existingItemId] : []));
      return new Set(ids).size === ids.length;
    }, DUPLICATE_ITEM),
}) satisfies z.ZodType<DraftPayload, unknown>;

export type ParsedDraftPayload = z.output<typeof draftPayloadSchema>;
export type ParsedNewItem = z.output<typeof newItemSchema>;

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
}) satisfies z.ZodType<NewLookInput, unknown>;

export const lookUpdateSchema = z.object({
  title: titleSchema,
  seasons: seasonsSchema,
  sourceAccount: optionalText(LIMITS.account, "アカウント名"),
  sourceUrl: httpsUrl,
  itemIds: itemIdsSchema,
}) satisfies z.ZodType<LookUpdateInput, unknown>;

export type ParsedNewLook = z.output<typeof newLookSchema>;
export type ParsedLookUpdate = z.output<typeof lookUpdateSchema>;

// アイテムの更新。所有はここでは変えない（所有の切り替えの API で代用の解除と一緒に変える）
export const itemUpdateSchema = z.object(itemFields);
export const newItemInputSchema = itemUpdateSchema.extend({
  owned: z.boolean({ error: "所有かどうかは true か false で指定する" }).optional().default(false),
}) satisfies z.ZodType<ItemInput, unknown>;

export type ParsedItemUpdate = z.output<typeof itemUpdateSchema>;
export type ParsedNewItemInput = z.output<typeof newItemInputSchema>;

export const ownedSchema = z.object({ owned: z.boolean({ error: "所有かどうかは true か false で指定する" }) });
export const substituteSchema = z.object({ itemId: z.string({ error: "代用にするアイテムを選ぶ" }).min(1, "代用にするアイテムを選ぶ").max(64, "代用にするアイテムを選ぶ") });

// 着た写真の日付（任意）。YYYY-MM-DD の実在する日付だけを受け付ける
export const wornOnSchema = z
  .string({ error: "日付は YYYY-MM-DD の形で入れる" })
  .trim()
  .refine((v) => v === "" || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)), "日付は YYYY-MM-DD の形で入れる")
  .nullish()
  .transform((v) => (v ? v : null));

// 検証に通らなければ、最初の理由を 400 で返す
export function parseWith<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(400, firstIssue(parsed.error));
  return parsed.data;
}

// 最初の検証エラーを、画面にそのまま出せる 1 文にする
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "入力に誤りがある";
  const path = issue.path.length ? `（${issue.path.join(".")}）` : "";
  return `${issue.message}${path}`;
}
