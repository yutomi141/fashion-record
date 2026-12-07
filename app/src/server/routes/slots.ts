import { Hono } from "hono";
import type { OkResponse } from "../../shared/domain";
import { readJson } from "../http";
import { SubstituteService } from "../services/substituteService";
import { parseWith, substituteSchema } from "../validation";

// 枠の API（/api/slots）
export const slotRoutes = new Hono<{ Bindings: Env }>();

slotRoutes.put("/:id/substitute", async (c) => {
  const { itemId } = parseWith(substituteSchema, await readJson(c.req.raw));
  await new SubstituteService(c.env.DB).assign(c.req.param("id"), itemId);
  return c.json({ ok: true } satisfies OkResponse);
});

slotRoutes.delete("/:id/substitute", async (c) => {
  await new SubstituteService(c.env.DB).clear(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});
