import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { LooksResponse } from "../src/shared/domain";

// 季節を省いた一覧（四季すべて）と、季節をまたいだ数
const BASE = "http://localhost";
const post = (path: string, body: unknown) =>
  SELF.fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("四季すべての一覧", () => {
  it("季節を省くと全部の季節のコーデを返し、total は重ならずに数える", async () => {
    const item = (await (await post("/api/items", { category: "tops", name: "白シャツ" })).json()) as { id: string };
    expect((await post("/api/looks", { title: "春夏", seasons: ["spring", "summer"], itemIds: [item.id] })).status).toBe(201);
    expect((await post("/api/looks", { title: "冬", seasons: ["winter"], itemIds: [item.id] })).status).toBe(201);

    const all = (await (await SELF.fetch(`${BASE}/api/looks?filter=all`)).json()) as LooksResponse;
    const titles = all.looks.map((look) => look.title);
    expect(titles).toEqual(expect.arrayContaining(["春夏", "冬"]));
    // 春夏のコーデは 2 つの季節に入るが、1 つと数える
    expect(all.total).toBe(2);
    expect(all.counts).toEqual({ spring: 1, summer: 1, autumn: 0, winter: 1 });

    const winter = (await (await SELF.fetch(`${BASE}/api/looks?season=winter&filter=all`)).json()) as LooksResponse;
    expect(winter.looks.map((look) => look.title)).not.toContain("春夏");
    expect(winter.total).toBe(all.total);
  });
});
