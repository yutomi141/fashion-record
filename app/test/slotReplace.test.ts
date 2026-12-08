import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { LookDetail, ReplaceSlotItemResponse } from "../src/shared/domain";

// 枠のお手本の入れ替え（PUT /api/slots/:id/item）
const BASE = "http://localhost";

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;

async function createItem(over: Record<string, unknown>): Promise<string> {
  const res = await json("POST", "/api/items", { category: "pants", name: "パンツ", ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
const createLook = async (itemIds: string[]) => idOf(await json("POST", "/api/looks", { title: "入れ替えの確認", seasons: ["winter"], itemIds }));
const getLook = async (id: string) => (await (await json("GET", `/api/looks/${id}`)).json()) as LookDetail;
const replace = (slotId: string, itemId: unknown) => json("PUT", `/api/slots/${slotId}/item`, { itemId });

describe("枠のお手本を入れ替える", () => {
  it("枠の位置はそのままにお手本を替え、使われなくなった気になるのアイテムは消す", async () => {
    const outer = await createItem({ category: "outer", name: "コート", owned: true });
    const frame = await createItem({ name: "パンツ" });
    const real = await createItem({ name: "黒のワイドパンツ", owned: true });
    const lookId = await createLook([outer, frame]);
    const slotId = (await getLook(lookId)).slots[1]?.id ?? "";

    const res = await replace(slotId, real);
    expect(res.status).toBe(200);
    expect((await res.json()) as ReplaceSlotItemResponse).toEqual({ ok: true, itemDeleted: true });

    const look = await getLook(lookId);
    expect(look.slots.map((slot) => slot.item.id)).toEqual([outer, real]);
    expect(look.slots[1]?.id).toBe(slotId);
    expect((await json("GET", `/api/items/${frame}`)).status).toBe(404);
  });

  it("所有している前のお手本と、ほかのコーデで使っている前のお手本は残す", async () => {
    const owned = await createItem({ owned: true });
    const shared = await createItem({ name: "共有の気になる" });
    const next1 = await createItem({ name: "次1" });
    const next2 = await createItem({ name: "次2" });
    const look1 = await createLook([owned, shared]);
    await createLook([shared]);
    const slots = (await getLook(look1)).slots;

    expect(((await (await replace(slots[0]?.id ?? "", next1)).json()) as ReplaceSlotItemResponse).itemDeleted).toBe(false);
    expect(((await (await replace(slots[1]?.id ?? "", next2)).json()) as ReplaceSlotItemResponse).itemDeleted).toBe(false);
    expect((await json("GET", `/api/items/${owned}`)).status).toBe(200);
    expect((await json("GET", `/api/items/${shared}`)).status).toBe(200);
  });

  it("同じ種類の気になるへ替えるときは代用を残し、所有か別の種類へ替えるときは代用を外す", async () => {
    const model = await createItem({ name: "お手本" });
    const sub = await createItem({ name: "手持ち", owned: true });
    const wanted = await createItem({ name: "別の気になる" });
    const lookId = await createLook([model]);
    const slotId = (await getLook(lookId)).slots[0]?.id ?? "";
    expect((await json("PUT", `/api/slots/${slotId}/substitute`, { itemId: sub })).status).toBe(200);

    expect((await replace(slotId, wanted)).status).toBe(200);
    expect((await getLook(lookId)).slots[0]?.substitute?.id).toBe(sub);

    const shoes = await createItem({ category: "shoes", name: "靴" });
    expect((await replace(slotId, shoes)).status).toBe(200);
    expect((await getLook(lookId)).slots[0]?.substitute ?? null).toBeNull();

    // 「手持ちのどれか」も、所有のお手本に替えると外す
    expect((await json("PUT", `/api/slots/${slotId}/any-owned`)).status).toBe(200);
    const ownedShoes = await createItem({ category: "shoes", name: "持っている靴", owned: true });
    expect((await replace(slotId, ownedShoes)).status).toBe(200);
    expect((await getLook(lookId)).slots[0]?.anyOwned).toBe(false);
  });

  it("今の代用そのものへは替えず、枠を変えない（同じコーデに入っているアイテムとして断る）", async () => {
    const model = await createItem({ name: "お手本" });
    const sub = await createItem({ name: "手持ち", owned: true });
    const lookId = await createLook([model]);
    const slotId = (await getLook(lookId)).slots[0]?.id ?? "";
    expect((await json("PUT", `/api/slots/${slotId}/substitute`, { itemId: sub })).status).toBe(200);

    expect((await replace(slotId, sub)).status).toBe(409);
    const slot = (await getLook(lookId)).slots[0];
    expect(slot?.item.id).toBe(model);
    expect(slot?.substitute?.id).toBe(sub);
  });

  it("同じアイテム・同じコーデに入っているアイテム・無いアイテム・空の指定は断り、何も変えない", async () => {
    const a = await createItem({ name: "A", owned: true });
    const b = await createItem({ name: "B", owned: true });
    const lookId = await createLook([a, b]);
    const slotId = (await getLook(lookId)).slots[0]?.id ?? "";

    expect((await replace(slotId, a)).status).toBe(400);
    expect((await replace(slotId, b)).status).toBe(409);
    expect((await replace(slotId, "missing")).status).toBe(404);
    expect((await replace(slotId, "")).status).toBe(400);
    expect((await replace("missing-slot", b)).status).toBe(404);
    expect((await getLook(lookId)).slots.map((slot) => slot.item.id)).toEqual([a, b]);
  });
});
