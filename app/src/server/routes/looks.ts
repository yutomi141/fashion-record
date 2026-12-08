import { Hono } from "hono";
import { jstDate } from "../../shared/dates";
import { LOOK_FILTERS, type LogWearResponse, type LookSearchResponse, type LookWearsResponse, type LooksResponse, type OkResponse, SEASONS, type WornPhoto } from "../../shared/domain";
import { notFound } from "../errors";
import { parseQuery, readForm, readJson, readOptionalJson } from "../http";
import { LookQueries } from "../queries/lookQueries";
import { WearQueries } from "../queries/wearQueries";
import { LookService } from "../services/lookService";
import { WearService } from "../services/wearService";
import { WornPhotoService } from "../services/wornPhotoService";
import {
  logWearSchema,
  lookItemSchema,
  lookUpdateSchema,
  newLookSchema,
  parseLookSearchQuery,
  parseTagQuery,
  parseWith,
  rectSchema,
  wornDateSchema,
  wornOnSchema,
} from "../validation";

// 季節をまたぐ検索で返すコーデの上限
const LOOK_TEXT_SEARCH_LIMIT = 50;

// コーデの API（/api/looks）
export const lookRoutes = new Hono<{ Bindings: Env }>();

// 一覧。季節（省くと四季すべて）・揃い具合・タグで絞り込む。季節ごとの件数は、絞り込みに関係なく全件で数える。
// tags は、その季節のコーデに付いているタグと件数（揃い具合・タグの絞り込みには左右されない）
lookRoutes.get("/", async (c) => {
  const season = parseQuery(c.req.query("season"), SEASONS, "季節の指定が正しくない");
  const filter = parseQuery(c.req.query("filter"), LOOK_FILTERS, "絞り込みの指定が正しくない") ?? "all";
  const tag = parseTagQuery(c.req.query("tag"));
  const queries = new LookQueries(c.env.DB);
  const [looks, counts, total, tags] = await Promise.all([queries.list(season, filter, tag), queries.seasonCounts(), queries.totalCount(), queries.tagCounts(season)]);
  return c.json({ looks, counts, total, tags } satisfies LooksResponse);
});

// 季節をまたいで言葉で探す（q: 1〜40 文字）。名前・タグ・メモ・アイテムのブランド・名前・色に合うコーデを、新しい順に上限まで。
// /:id より先に置く
lookRoutes.get("/search", async (c) => {
  const q = parseLookSearchQuery(c.req.query("q"));
  const looks = await new LookQueries(c.env.DB).searchText(q, LOOK_TEXT_SEARCH_LIMIT);
  return c.json({ looks } satisfies LookSearchResponse);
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
  await new LookService(c.env.DB, c.env.IMAGES).setCrop(c.req.param("id"), crop, "owner");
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

// 着た写真の日付を直す（{ wornOn: YYYY-MM-DD | null }）。新しい日付があれば、その日の着た記録も付ける
lookRoutes.put("/:id/worn/:photoId", async (c) => {
  const { wornOn } = parseWith(wornDateSchema, await readJson(c.req.raw));
  await new WornPhotoService(c.env.DB, c.env.IMAGES).setDate(c.req.param("id"), c.req.param("photoId"), wornOn);
  return c.json({ ok: true } satisfies OkResponse);
});

// ── 着た記録 ──
// このコーデを着た記録の一覧（新しい日から順）。コーデが無ければ 404
lookRoutes.get("/:id/wears", async (c) => {
  const id = c.req.param("id");
  const [look, wears] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(id).first(),
    new WearQueries(c.env.DB).forLook(id),
  ]);
  if (!look) throw notFound("コーデ");
  return c.json({ wears } satisfies LookWearsResponse);
});

// このコーデを着た日を記録する（{ wornOn? }。省くと日本時間の今日）。同じ日の記録があれば、そこへ足す
lookRoutes.post("/:id/wears", async (c) => {
  const { wornOn } = parseWith(logWearSchema, await readOptionalJson(c.req.raw));
  const result = await new WearService(c.env.DB).log({ wornOn: wornOn ?? jstDate(new Date()), lookId: c.req.param("id"), actor: "owner" });
  return c.json(result satisfies LogWearResponse, result.alreadyLogged ? 200 : 201);
});

lookRoutes.delete("/:id/worn/:photoId", async (c) => {
  await new WornPhotoService(c.env.DB, c.env.IMAGES).delete(c.req.param("id"), c.req.param("photoId"));
  return c.json({ ok: true } satisfies OkResponse);
});
