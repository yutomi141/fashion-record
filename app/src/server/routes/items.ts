import { Hono } from "hono";
import { CATEGORIES, type DeleteItemResponse, type ItemsResponse, type MergeItemResponse, type OkResponse, OWNERSHIP_FILTERS } from "../../shared/domain";
import { notFound } from "../errors";
import { parseQuery, readForm, readJson } from "../http";
import { ItemQueries } from "../queries/itemQueries";
import { ItemService } from "../services/itemService";
import { itemUpdateSchema, mergeItemSchema, newItemInputSchema, ownedSchema, parseWith, rectSchema } from "../validation";

// アイテムの API（/api/items）
export const itemRoutes = new Hono<{ Bindings: Env }>();

// 一覧。種類と所有で絞り込む。各アイテムに、使っているコーデの件数を付ける
itemRoutes.get("/", async (c) => {
  const category = parseQuery(c.req.query("category"), CATEGORIES, "種類の指定が正しくない");
  const ownership = parseQuery(c.req.query("ownership"), OWNERSHIP_FILTERS, "所有の絞り込みの指定が正しくない") ?? "all";
  const items = await new ItemQueries(c.env.DB).list(category, ownership);
  return c.json({ items } satisfies ItemsResponse);
});

itemRoutes.get("/:id", async (c) => {
  const item = await new ItemQueries(c.env.DB).detail(c.req.param("id"));
  if (!item) throw notFound("アイテム");
  return c.json(item);
});

itemRoutes.post("/", async (c) => {
  const input = parseWith(newItemInputSchema, await readJson(c.req.raw));
  return c.json(await new ItemService(c.env.DB, c.env.IMAGES).create(input), 201);
});

itemRoutes.put("/:id", async (c) => {
  const input = parseWith(itemUpdateSchema, await readJson(c.req.raw));
  await new ItemService(c.env.DB, c.env.IMAGES).update(c.req.param("id"), input);
  return c.json({ ok: true } satisfies OkResponse);
});

itemRoutes.put("/:id/owned", async (c) => {
  const { owned } = parseWith(ownedSchema, await readJson(c.req.raw));
  return c.json(await new ItemService(c.env.DB, c.env.IMAGES).setOwned(c.req.param("id"), owned));
});

// 削除。お手本として使っているコーデからは外し、代用は解除する。1 点も残らなくなるコーデがあれば拒否する
itemRoutes.delete("/:id", async (c) => {
  const { clearedSubstitutes, promotedSubstitutes, removedFromLooks } = await new ItemService(c.env.DB, c.env.IMAGES).delete(c.req.param("id"));
  return c.json({ ok: true, clearedSubstitutes, promotedSubstitutes, removedFromLooks } satisfies DeleteItemResponse);
});

// まとめる。このアイテムを使っていたコーデの枠・代用・着た記録・書きかけの登録案を、まとめる先に付け替えてから、このアイテムを削除する
itemRoutes.post("/:id/merge", async (c) => {
  const { intoItemId } = parseWith(mergeItemSchema, await readJson(c.req.raw));
  const result = await new ItemService(c.env.DB, c.env.IMAGES).merge(c.req.param("id"), intoItemId);
  return c.json({ ok: true, ...result } satisfies MergeItemResponse);
});

// 写真（multipart の image）。PNG の透明の背景は保ったまま保存する。置き換えると切り抜き範囲は外れる
itemRoutes.put("/:id/image", async (c) => {
  const form = await readForm(c.req);
  return c.json(await new ItemService(c.env.DB, c.env.IMAGES).setImage(c.req.param("id"), form.image));
});

// 写真の切り抜き範囲（元の画像に対する割合）。商品ページのスクショから服の部分だけを使うときに使う
itemRoutes.put("/:id/crop", async (c) => {
  const crop = parseWith(rectSchema, await readJson(c.req.raw));
  await new ItemService(c.env.DB, c.env.IMAGES).setCrop(c.req.param("id"), crop);
  return c.json({ ok: true } satisfies OkResponse);
});

itemRoutes.delete("/:id/image", async (c) => {
  await new ItemService(c.env.DB, c.env.IMAGES).removeImage(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});
