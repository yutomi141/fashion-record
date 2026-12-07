import {
  AuthorizationError,
  type ConsentDescription,
  OAuthProvider,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { OWNER_ID } from "./access";
import { mcpHandler } from "./mcp/handler";
import { ApiKeyService } from "./services/apiKeyService";

// AI 向けの認証。
// - OAuth 2.0（認可コード、PKCE の S256、動的クライアント登録）は Claude と ChatGPT が使う
// - API キー（Bearer）は Muse が使う
// どちらも /mcp に届く前に、ここで検証する

export const MCP_PATH = "/mcp";
export const AUTHORIZE_PATH = "/authorize";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER_PATH = "/oauth/register";
export const SCOPES = ["fukulog"];

// 認可の結果を返す先として認めるアドレス。ここに無い先へは、認可コードを渡さない
export const ALLOWED_REDIRECT_URIS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://agent.meta.ai/api/hatch/oauth/callback",
];

// ChatGPT の接続（アプリ）の返し先。固定の 1 つと、接続ごとの ID が付くもの。
// ID は英数字・_・- の 1〜128 文字だけを認め、ほかの組み立て（別のホスト・クエリ・フラグメント・..）は通さない
const CHATGPT_STABLE_REDIRECT_URI = "https://chatgpt.com/connector_platform_oauth_redirect";
const CHATGPT_CALLBACK_REDIRECT_URI = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

// 認可の結果を返してよい先か。文字列のまま比べる（URL として読み直すと、表記の違いで通ってしまうおそれがあるため）
export function isAllowedRedirectUri(uri: string): boolean {
  return ALLOWED_REDIRECT_URIS.includes(uri) || uri === CHATGPT_STABLE_REDIRECT_URI || CHATGPT_CALLBACK_REDIRECT_URI.test(uri);
}

export const publicOrigin = (request: Request, env: Env): string => env.PUBLIC_ORIGIN ?? new URL(request.url).origin;

function options(origin: string, defaultHandler: OAuthProviderOptions<Env>["defaultHandler"]): OAuthProviderOptions<Env> {
  const resource = `${origin}${MCP_PATH}`;
  return {
    apiRoute: MCP_PATH,
    apiHandler: mcpHandler,
    defaultHandler,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    scopesSupported: SCOPES,
    requiredScopes: SCOPES,
    resourceMetadata: { resource, authorization_servers: [origin] },

    // 動的クライアント登録は、認めた返し先だけを登録できる
    clientRegistrationCallback: async ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      const allowed = Array.isArray(uris) && uris.length > 0 && uris.every((uri) => typeof uri === "string" && isAllowedRedirectUri(uri));
      if (!allowed) {
        return { code: "invalid_redirect_uri", description: "この redirect_uri は登録できない", status: 400 };
      }
    },

    // このサーバーが発行した API キーを、Bearer として受ける
    resolveExternalToken: async ({ token, env }) => {
      const keyId = await new ApiKeyService(env.DB).verify(token);
      if (!keyId) return null;
      return { props: { via: "api_key", keyId }, audience: resource };
    },
  };
}

// 公開しているアドレスごとに 1 つ作って使い回す（ローカルと本番でアドレスが違うため、起動時には決められない）
const providers = new Map<string, OAuthProvider<Env>>();
export function providerFor(origin: string, defaultHandler: OAuthProviderOptions<Env>["defaultHandler"]): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>(options(origin, defaultHandler));
    providers.set(origin, provider);
  }
  return provider;
}

// ── 認可画面 ──
// 本人が「この AI に接続を許可する」を押す画面。ownerGuard の内側に置く（app.ts）

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const PAGE_STYLE = `
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;color:#161a22;background:#fff;line-height:1.7;-webkit-font-smoothing:antialiased}
  main{max-width:430px;margin:0 auto;padding:40px 18px}
  h1{font-size:22px;line-height:1.4;margin:0 0 14px}
  p{font-size:14px;color:#566074;margin:0 0 12px}
  strong{color:#161a22}
  .to{background:#f2f4f7;border-radius:4px;padding:12px 14px;font-size:13px;overflow-wrap:anywhere}
  .actions{display:flex;gap:8px;margin-top:22px}
  button{flex:1;font:inherit;font-weight:700;font-size:14px;padding:12px;border:0;border-radius:4px;background:#f2f4f7;color:#161a22;cursor:pointer}
  button.primary{background:#27457a;color:#fff}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function consentPage(details: ConsentDescription, handle: string): string {
  const name = escapeHtml(details.clientName || "名前の無いアプリ");
  return page(
    "ふくログへの接続を許可",
    `<h1>「${name}」に、ふくログへの接続を許可する？</h1>
     <p>許可すると、このアプリは未整理の画像の取得、登録案の保存、コーデとアイテムの検索、コーデへのタグ付け、着た記録の追加、アイテムの画像の差し替え、未整理の破棄の提案ができる。削除と、所有の変更と、登録案の確定はできない。</p>
     <p>アプリの名前はアプリ自身が名乗ったもので、確認されていない。接続の結果は次の宛先に送られる。</p>
     <p class="to"><strong>${escapeHtml(details.redirectHost)}</strong><br>${escapeHtml(details.redirectUri)}</p>
     <form method="post">
       <input type="hidden" name="handle" value="${escapeHtml(handle)}">
       <div class="actions">
         <button name="decision" value="deny">許可しない</button>
         <button class="primary" name="decision" value="approve">許可する</button>
       </div>
     </form>`,
  );
}

const errorPage = (message: string) =>
  new Response(page("接続できない", `<h1>接続を続けられない</h1><p>${escapeHtml(message)}</p><p>AI の側で、接続をもう一度やり直す。</p>`), {
    status: 400,
    headers: { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY" },
  });

// 相手と返し先を確認できたエラーだけ、相手へ返す。それ以外は、この画面に表示する
function handleAuthorizeError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return errorPage(error.description || "要求の内容が正しくない。");
  }
  throw error;
}

export const authorizeRoutes = new Hono<{ Bindings: Env }>();

authorizeRoutes.get("/", async (c) => {
  try {
    const oauth = c.env.OAUTH_PROVIDER;
    const request = await oauth.parseAuthRequest(c.req.raw);
    if (!isAllowedRedirectUri(request.redirectUri)) return errorPage("この返し先は、ふくログでは認めていない。");
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(consentPage(details, consent.handle), { headers: consent.headers });
  } catch (error) {
    return handleAuthorizeError(error);
  }
});

authorizeRoutes.post("/", async (c) => {
  try {
    const oauth = c.env.OAUTH_PROVIDER;
    const form = await c.req.raw.clone().formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: SCOPES });
    if (!isAllowedRedirectUri(approved.request.redirectUri)) return errorPage("この返し先は、ふくログでは認めていない。");
    const client = await oauth.lookupClient(approved.request.clientId);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER_ID,
      // 設定画面の「接続中の AI」に出す名前
      metadata: { clientName: client?.clientName ?? null },
      scope: approved.request.scope,
      props: { via: "oauth" },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    return handleAuthorizeError(error);
  }
});
