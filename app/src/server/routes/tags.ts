import { Hono } from "hono";
import type { TagsResponse } from "../../shared/domain";
import { LookQueries } from "../queries/lookQueries";

// タグの API（/api/tags）
export const tagRoutes = new Hono<{ Bindings: Env }>();

// すでに使っているタグ（入力の候補）。全季節のコーデで数え、件数の多い順
tagRoutes.get("/", async (c) => c.json({ tags: await new LookQueries(c.env.DB).tagCounts() } satisfies TagsResponse));
