import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool } from "../src/server/mcp/handler";
import { TOOLS } from "../src/server/mcp/tools";
import type { LookDetail, MergeItemResponse } from "../src/shared/domain";

// 同じ服を 2 件登録してしまったときの「まとめる」（POST /api/items/:id/merge）
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

async function createItem(over: Record<string, unknown>): Promise<string> {
  const res = await json("POST", "/api/items", { category: "inner", name: "黒のTシャツ", ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
const createLook = async (itemIds: string[]) => idOf(await json("POST", "/api/looks", { title: "まとめる確認", seasons: ["winter"], itemIds }));
const getLook = async (id: string) => (await (await json("GET", `/api/looks/${id}`)).json()) as LookDetail;
async function merge(sourceId: string, intoItemId: string): Promise<MergeItemResponse> {
  const res = await json("POST", `/api/items/${sourceId}/merge`, { intoItemId });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as MergeItemResponse;
}

describe("アイテムをまとめる", () => {
  it("お手本の枠と着た記録を付け替えて元のアイテムを消し、記録を残す", async () => {
    const outer = await createItem({ category: "outer", name: "コート" });
    const scrap = await createItem({ name: "黒のTシャツ（切れ端）", owned: true });
    const keep = await createItem({ owned: true });
    const lookId = await createLook([outer, scrap]);
    expect((await json("POST", `/api/looks/${lookId}/wears`, { wornOn: "2026-12-01" })).status).toBe(201);

    const result = await merge(scrap, keep);
    expect(result).toMatchObject({ ok: true, itemId: keep, movedSlots: 1, removedDuplicateSlots: 0 });

    const look = await getLook(lookId);
    expect(look.slots.map((slot) => slot.item.id)).toEqual([outer, keep]);
    expect((await json("GET", `/api/items/${scrap}`)).status).toBe(404);
    const wearItems = await env.DB.prepare("SELECT item_id FROM wear_items WHERE item_id IN (?1, ?2)").bind(scrap, keep).all<{ item_id: string }>();
    expect(wearItems.results.map((row) => row.item_id)).toEqual([keep]);
    const logged = await env.DB.prepare("SELECT actor, detail FROM activity WHERE type = 'item_merged'").all<{ actor: string; detail: string }>();
    expect(logged.results.at(-1)?.actor).toBe("owner");
    expect(JSON.parse(logged.results.at(-1)?.detail ?? "{}")).toEqual({ from: scrap, into: keep });
  });

  it("同じコーデにまとめる先の枠もあれば、元の枠は外す", async () => {
    const scrap = await createItem({});
    const keep = await createItem({ owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([scrap, keep, pants]);

    const result = await merge(scrap, keep);
    expect(result.removedDuplicateSlots).toBe(1);
    expect((await getLook(lookId)).slots.map((slot) => slot.item.id)).toEqual([keep, pants]);
  });

  it("代用も付け替える。所有のお手本になった枠の代用と、所有していない代用は外す", async () => {
    // 所有しているアイテムを代用にしていた枠
    const model = await createItem({ name: "お手本の黒T" });
    const ownedScrap = await createItem({ name: "手持ちの黒T（重複）", owned: true });
    const keep = await createItem({ owned: true });
    const lookId = await createLook([model]);
    const slotId = (await getLook(lookId)).slots[0]?.id ?? "";
    expect((await json("PUT", `/api/slots/${slotId}/substitute`, { itemId: ownedScrap })).status).toBe(200);
    await merge(ownedScrap, keep);
    expect((await getLook(lookId)).slots[0]?.substitute?.id).toBe(keep);

    // 所有していないお手本に代用があり、所有しているアイテムにまとめると、お手本が所有になるので代用は外す
    await merge(model, keep);
    const slot = (await getLook(lookId)).slots[0];
    expect(slot?.item.id).toBe(keep);
    expect(slot?.substitute ?? null).toBeNull();

    // 所有していないアイテムにまとめると、代用ではいられない
    const model2 = await createItem({ name: "お手本2" });
    const ownedSub = await createItem({ name: "手持ち2", owned: true });
    const wanted = await createItem({ name: "気になる黒T" });
    const look2 = await createLook([model2]);
    const slot2 = (await getLook(look2)).slots[0]?.id ?? "";
    expect((await json("PUT", `/api/slots/${slot2}/substitute`, { itemId: ownedSub })).status).toBe(200);
    await merge(ownedSub, wanted);
    expect((await getLook(look2)).slots[0]?.substitute ?? null).toBeNull();
  });

  it("書きかけの登録案の existingItemId も付け替え、更新番号を進める", async () => {
    const scrap = await createItem({});
    const keep = await createItem({ owned: true });
    const form = new FormData();
    form.set("image", new File([PNG], "shot", { type: "image/png" }));
    form.set("width", "1080");
    form.set("height", "1920");
    const inboxId = await idOf(await SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form }));
    const look = { title: "登録案", seasons: ["winter"], crop: { x: 0, y: 0, w: 1, h: 1 }, items: [{ existingItemId: scrap }] };
    const saved = await callTool(TOOLS, "save_drafts", { inboxId, version: 0, looks: [look] }, { env, origin: BASE });
    expect(saved.isError).toBeFalsy();

    await merge(scrap, keep);
    const draft = await env.DB.prepare("SELECT payload FROM drafts WHERE inbox_id = ?1").bind(inboxId).first<{ payload: string }>();
    expect(draft?.payload).toContain(keep);
    expect(draft?.payload).not.toContain(scrap);
    const inbox = await env.DB.prepare("SELECT version FROM inbox WHERE id = ?1").bind(inboxId).first<{ version: number }>();
    expect(inbox?.version).toBe(2);
  });

  it("同じアイテム・種類の違うアイテム・無いアイテムは断り、何も変えない", async () => {
    const scrap = await createItem({});
    const shoes = await createItem({ category: "shoes", name: "スニーカー" });

    const same = await json("POST", `/api/items/${scrap}/merge`, { intoItemId: scrap });
    expect(same.status).toBe(400);
    const other = await json("POST", `/api/items/${scrap}/merge`, { intoItemId: shoes });
    expect(other.status).toBe(400);
    expect(await errorOf(other)).toContain("種類の違う");
    expect((await json("POST", `/api/items/${scrap}/merge`, { intoItemId: "missing" })).status).toBe(404);
    expect((await json("POST", `/api/items/${scrap}/merge`, {})).status).toBe(400);
    expect((await json("GET", `/api/items/${scrap}`)).status).toBe(200);
  });
});
