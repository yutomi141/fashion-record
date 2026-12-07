import type { HonoRequest } from "hono";
import { AppError } from "./errors";

// リクエストの本文を JSON として読む。読めなければ 400
export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new AppError(400, "送られた内容を読み取れない");
  }
}

// 本文を省ける要求の JSON を読む。空なら空のオブジェクトとして扱う
export async function readOptionalJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, "送られた内容を読み取れない");
  }
}

// クエリの値が決められた候補のどれかであることを確かめる。指定が無ければ null、候補に無ければ 400
export function parseQuery<T extends string>(raw: string | undefined, allowed: readonly T[], message: string): T | null {
  if (raw === undefined) return null;
  if (!(allowed as readonly string[]).includes(raw)) throw new AppError(400, message);
  return raw as T;
}

// D1 の外部キー制約の違反かどうか
export const isForeignKeyError = (e: unknown): boolean => e instanceof Error && e.message.includes("FOREIGN KEY");

// multipart の本文を読む。読めなければ 400
export async function readForm(req: HonoRequest): Promise<Record<string, unknown>> {
  try {
    return await req.parseBody();
  } catch {
    throw new AppError(400, "送られた内容を読み取れない");
  }
}
