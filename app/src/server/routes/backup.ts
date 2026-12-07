import { Hono } from "hono";
import { readForm, readJson } from "../http";
import { AutoBackupService } from "../services/autoBackupService";
import { BackupService } from "../services/backupService";

// 書き出しと復元の API（/api/backup）。本人確認（ownerGuard）の内側に置く
export const backupRoutes = new Hono<{ Bindings: Env }>();

const service = (env: Env) => new BackupService(env.DB, env.IMAGES);
const NO_STORE = { "Cache-Control": "private, no-store" };

// 書き出す内容（行と画像の一覧）。画像そのものは /img/* から 1 枚ずつ取る
backupRoutes.get("/", async (c) => c.json(await service(c.env).exportData(), 200, NO_STORE));

// 今のデータの件数と、空かどうか
backupRoutes.get("/status", async (c) => c.json(await service(c.env).status(), 200, NO_STORE));

// 復元の前の確認。ファイルの中身を検証し、今の件数と、すでにある画像を返す。何も書き換えない
backupRoutes.post("/check", async (c) => c.json(await service(c.env).check(await readJson(c.req.raw))));

// 復元する画像 1 枚（multipart の image）。キーは <inbox|looks|items|worn>/<uuid> だけを受け付ける
backupRoutes.put("/images/:kind/:id", async (c) => {
  const form = await readForm(c.req);
  await service(c.env).putImage(`${c.req.param("kind")}/${c.req.param("id")}`, form.image);
  return c.json({ ok: true });
});

// 行を入れ替える。本文は { backup, confirm }。データがあるときは confirm に確認の言葉が要る
backupRoutes.post("/restore", async (c) => c.json(await service(c.env).restore(await readJson(c.req.raw))));

// 毎日の自動バックアップ（R2 の backups/）の、残っている日付
backupRoutes.get("/auto", async (c) => c.json(await new AutoBackupService(c.env.DB, c.env.IMAGES).status(), 200, NO_STORE));

// 自動バックアップのその日の状態に戻す。本文は { confirm }。データがあるときは確認の言葉が要る（ふだんの復元と同じ）
backupRoutes.post("/auto/:date/restore", async (c) => {
  const { confirm } = ((await readJson(c.req.raw)) ?? {}) as { confirm?: unknown };
  return c.json(await new AutoBackupService(c.env.DB, c.env.IMAGES).restore(c.req.param("date"), confirm));
});
