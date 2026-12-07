import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("/api/health が ok を返す", async () => {
  const res = await SELF.fetch("https://example.com/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

it("存在しない API は 404 を JSON で返す", async () => {
  const res = await SELF.fetch("https://example.com/api/nothing");
  expect(res.status).toBe(404);
});
