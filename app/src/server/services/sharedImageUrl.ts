// 未整理の画像の短時間 URL（要件定義書 7.3）。
// /shared/images/<未整理の ID>?exp=<期限（UNIX 秒）>&sig=<署名>
// 署名は HMAC-SHA256 で、対象の ID と期限を含める。鍵は IMAGE_URL_SECRET（32 文字以上）。
// 鍵が設定されていないときは URL を発行しない（検証もすべて失敗にする）

export const SHARED_IMAGE_PATH = "/shared/images";
export const SHARED_URL_TTL_SECONDS = 5 * 60;
export const MIN_SECRET_LENGTH = 32;

export type VerifyFailure = "署名が正しくない" | "期限が切れている" | "URL が正しくない";

const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// 署名の対象。ID と期限の区切りに、ID に入らない文字を使う
const message = (inboxId: string, expires: number) => `inbox-image\n${inboxId}\n${expires}`;

// 使える鍵だけを返す（短すぎる鍵は、設定されていないものとして扱う）
export function usableSecret(env: Pick<Env, "IMAGE_URL_SECRET">): string | null {
  const secret = env.IMAGE_URL_SECRET;
  if (!secret) return null;
  if (secret.length < MIN_SECRET_LENGTH) {
    console.error(`IMAGE_URL_SECRET が ${MIN_SECRET_LENGTH} 文字より短いため、短時間 URL を発行しない`);
    return null;
  }
  return secret;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signSharedImage(secret: string, inboxId: string, expires: number): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(message(inboxId, expires)));
  return base64url(signature);
}

// 期限つきの URL を作る。nowSeconds はテストで時刻を決めるために受け取る
export async function buildSharedImageUrl(
  origin: string,
  secret: string,
  inboxId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ url: string; expiresAt: string }> {
  const expires = nowSeconds + SHARED_URL_TTL_SECONDS;
  const sig = await signSharedImage(secret, inboxId, expires);
  const query = new URLSearchParams({ exp: String(expires), sig });
  return {
    url: `${origin}${SHARED_IMAGE_PATH}/${encodeURIComponent(inboxId)}?${query}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

function base64urlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

// 署名と期限を確かめる。署名の比較は crypto.subtle.verify に任せる（比べる時間が内容で変わらない）
export async function verifySharedImage(
  secret: string | null,
  inboxId: string,
  exp: string | undefined,
  sig: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<VerifyFailure | null> {
  if (!secret || !exp || !sig || !/^\d{1,12}$/.test(exp)) return "URL が正しくない";
  const signature = base64urlToBytes(sig);
  if (!signature) return "署名が正しくない";
  const expires = Number(exp);
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), signature, encoder.encode(message(inboxId, expires)));
  if (!valid) return "署名が正しくない";
  // 署名が正しくても、期限が過ぎているか、発行できる長さより先の期限なら通さない
  if (expires < nowSeconds || expires > nowSeconds + SHARED_URL_TTL_SECONDS) return "期限が切れている";
  return null;
}
