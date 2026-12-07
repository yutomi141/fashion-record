import { Hono } from "hono";
import { LOOK_FILTERS, type LooksResponse, type OkResponse, SEASONS, type WornPhoto } from "../../shared/domain";
import { notFound } from "../errors";
import { parseQuery, readForm, readJson } from "../http";
import { LookQueries } from "../queries/lookQueries";
import { LookService } from "../services/lookService";
import { WornPhotoService } from "../services/wornPhotoService";
import { lookItemSchema, lookUpdateSchema, newLookSchema, parseTagQuery, parseWith, rectSchema, wornOnSchema } from "../validation";

// コーデの API（/api/looks）
export const lookRoutes = new Hono<{ Bindings: Env }>();

// 一覧。季節・揃い具合・タグで絞り込む。季節ごとの件数は、絞り込みに関係なく全件で数える。
// tags は、その季節のコーデに付いているタグと件数（揃い具合・タグの絞り込みには左右されない）
lookRoutes.get("/", async (c) => {
  const season = parseQuery(c.req.query("season"), SEASONS, "季節の指定が正しくない");
  const filter = parseQuery(c.req.query("filter"), LOOK_FILTERS, "絞り込みの指定が正しくない") ?? "all";
  const tag = parseTagQuery(c.req.query("tag"));
  const queries = new LookQueries(c.env.DB);
  const [looks, counts, tags] = await Promise.all([queries.list(season, filter, tag), queries.seasonCounts(), queries.tagCounts(season)]);
  return c.json({ looks, counts, tags } satisfies LooksResponse);
});

lookRoutes.get("/:id", async (c) => {
  const look = await new LookQueries(c.env.DB).find(c.req.param("id"));
  if (!look) throw notFound("コーデ");
  return c.json(look);
});

lookRoutes.post("/", async (c) => {
  const input = parseWith(newLookSchema, await readJson(c.req.raw));
  return c.json(await new LookService(c.env.DB, c.env.IMAGES).create(input), 201);
});

lookRoutes.put("/:id", async (c) => {
  const input = parseWith(lookUpdateSchema, await readJson(c.req.raw));
  await new LookService(c.env.DB, c.env.IMAGES).update(c.req.param("id"), input);
  return c.json({ ok: true } satisfies OkResponse);
});

// 登録済みのアイテムを 1 点、お手本としてコーデに足す（{ itemId }）。種類の順の位置に入る
lookRoutes.post("/:id/slots", async (c) => {
  const { itemId } = parseWith(lookItemSchema, await readJson(c.req.raw));
  return c.json(await new LookService(c.env.DB, c.env.IMAGES).addItem(c.req.param("id"), itemId), 201);
});

lookRoutes.delete("/:id", async (c) => {
  await new LookService(c.env.DB, c.env.IMAGES).delete(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});

// 写真（multipart の image）。置き換えると切り抜き範囲は全体に戻る
lookRoutes.put("/:id/image", async (c) => {
  const form = await readForm(c.req);
  return c.json(await new LookService(c.env.DB, c.env.IMAGES).setImage(c.req.param("id"), form.image));
});

lookRoutes.delete("/:id/image", async (c) => {
  await new LookService(c.env.DB, c.env.IMAGES).removeImage(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});

// 切り抜き範囲（元の画像に対する割合）
lookRoutes.put("/:id/crop", async (c) => {
  const crop = parseWith(rectSchema, await readJson(c.req.raw));
  await new LookService(c.env.DB, c.env.IMAGES).setCrop(c.req.param("id"), crop);
  return c.json({ ok: true } satisfies OkResponse);
});

// ── 着た写真 ──
lookRoutes.get("/:id/worn", async (c) => {
  const queries = new LookQueries(c.env.DB);
  const id = c.req.param("id");
  const [look, photos] = await Promise.all([c.env.DB.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(id).first(), queries.wornPhotos(id)]);
  if (!look) throw notFound("コーデ");
  return c.json({ photos } satisfies { photos: WornPhoto[] });
});

// multipart の image と、任意の wornOn（YYYY-MM-DD）
lookRoutes.post("/:id/worn", async (c) => {
  const form = await readForm(c.req);
  const wornOn = parseWith(wornOnSchema, typeof form.wornOn === "string" ? form.wornOn : null);
  return c.json(await new WornPhotoService(c.env.DB, c.env.IMAGES).add(c.req.param("id"), form.image, wornOn), 201);
});

lookRoutes.delete("/:id/worn/:photoId", async (c) => {
  await new WornPhotoService(c.env.DB, c.env.IMAGES).delete(c.req.param("id"), c.req.param("photoId"));
  return c.json({ ok: true } satisfies OkResponse);
});
