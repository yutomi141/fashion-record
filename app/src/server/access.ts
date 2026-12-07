import type { MiddlewareHandler } from "hono";
import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from "jose";

// アプリの画面・画面用の API・画像・OAuth の認可画面を、本人だけに限る。
// 本番では Cloudflare Access がログインを受け持ち、ここでは Access が付けた署名つきのヘッダーを検証する。

const ACCESS_HEADER = "Cf-Access-Jwt-Assertion";
const DEV_HOSTS = new Set(["localhost", "127.0.0.1"]);
export const OWNER_ID = "owner";

export type AccessConfig = { teamDomain: string; aud: string; ownerEmail?: string };
export type AccessFailure = "署名を確認できない" | "別の人のログイン";

// Access の署名つきトークンを検証する。鍵の取り方を引数にして、テストでは手元の鍵で確かめられるようにしている
export async function verifyAccessJwt(token: string, config: AccessConfig, getKey: JWTVerifyGetKey): Promise<AccessFailure | null> {
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer: `https://${config.teamDomain}`,
      audience: config.aud,
      algorithms: ["RS256"],
    });
    if (config.ownerEmail && String(payload.email ?? "").toLowerCase() !== config.ownerEmail.toLowerCase()) {
      return "別の人のログイン";
    }
    return null;
  } catch {
    return "署名を確認できない";
  }
}

// Access の公開鍵は、チームのアドレスごとに 1 回だけ取りに行く
const remoteKeys = new Map<string, JWTVerifyGetKey>();
function remoteKeysFor(teamDomain: string): JWTVerifyGetKey {
  let keys = remoteKeys.get(teamDomain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    remoteKeys.set(teamDomain, keys);
  }
  return keys;
}

// ローカルで動かすときだけ本人確認を省く。本番のアドレスでは、AUTH_MODE が誤って設定されていても省かない
export function isLocalDev(request: Request, env: Env): boolean {
  return env.AUTH_MODE === "dev" && DEV_HOSTS.has(new URL(request.url).hostname);
}

export const ownerGuard: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (isLocalDev(c.req.raw, c.env)) return next();

  const { ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD: aud, OWNER_EMAIL: ownerEmail } = c.env;
  if (!teamDomain || !aud) {
    // 設定が無いまま公開された場合は、誰にも見せない
    console.error("ACCESS_TEAM_DOMAIN か ACCESS_AUD が設定されていない");
    return c.json({ error: "ログインの設定が済んでいない" }, 503);
  }
  const token = c.req.header(ACCESS_HEADER);
  if (!token) return c.json({ error: "ログインが必要" }, 401);
  const failure = await verifyAccessJwt(token, { teamDomain, aud, ownerEmail }, remoteKeysFor(teamDomain));
  if (failure) return c.json({ error: "ログインを確認できない" }, 401);
  return next();
};
