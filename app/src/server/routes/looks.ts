import { Hono } from "hono";
import { LOOK_FILTERS, type LooksResponse, type OkResponse, SEASONS } from "../../shared/domain";
import { notFound } from "../errors";
import { parseQuery, readJson } from "../http";
import { LookQueries } from "../queries/lookQueries";
import { LookService } from "../services/lookService";
import { lookUpdateSchema, newLookSchema, parseWith } from "../validation";

// コーデの API（/api/looks）
export const lookRoutes = new Hono<{ Bindings: Env }>();

// 一覧。季節と揃い具合で絞り込む。季節ごとの件数は、絞り込みに関係なく全件で数える
lookRoutes.get("/", async (c) => {
  const season = parseQuery(c.req.query("season"), SEASONS, "季節の指定が正しくない");
  const filter = parseQuery(c.req.query("filter"), LOOK_FILTERS, "絞り込みの指定が正しくない") ?? "all";
  const queries = new LookQueries(c.env.DB);
  const [looks, counts] = await Promise.all([queries.list(season, filter), queries.seasonCounts()]);
  return c.json({ looks, counts } satisfies LooksResponse);
});

lookRoutes.get("/:id", async (c) => {
  const look = await new LookQueries(c.env.DB).find(c.req.param("id"));
  if (!look) throw notFound("コーデ");
  return c.json(look);
});

lookRoutes.post("/", async (c) => {
  const input = parseWith(newLookSchema, await readJson(c.req.raw));
  return c.json(await new LookService(c.env.DB).create(input), 201);
});

lookRoutes.put("/:id", async (c) => {
  const input = parseWith(lookUpdateSchema, await readJson(c.req.raw));
  await new LookService(c.env.DB).update(c.req.param("id"), input);
  return c.json({ ok: true } satisfies OkResponse);
});

lookRoutes.delete("/:id", async (c) => {
  await new LookService(c.env.DB).delete(c.req.param("id"));
  return c.json({ ok: true } satisfies OkResponse);
});
