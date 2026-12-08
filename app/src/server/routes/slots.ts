import { Hono } from "hono";
import type { OkResponse, RemoveSlotResponse, ReplaceSlotItemResponse, SlotRemovalPreview } from "../../shared/domain";
import { readJson } from "../http";
import { SlotService } from "../services/slotService";
import { SubstituteService } from "../services/substituteService";
import { parseWith, replaceSlotItemSchema, substituteSchema } from "../validation";

// 枠の API（/api/slots）
export const slotRoutes = new Hono<{ Bindings: Env }>();

slotRoutes.put("/:id/substitute", async (c) => {
  const { itemId } = parseWith(substituteSchema, await readJson(c.req.raw));
  await new SubstituteService(c.env.DB).assign(c.req.param("id"), itemId);
  return c.json({ ok: true } satisfies OkResponse);
});

// 代用のアイテムを決めずに、手持ちのどれかで合わせる（外すときは DELETE /:id/substitute）
slotRoutes.put("/:id/any-owned", async (c) => {
  await new SubstituteService(c.env.DB).assignAnyOwned(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});

// 代用も「手持ちのどれか」も外す
slotRoutes.delete("/:id/substitute", async (c) => {
  await new SubstituteService(c.env.DB).clear(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});

// AI の代用の候補を外す（使うときは PUT /:id/substitute）
slotRoutes.delete("/:id/substitute-suggestion", async (c) => {
  await new SubstituteService(c.env.DB).dismissSuggestion(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});

// 「コーデから外す」の前の確認。外すとアイテムも消えるか、最後の 1 点か
slotRoutes.get("/:id/removal", async (c) => {
  return c.json((await new SlotService(c.env.DB, c.env.IMAGES).preview(c.req.param("id"))) satisfies SlotRemovalPreview);
});

// 枠をコーデから外す。お手本のアイテムが、所有しておらずほかで使われていなければ、アイテムも削除する
slotRoutes.delete("/:id", async (c) => {
  const { itemDeleted } = await new SlotService(c.env.DB, c.env.IMAGES).remove(c.req.param("id"));
  return c.json({ ok: true, itemDeleted } satisfies RemoveSlotResponse);
});

// 枠のお手本を、ほかの登録済みのアイテムに入れ替える。前のお手本が、所有しておらずほかで使われていなければ削除する
slotRoutes.put("/:id/item", async (c) => {
  const { itemId } = parseWith(replaceSlotItemSchema, await readJson(c.req.raw));
  const { itemDeleted } = await new SlotService(c.env.DB, c.env.IMAGES).replace(c.req.param("id"), itemId);
  return c.json({ ok: true, itemDeleted } satisfies ReplaceSlotItemResponse);
});
