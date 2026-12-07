import { z } from "zod";
import { CATEGORIES, type DraftPayload, LIMITS, SEASONS } from "../shared/domain";

// 空文字は「未入力」として null にそろえる
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const httpsUrl = z
  .string()
  .trim()
  .max(LIMITS.url)
  .refine((v) => /^https?:\/\//.test(v), "URL は http:// か https:// で始める")
  .nullish()
  .transform((v) => (v ? v : null));

const unit = z.number().min(0).max(1);
export const rectSchema = z
  .object({ x: unit, y: unit, w: unit.gt(0), h: unit.gt(0) })
  .refine((r) => r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001, "切り抜き範囲が画像からはみ出している");

const newItemSchema = z.object({
  category: z.enum(CATEGORIES),
  subcategory: optionalText(LIMITS.subcategory),
  brand: optionalText(LIMITS.brand),
  name: z.string().trim().min(1, "アイテムの名前を入れる").max(LIMITS.name),
  color: optionalText(LIMITS.color),
  size: optionalText(LIMITS.size),
  price: z.number().int().min(0).max(LIMITS.price).nullish().transform((v) => v ?? null),
  productUrl: httpsUrl,
  crop: rectSchema.nullish().transform((v) => v ?? null),
});

const existingItemSchema = z.object({ existingItemId: z.string().min(1).max(64) }).strict();

export const draftPayloadSchema = z.object({
  title: z.string().trim().min(1, "名前を入れる").max(LIMITS.title),
  seasons: z
    .array(z.enum(SEASONS))
    .min(1, "季節を 1 つ以上選ぶ")
    // 重複を除き、春夏秋冬の順にそろえる
    .transform((v) => SEASONS.filter((s) => v.includes(s))),
  sourceAccount: optionalText(LIMITS.account),
  sourceUrl: httpsUrl,
  crop: rectSchema,
  items: z.array(z.union([existingItemSchema, newItemSchema])).min(1, "アイテムを 1 つ以上入れる").max(LIMITS.itemsPerLook),
}) satisfies z.ZodType<DraftPayload, unknown>;

export type ParsedDraftPayload = z.output<typeof draftPayloadSchema>;
export type ParsedNewItem = z.output<typeof newItemSchema>;

// 最初の検証エラーを、画面にそのまま出せる 1 文にする
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "入力に誤りがある";
  const path = issue.path.length ? `（${issue.path.join(".")}）` : "";
  return `${issue.message}${path}`;
}
