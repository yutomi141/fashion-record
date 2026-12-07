import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { verifyAccessJwt } from "../src/server/access";
import worker from "../src/server/index";
import { callTool, listToolsPage } from "../src/server/mcp/handler";
import { isAllowedRedirectUri } from "../src/server/oauth";
import type { Tool } from "../src/server/mcp/tools";
import type { ConnectionsResponse } from "../src/shared/domain";

// AI 向けの接続の条件を、1 つずつ確かめる
const BASE = "http://localhost";
const RESOURCE = `${BASE}/mcp`;
const MUSE_CALLBACK = "https://agent.meta.ai/api/hatch/oauth/callback";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_STABLE = "https://chatgpt.com/connector_platform_oauth_redirect";
const CHATGPT_CALLBACK = "https://chatgpt.com/connector/oauth/abc_DEF-123";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

type RpcResponse = { jsonrpc: string; id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };

function mcp(body: unknown, token?: string): Promise<Response> {
  return SELF.fetch(RESOURCE, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
const rpc = (method: string, params: Record<string, unknown> = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const initialize = (version: string) =>
  rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } });

async function createKey(name = "Muse"): Promise<{ id: string; key: string }> {
  const res = await SELF.fetch(`${BASE}/api/keys`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; key: string };
}

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function register(redirectUris: string[]): Promise<Response> {
  return SELF.fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "テスト用のAI", redirect_uris: redirectUris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
}

// 動的登録 → 認可画面 → 許可 → トークン、までを通す
async function authorizeFlow(decision: "approve" | "deny", verifierForToken?: string, callback: string = CLAUDE_CALLBACK) {
  const client = (await (await register([callback])).json()) as { client_id: string };
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-123",
    scope: "fukulog",
    resource: RESOURCE,
  });
  const consent = await SELF.fetch(`${BASE}/authorize?${query}`, { redirect: "manual" });
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookie = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  const decided = await SELF.fetch(`${BASE}/authorize?${query}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({ handle, decision }),
  });
  const location = new URL(decided.headers.get("Location") ?? "http://missing");
  const tokenRequest = () =>
    SELF.fetch(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code") ?? "",
        code_verifier: verifierForToken ?? verifier,
        client_id: client.client_id,
        redirect_uri: callback,
        resource: RESOURCE,
      }),
    });
  return { consent, html, decided, location, tokenRequest };
}

describe("/mcp の認証", () => {
  it("Bearer が無い要求は 401 で、WWW-Authenticate が保護リソースの情報の場所を示す", async () => {
    const res = await mcp(initialize("2025-06-18"));
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("保護リソースと認可サーバーの情報を公開している", async () => {
    const resource = (await (await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(RESOURCE);
    expect(resource.authorization_servers).toEqual([BASE]);

    const server = (await (await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(server.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(server.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(server.registration_endpoint).toBe(`${BASE}/oauth/register`);
    expect(server.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("でたらめなキー・失効したキーを拒否する", async () => {
    expect((await mcp(initialize("2025-06-18"), "fklg_not-a-real-key")).status).toBe(401);
    expect((await mcp(initialize("2025-06-18"), "something-else")).status).toBe(401);
    const { id, key } = await createKey();
    expect((await mcp(initialize("2025-06-18"), key)).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/api/keys/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await mcp(initialize("2025-06-18"), key)).status).toBe(401);
  });

  it("API キーは、ハッシュだけを保存する", async () => {
    const { key } = await createKey();
    const row = await env.DB.prepare("SELECT * FROM api_keys").first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(key);
    expect(String(row?.key_hash)).toMatch(/^[0-9a-f]{64}$/);
    // 一覧にも、キーそのものは出ない
    const list = await (await SELF.fetch(`${BASE}/api/connections`)).text();
    expect(list).not.toContain(key);
  });

  it("キーの名前が空なら発行しない", async () => {
    const res = await SELF.fetch(`${BASE}/api/keys`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: " " }) });
    expect(res.status).toBe(400);
  });
});

describe("/mcp の動作（API キーで接続）", () => {
  it("3 つのプロトコルのバージョンのどれでも応答する", async () => {
    const { key } = await createKey();
    for (const version of PROTOCOL_VERSIONS) {
      const res = await mcp(initialize(version), key);
      expect(res.status).toBe(200);
      const body = (await res.json()) as RpcResponse;
      expect(body.result?.protocolVersion).toBe(version);
      expect(body.result?.serverInfo).toMatchObject({ name: "fukulog" });
    }
  });

  it("呼び出しごとに新しい接続でも動く（initialize を送らず、セッションの ID も無い）", async () => {
    const { key } = await createKey();
    const listed = await mcp(rpc("tools/list"), key);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("Mcp-Session-Id")).toBeNull();
    const tools = ((await listed.json()) as RpcResponse).result?.tools as { name: string }[];
    expect(tools.map((t) => t.name)).toContain("list_inbox");

    const called = await mcp(rpc("tools/call", { name: "list_inbox", arguments: {} }), key);
    expect(called.status).toBe(200);
    const result = ((await called.json()) as RpcResponse).result as { isError?: boolean; content: { type: string; text: string }[] };
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toMatchObject({ inbox: [], counts: { waiting: 0, drafted: 0, registered: 0 } });
  });

  it("notifications/initialized を受け付ける", async () => {
    const { key } = await createKey();
    const res = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, key);
    expect(res.status).toBe(202);
  });

  it("リダイレクト（3xx）を返さない", async () => {
    const { key } = await createKey();
    for (const res of [await mcp(initialize("2025-06-18")), await mcp(initialize("2025-06-18"), key), await mcp(rpc("tools/list"), key)]) {
      expect(res.status < 300 || res.status >= 400).toBe(true);
      expect(res.headers.get("Location")).toBeNull();
    }
  });

  it("存在しないツールは、通信は成功のまま isError で返す", async () => {
    const { key } = await createKey();
    const res = await mcp(rpc("tools/call", { name: "no_such_tool", arguments: {} }), key);
    expect(res.status).toBe(200);
    const result = ((await res.json()) as RpcResponse).result as { isError?: boolean };
    expect(result.isError).toBe(true);
  });

  it("POST 以外は 405 を返す", async () => {
    const { key } = await createKey();
    const res = await SELF.fetch(RESOURCE, { headers: { Authorization: `Bearer ${key}`, Accept: "text/event-stream" }, redirect: "manual" });
    expect(res.status).toBe(405);
  });
});

describe("ツールの一覧と失敗の扱い", () => {
  const fakeTools: Tool[] = Array.from({ length: 120 }, (_, i) => ({
    name: `tool_${i}`,
    description: "",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    run: async () => ({}),
  }));

  it("nextCursor でページを送り、最後のページには nextCursor が無い", () => {
    const first = listToolsPage(fakeTools, undefined, 50);
    expect(first.tools).toHaveLength(50);
    expect(first.nextCursor).toBe("50");
    const second = listToolsPage(fakeTools, first.nextCursor, 50);
    expect(second.tools[0]?.name).toBe("tool_50");
    const last = listToolsPage(fakeTools, second.nextCursor, 50);
    expect(last.tools).toHaveLength(20);
    expect("nextCursor" in last).toBe(false);
  });

  it("正しくない cursor はエラーにする", () => {
    for (const cursor of ["abc", "-1", "0", "120", "1.5"]) expect(() => listToolsPage(fakeTools, cursor, 50)).toThrow();
  });

  it("ツールの中で起きた失敗は、内部の情報を出さずに isError で返す", async () => {
    const broken: Tool = { ...fakeTools[0]!, name: "broken", run: async () => { throw new Error("SQLITE: secret detail"); } };
    const result = await callTool([broken], "broken", {}, { env, origin: BASE });
    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first && "text" in first ? first.text : "").not.toContain("secret detail");
  });
});

describe("OAuth 2.0（PKCE・動的クライアント登録）", () => {
  it("Muse と Claude のコールバックは登録でき、許可リストに無いコールバックは拒否する", async () => {
    expect((await register([MUSE_CALLBACK])).status).toBe(201);
    expect((await register([CLAUDE_CALLBACK])).status).toBe(201);

    for (const uris of [["https://evil.example/callback"], [MUSE_CALLBACK, "https://evil.example/callback"], [`${MUSE_CALLBACK}/extra`]]) {
      const res = await register(uris);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
    // 返し先が空の登録は、ライブラリの検証で拒否される
    expect((await register([])).status).toBe(400);
    // 拒否した登録は保存されていない
    const clients = await env.OAUTH_KV.list({ prefix: "client:" });
    expect(clients.keys).toHaveLength(2);
  });

  it("ChatGPT の返し先（固定のものと、接続ごとの ID が付くもの）は登録でき、似せた返し先は拒否する", async () => {
    expect((await register([CHATGPT_STABLE])).status).toBe(201);
    expect((await register([CHATGPT_CALLBACK])).status).toBe(201);
    expect((await register([`https://chatgpt.com/connector/oauth/${"a".repeat(128)}`])).status).toBe(201);

    const lookalikes = [
      "https://chatgpt.com.evil.example/connector/oauth/abc",
      "https://evil.example/chatgpt.com/connector/oauth/abc",
      "https://chatgpt.com/connector/oauth/../x",
      "https://chatgpt.com/connector/oauth/abc/../../x",
      "https://chatgpt.com/connector/oauth/",
      `https://chatgpt.com/connector/oauth/${"a".repeat(129)}`,
      "https://chatgpt.com/connector/oauth/abc?next=https://evil.example",
      "https://chatgpt.com/connector/oauth/abc#frag",
      "https://chatgpt.com/connector/oauth/abc\n",
      "https://chatgpt.com/connector/oauth/a.b",
      "https://chatgpt.com/connector/oauth/abc/extra",
      "http://chatgpt.com/connector/oauth/abc",
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector_platform_oauth_redirect?x=1",
      "https://chatgpt.com/connector_platform_oauth_redirect/",
      "https://chatgpt.com:443/connector/oauth/abc",
      "https://user@chatgpt.com/connector/oauth/abc",
      "https://CHATGPT.com/connector/oauth/abc",
    ];
    for (const uri of lookalikes) {
      expect(isAllowedRedirectUri(uri), uri).toBe(false);
      const res = await register([uri]);
      expect(res.status, uri).toBe(400);
    }
    expect(isAllowedRedirectUri(CHATGPT_STABLE)).toBe(true);
    expect(isAllowedRedirectUri(CHATGPT_CALLBACK)).toBe(true);
    expect(isAllowedRedirectUri(CLAUDE_CALLBACK)).toBe(true);
    // 拒否した登録は保存されていない
    expect((await env.OAUTH_KV.list({ prefix: "client:" })).keys).toHaveLength(3);
  });

  it("ChatGPT の返し先でも、認可画面からトークンまで通る。画面は新しくできることと、できないことを書く", async () => {
    const { html, decided, location, tokenRequest } = await authorizeFlow("approve", undefined, CHATGPT_CALLBACK);
    expect(html).toContain("タグ付け");
    expect(html).toContain("着た記録の追加");
    expect(html).toContain("画像の差し替え");
    expect(html).toContain("破棄の提案");
    expect(html).toContain("削除と、所有の変更");
    expect(html).not.toMatch(/ChatGPT|Claude|Muse/);
    expect(decided.status).toBe(302);
    expect(`${location.origin}${location.pathname}`).toBe(CHATGPT_CALLBACK);
    expect((await tokenRequest()).status).toBe(200);
  });

  it("認可画面で許可すると、トークンが発行され、そのトークンで /mcp を呼べる", async () => {
    const { consent, html, decided, location, tokenRequest } = await authorizeFlow("approve");
    expect(consent.status).toBe(200);
    expect(html).toContain("テスト用のAI");
    expect(html).toContain("claude.ai");

    expect(decided.status).toBe(302);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(location.searchParams.get("state")).toBe("state-123");
    expect(location.searchParams.get("code")).toBeTruthy();

    const tokenRes = await tokenRequest();
    expect(tokenRes.status).toBe(200);
    const token = (await tokenRes.json()) as { access_token: string; token_type: string; expires_in: number; resource?: string };
    expect(token.token_type.toLowerCase()).toBe("bearer");
    expect(token.expires_in).toBeGreaterThan(0);
    expect(token.resource).toBe(RESOURCE);

    const listed = await mcp(rpc("tools/list"), token.access_token);
    expect(listed.status).toBe(200);

    // 設定画面の一覧に出て、失効させるとトークンが使えなくなる
    const connections = (await (await SELF.fetch(`${BASE}/api/connections`)).json()) as ConnectionsResponse;
    expect(connections.mcpUrl).toBe(RESOURCE);
    expect(connections.grants).toHaveLength(1);
    expect(connections.grants[0]).toMatchObject({ name: "テスト用のAI", redirectUri: CLAUDE_CALLBACK });
    expect((await SELF.fetch(`${BASE}/api/grants/${connections.grants[0]?.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await mcp(rpc("tools/list"), token.access_token)).status).toBe(401);
  });

  it("PKCE の検証値が違うと、トークンを発行しない", async () => {
    const { tokenRequest } = await authorizeFlow("approve", "wrong-verifier-wrong-verifier-wrong-verifier-123");
    const res = await tokenRequest();
    expect(res.status).toBe(400);
  });

  it("別のリソース向けのトークンは発行しない", async () => {
    const client = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: CLAUDE_CALLBACK,
      code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s", resource: "https://other.example/mcp",
    });
    const res = await SELF.fetch(`${BASE}/authorize?${query}`, { redirect: "manual" });
    // 相手は確認できているので、エラーは相手へ返す。認可コードは付かない
    const location = new URL(res.headers.get("Location") ?? "http://missing");
    expect(res.status).toBe(302);
    expect(location.searchParams.get("error")).toBe("invalid_target");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it("「許可しない」を押すと、access_denied を返し、認可コードは渡さない", async () => {
    const { decided, location } = await authorizeFlow("deny");
    expect(decided.status).toBe(302);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it("登録されていない相手からの認可の要求は、相手へ返さず画面に表示する", async () => {
    const query = new URLSearchParams({ response_type: "code", client_id: "no-such-client", redirect_uri: "https://evil.example/cb", state: "s" });
    const res = await SELF.fetch(`${BASE}/authorize?${query}`, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });
});

describe("本人確認（Cloudflare Access）", () => {
  const PROD = "https://fukulog.example.workers.dev";
  const configured = { ...env, ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud-123" };

  async function call(path: string, overrides: Partial<Env>, headers: Record<string, string> = {}): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${PROD}${path}`, { headers, redirect: "manual" }), { ...env, ...overrides } as Env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it("本番のアドレスでは、AUTH_MODE=dev が設定されていても本人確認を省かない", async () => {
    expect(env.AUTH_MODE).toBe("dev");
    expect((await call("/api/looks?season=winter", {})).status).toBe(503);
    expect((await call("/img/inbox/00000000-0000-0000-0000-000000000000", {})).status).toBe(503);
    expect((await call("/authorize", {})).status).toBe(503);
  });

  it("Access のヘッダーが無い・壊れている要求を拒否する", async () => {
    for (const path of ["/api/looks?season=winter", "/api/connections", "/api/inbox", "/img/inbox/00000000-0000-0000-0000-000000000000", "/authorize"]) {
      expect((await call(path, configured)).status).toBe(401);
      expect((await call(path, configured, { "Cf-Access-Jwt-Assertion": "not-a-jwt" })).status).toBe(401);
    }
  });

  it("/mcp は Access を通さず、Bearer で保護する（リダイレクトを返さない）", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${PROD}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(initialize("2025-06-18")) }),
      configured as Env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`${PROD}/.well-known/oauth-protected-resource`);
  });

  it("Access の署名・宛先・発行元・期限・メールアドレスを検証する", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
    const config = { teamDomain: "team.cloudflareaccess.com", aud: "aud-123", ownerEmail: "Owner@Example.com" };
    const sign = (claims: { iss?: string; aud?: string; email?: string; exp?: string }, key = privateKey) =>
      new SignJWT({ email: claims.email ?? "owner@example.com" })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(claims.iss ?? "https://team.cloudflareaccess.com")
        .setAudience(claims.aud ?? "aud-123")
        .setIssuedAt()
        .setExpirationTime(claims.exp ?? "5m")
        .sign(key);

    expect(await verifyAccessJwt(await sign({}), config, jwks)).toBeNull();
    expect(await verifyAccessJwt(await sign({ aud: "another-app" }), config, jwks)).toBe("署名を確認できない");
    expect(await verifyAccessJwt(await sign({ iss: "https://evil.cloudflareaccess.com" }), config, jwks)).toBe("署名を確認できない");
    expect(await verifyAccessJwt(await sign({ exp: "-1m" }), config, jwks)).toBe("署名を確認できない");
    expect(await verifyAccessJwt(await sign({}, other.privateKey), config, jwks)).toBe("署名を確認できない");
    expect(await verifyAccessJwt(await sign({ email: "someone@example.com" }), config, jwks)).toBe("別の人のログイン");
    expect(await verifyAccessJwt("not-a-jwt", config, jwks)).toBe("署名を確認できない");
  });
});
