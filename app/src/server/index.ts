import { Hono } from "hono";

const app = new Hono<{ Bindings: Env }>();

// 動作確認用。D1 に接続できることも合わせて確かめる
app.get("/api/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({ ok: true });
  } catch (e) {
    console.error("D1 に接続できない", e);
    return c.json({ ok: false, error: "データベースに接続できない" }, 500);
  }
});

app.notFound((c) => c.json({ error: "見つからない" }, 404));
app.onError((e, c) => {
  console.error(e);
  return c.json({ error: "サーバーでエラーが起きた" }, 500);
});

export default app;
