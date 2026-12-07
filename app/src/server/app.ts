import { Hono } from "hono";
import { type ConnectionsResponse, IMAGE_KEY } from "../shared/domain";
import { OWNER_ID, ownerGuard } from "./access";
import { AppError, notFound } from "./errors";
import { readForm, readJson, readOptionalJson } from "./http";
import { AUTHORIZE_PATH, MCP_PATH, authorizeRoutes, publicOrigin } from "./oauth";
import { backupRoutes } from "./routes/backup";
import { itemRoutes } from "./routes/items";
import { lookRoutes } from "./routes/looks";
import { slotRoutes } from "./routes/slots";
import { tagRoutes } from "./routes/tags";
import { ApiKeyService } from "./services/apiKeyService";
import { ConfirmDraft } from "./services/confirmDraft";
import { InboxService } from "./services/inboxService";
import { SHARED_IMAGE_PATH, usableSecret, verifySharedImage } from "./services/sharedImageUrl";
import { WearService } from "./services/wearService";
import { confirmDraftSchema, mergeInboxSchema, parseDraftPayload, parseWith } from "./validation";

const IMAGE_CACHE = "private, max-age=86400";

const app = new Hono<{ Bindings: Env }>();

const inboxService = (env: Env) => new InboxService(env.DB, env.IMAGES);

// 画面用の API・画像・OAuth の認可画面は、本人だけが使える
app.use("/api/*", ownerGuard);
app.use("/img/*", ownerGuard);
app.use(AUTHORIZE_PATH, ownerGuard);
app.route(AUTHORIZE_PATH, authorizeRoutes);

// 動作確認用。D1 に接続できることも合わせて確かめる
app.get("/api/health", async (c) => {
  await c.env.DB.prepare("SELECT 1").first();
  return c.json({ ok: true });
});

// ── AI との接続（設定画面） ──
app.get("/api/connections", async (c) => {
  const [keys, grants] = await Promise.all([new ApiKeyService(c.env.DB).list(), c.env.OAUTH_PROVIDER.listUserGrants(OWNER_ID)]);
  return c.json({
    mcpUrl: `${publicOrigin(c.req.raw, c.env)}${MCP_PATH}`,
    keys,
    grants: grants.items.map((grant) => ({
      id: grant.id,
      name: String((grant.metadata as { clientName?: unknown } | null)?.clientName ?? "名前の無いアプリ"),
      redirectUri: grant.redirectUri ?? null,
      createdAt: new Date(grant.createdAt * 1000).toISOString(),
    })),
  } satisfies ConnectionsResponse);
});

app.post("/api/keys", async (c) => {
  const body = (await readJson(c.req.raw)) as { name?: unknown } | null;
  return c.json(await new ApiKeyService(c.env.DB).create(body?.name), 201);
});

app.delete("/api/keys/:id", async (c) => {
  await new ApiKeyService(c.env.DB).revoke(c.req.param("id"));
  return c.json({ ok: true });
});

app.delete("/api/grants/:id", async (c) => {
  await c.env.OAUTH_PROVIDER.revokeGrant(c.req.param("id"), OWNER_ID);
  return c.json({ ok: true });
});

// ── 未整理 ──
app.get("/api/inbox", async (c) => c.json({ inbox: await inboxService(c.env).list() }));

app.post("/api/inbox", async (c) => {
  const form = await readForm(c.req);
  const created = await inboxService(c.env).upload(form.image, Number(form.width), Number(form.height));
  return c.json(created, 201);
});

app.post("/api/inbox/:id/drafts", async (c) => {
  const payload = parseDraftPayload(await readJson(c.req.raw));
  return c.json(await inboxService(c.env).createDraft(c.req.param("id"), payload), 201);
});

// 未整理 1 枚の破棄。未確定の登録案もすべて破棄し、元の画像を消す
app.post("/api/inbox/:id/discard", async (c) => {
  await inboxService(c.env).discardInbox(c.req.param("id"));
  return c.json({ ok: true });
});

// AI がまとめた情報用の 1 枚を、別の未整理に戻す
app.post("/api/inbox/:id/separate", async (c) => {
  await inboxService(c.env).separate(c.req.param("id"));
  return c.json({ ok: true });
});

// 本人が 2 枚を 1 件にまとめる。:id は写真として使う未整理、本文の infoInboxId はアカウント名などが写った 1 枚。
// まとめた 1 枚の未確定の登録案は破棄する
app.post("/api/inbox/:id/merge", async (c) => {
  const { infoInboxId } = parseWith(mergeInboxSchema, await readJson(c.req.raw));
  await inboxService(c.env).merge(c.req.param("id"), infoInboxId);
  return c.json({ ok: true });
});

// AI の破棄の提案を取り下げる（本人が残すと決めた）
app.delete("/api/inbox/:id/discard-suggestion", async (c) => {
  await inboxService(c.env).clearDiscardSuggestion(c.req.param("id"));
  return c.json({ ok: true });
});

app.post("/api/drafts/:id/discard", async (c) => {
  await inboxService(c.env).discardDraft(c.req.param("id"));
  return c.json({ ok: true });
});

app.put("/api/drafts/:id", async (c) => {
  const payload = parseDraftPayload(await readJson(c.req.raw));
  await inboxService(c.env).updateDraft(c.req.param("id"), payload);
  return c.json({ ok: true });
});

// 登録案の確定。本文の owned でアイテムごとの所有を渡す（コーデもアイテムだけも。省くと、すべて気になる）。
// コーデの登録案では、substitutes で使う代用を渡す（省くと、AI の代用の候補をすべて使う）
app.post("/api/drafts/:id/confirm", async (c) => {
  const { owned, substitutes } = parseWith(confirmDraftSchema, await readOptionalJson(c.req.raw));
  const service = new ConfirmDraft(c.env.DB, inboxService(c.env));
  return c.json(await service.call(c.req.param("id"), owned, substitutes));
});

// ── コーデ・アイテム・枠 ──
app.route("/api/looks", lookRoutes);
app.route("/api/items", itemRoutes);
app.route("/api/slots", slotRoutes);
app.route("/api/tags", tagRoutes);

// 着た記録の削除（追加はコーデの API の POST /api/looks/:id/wears）
app.delete("/api/wears/:id", async (c) => {
  await new WearService(c.env.DB).delete(c.req.param("id"));
  return c.json({ ok: true });
});
// ── 書き出しと復元 ──
app.route("/api/backup", backupRoutes);

// ── 画像 ──
app.get("/img/:kind/:id", async (c) => {
  const key = `${c.req.param("kind")}/${c.req.param("id")}`;
  if (!IMAGE_KEY.test(key)) throw notFound("画像");
  const object = await c.env.IMAGES.get(key);
  if (!object) throw notFound("画像");
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": IMAGE_CACHE,
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// 未整理の画像の短時間 URL。本人確認（ownerGuard）の外に置き、署名を鍵の代わりにする。
// 期限切れ・署名の不一致・対象の違いは 403
app.get(`${SHARED_IMAGE_PATH}/:id`, async (c) => {
  const id = c.req.param("id");
  const failure = await verifySharedImage(usableSecret(c.env), id, c.req.query("exp"), c.req.query("sig"));
  if (failure) return c.json({ error: failure }, 403);
  const row = await c.env.DB.prepare("SELECT image_key FROM inbox WHERE id = ?1 AND status != 'discarded'").bind(id).first<{ image_key: string | null }>();
  const object = row?.image_key ? await c.env.IMAGES.get(row.image_key) : null;
  if (!object) throw notFound("画像");
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      // 期限のある URL なので、共有のキャッシュに残さない
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
});

app.notFound((c) => c.json({ error: "見つからない" }, 404));
app.onError((e, c) => {
  if (e instanceof AppError) return c.json({ error: e.message }, e.status);
  console.error(e);
  return c.json({ error: "サーバーでエラーが起きた" }, 500);
});

export default app;
