import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool } from "../src/server/mcp/handler";
import { TOOLS } from "../src/server/mcp/tools";
import type { LookDetail, LookDraftPayload } from "../src/shared/domain";

// AI の代用の候補（登録案の suggestedSubstituteId と、登録済みのコーデの suggest_substitute）。決めるのは本人
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const run = (name: string, args: Record<string, unknown>) => callTool(TOOLS, name, args, { env, origin: BASE }) as Promise<ToolResult>;
const textOf = (result: ToolResult) => result.content[0]?.text ?? "";
async function tool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await run(name, args);
  expect(result.isError, textOf(result)).toBeFalsy();
  return JSON.parse(textOf(result)) as T;
}
async function toolError(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await run(name, args);
  expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
  return textOf(result);
}

async function uploadInbox(): Promise<string> {
  const form = new FormData();
  form.set("image", new File([PNG], "shot", { type: "image/png" }));
  form.set("width", "1080");
  form.set("height", "1920");
  const res = await SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return idOf(res);
}
async function createItem(over: Record<string, unknown>): Promise<string> {
  const res = await json("POST", "/api/items", { category: "tops", name: "ニット", ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
const look = (items: LookDraftPayload["items"]): LookDraftPayload => ({ title: "候補つき", seasons: ["winter"], crop: { x: 0, y: 0, w: 1, h: 1 }, items });
const getLook = async (id: string) => (await (await json("GET", `/api/looks/${id}`)).json()) as LookDetail;
const activities = async (type: string) =>
  (await env.DB.prepare("SELECT actor, item_ids, look_ids, detail FROM activity WHERE type = ?1 ORDER BY seq").bind(type).all<Record<string, string>>()).results;

// AI が登録案を保存し、その登録案の ID を返す
async function aiDraft(items: LookDraftPayload["items"]): Promise<string> {
  const inboxId = await uploadInbox();
  const saved = await tool<{ draftIds: string[] }>("save_drafts", { inboxId, version: 0, looks: [look(items)] });
  return saved.draftIds[0] ?? "";
}
async function confirm(draftId: string, body?: unknown): Promise<string> {
  const res = await json("POST", `/api/drafts/${draftId}/confirm`, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { lookId: string }).lookId;
}
const substitutes = async (lookId: string) => (await getLook(lookId)).slots.map((slot) => slot.substitute?.id ?? null);

describe("登録案の代用の候補", () => {
  it("新しいアイテムと登録済みを指す行に候補を付けて保存でき、get_drafts で返る。確定は既定で候補を代用にする", async () => {
    const mine = await createItem({ name: "手持ちのニット", owned: true });
    const myPants = await createItem({ category: "pants", name: "手持ちのパンツ", owned: true });
    const wantedPants = await createItem({ category: "pants", name: "気になるパンツ" });
    const draftId = await aiDraft([
      { category: "tops", brand: "GU", name: "ケーブルニット", color: "白", suggestedSubstituteId: mine },
      { existingItemId: wantedPants, suggestedSubstituteId: myPants },
      { category: "shoes", name: "白スニーカー" },
    ]);
    const inboxId = (await env.DB.prepare("SELECT inbox_id FROM drafts WHERE id = ?1").bind(draftId).first<{ inbox_id: string }>())?.inbox_id;
    const drafts = await tool<{ drafts: { payload: LookDraftPayload }[] }>("get_drafts", { inboxId });
    expect(drafts.drafts[0]?.payload.items.map((item) => item.suggestedSubstituteId ?? null)).toEqual([mine, myPants, null]);

    const lookId = await confirm(draftId);
    expect(await substitutes(lookId)).toEqual([mine, myPants, null]);
  });

  it("本人が外した候補・所有にした行・確定までに手持ちでなくなった候補は付けない。指定の数が合わなければ 409", async () => {
    const a = await createItem({ name: "手持ちA", owned: true });
    const b = await createItem({ category: "pants", name: "手持ちB", owned: true });
    const c = await createItem({ category: "shoes", name: "手持ちC", owned: true });
    const items: LookDraftPayload["items"] = [
      { category: "tops", name: "お手本A", suggestedSubstituteId: a },
      { category: "pants", name: "お手本B", suggestedSubstituteId: b },
      { category: "shoes", name: "お手本C", suggestedSubstituteId: c },
    ];
    const draftId = await aiDraft(items);
    const mismatch = await json("POST", `/api/drafts/${draftId}/confirm`, { substitutes: [a] });
    expect(mismatch.status).toBe(409);
    expect(await errorOf(mismatch)).toContain("代用の指定と合わない");

    // 確定までに C の所有を外した
    expect((await json("PUT", `/api/items/${c}/owned`, { owned: false })).status).toBe(200);
    const lookId = await confirm(draftId, { owned: [false, true, false], substitutes: [null, b, c] });
    expect(await substitutes(lookId)).toEqual([null, null, null]);
    const detail = await getLook(lookId);
    expect(detail.slots[1]?.item.owned).toBe(true);
  });

  it("保存のときに、無い・所有していない・種類の違う候補と、所有しているお手本への候補を断る", async () => {
    const wanted = await createItem({ name: "気になるニット" });
    const myPants = await createItem({ category: "pants", name: "手持ちのパンツ", owned: true });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const ownedModel = await createItem({ name: "所有のお手本", owned: true });
    const inboxId = await uploadInbox();
    const save = (items: LookDraftPayload["items"]) => toolError("save_drafts", { inboxId, version: 0, looks: [look(items)] });
    expect(await save([{ category: "tops", name: "お手本", suggestedSubstituteId: "no-such-item" }])).toContain("見つからない");
    expect(await save([{ category: "tops", name: "お手本", suggestedSubstituteId: wanted }])).toContain("所有していない");
    expect(await save([{ category: "tops", name: "お手本", suggestedSubstituteId: myPants }])).toContain("同じ種類");
    expect(await save([{ existingItemId: ownedModel, suggestedSubstituteId: myTop }])).toContain("代用の候補は要らない");
    // アイテムだけの登録案には付けられない
    expect(
      await toolError("save_drafts", { inboxId, version: 0, itemDrafts: [{ items: [{ category: "tops", name: "単体", suggestedSubstituteId: myTop }] }] }),
    ).toContain("suggestedSubstituteId");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM drafts WHERE inbox_id = ?1").bind(inboxId).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("本人が直しても候補は残る（本人の保存では候補を確かめ直さない）", async () => {
    const mine = await createItem({ name: "手持ちのニット", owned: true });
    const draftId = await aiDraft([{ category: "tops", name: "お手本", suggestedSubstituteId: mine }]);
    const res = await json("PUT", `/api/drafts/${draftId}`, look([{ category: "tops", name: "直したお手本", suggestedSubstituteId: mine }]));
    expect(res.status).toBe(200);
    const lookId = await confirm(draftId);
    expect(await substitutes(lookId)).toEqual([mine]);
  });
});

describe("登録済みのコーデの代用の候補（suggest_substitute）", () => {
  async function lookWith(modelOver: Record<string, unknown> = {}) {
    const model = await createItem({ name: "お手本のニット", ...modelOver });
    const mine = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await idOf(await json("POST", "/api/looks", { title: "候補を出す", seasons: ["winter"], itemIds: [model] }));
    const slotId = (await getLook(lookId)).slots[0]?.id ?? "";
    return { model, mine, lookId, slotId };
  }

  it("候補を出し、search_looks と詳細に出る。もう一度出すと置き換え、記録を残す。外せる", async () => {
    const { model, mine, lookId, slotId } = await lookWith();
    const other = await createItem({ name: "別の手持ち", owned: true });
    const found = await tool<{ looks: { items: { slotId: string; suggestedSubstitute: unknown }[] }[] }>("search_looks", {});
    expect(found.looks[0]?.items[0]).toMatchObject({ slotId, suggestedSubstitute: null });

    await tool("suggest_substitute", { slotId, itemId: mine, note: "色が近い" });
    const after = await tool<{ looks: { items: { suggestedSubstitute: { id: string; note: string | null } | null }[] }[] }>("search_looks", {});
    expect(after.looks[0]?.items[0]?.suggestedSubstitute).toMatchObject({ id: mine, note: "色が近い" });
    expect((await getLook(lookId)).slots[0]?.suggestion).toMatchObject({ item: { id: mine }, note: "色が近い" });
    // 代用にはしていない
    expect((await getLook(lookId)).slots[0]?.substitute).toBeNull();

    await tool("suggest_substitute", { slotId, itemId: other });
    expect((await getLook(lookId)).slots[0]?.suggestion).toMatchObject({ item: { id: other }, note: null });
    const rows = await activities("substitute_suggested");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actor: "agent", look_ids: JSON.stringify([lookId]), item_ids: JSON.stringify([model, mine]) });

    expect((await json("DELETE", `/api/slots/${slotId}/substitute-suggestion`)).status).toBe(200);
    expect((await getLook(lookId)).slots[0]?.suggestion).toBeNull();
    expect((await json("DELETE", "/api/slots/no-such/substitute-suggestion")).status).toBe(404);
  });

  it("所有しているお手本・代用や「手持ちのどれか」のある枠・所有していない・種類の違う・お手本そのもの・無いものを断る", async () => {
    const owned = await lookWith({ owned: true });
    expect(await toolError("suggest_substitute", { slotId: owned.slotId, itemId: owned.mine })).toContain("所有している枠");

    const { model, mine, slotId } = await lookWith();
    const wanted = await createItem({ name: "気になるニット" });
    const pants = await createItem({ category: "pants", name: "手持ちのパンツ", owned: true });
    expect(await toolError("suggest_substitute", { slotId, itemId: wanted })).toContain("所有しているアイテムだけ");
    expect(await toolError("suggest_substitute", { slotId, itemId: pants })).toContain("同じ種類");
    expect(await toolError("suggest_substitute", { slotId, itemId: model })).toContain("そのもの");
    expect(await toolError("suggest_substitute", { slotId, itemId: "no-such-item" })).toContain("見つからない");
    expect(await toolError("suggest_substitute", { slotId: "no-such-slot", itemId: mine })).toContain("見つからない");

    expect((await json("PUT", `/api/slots/${slotId}/any-owned`)).status).toBe(200);
    expect(await toolError("suggest_substitute", { slotId, itemId: mine })).toContain("手持ちのどれか");
    expect((await json("PUT", `/api/slots/${slotId}/substitute`, { itemId: mine })).status).toBe(200);
    expect(await toolError("suggest_substitute", { slotId, itemId: mine })).toContain("もう代用が付いている");
    expect(await activities("substitute_suggested")).toHaveLength(0);
  });

  it("代用を割り当てる・「手持ちのどれか」にする・お手本を所有にする・候補の所有を外す・候補を消すと、候補は消える", async () => {
    const suggestion = async (lookId: string) => (await getLook(lookId)).slots[0]?.suggestion ?? null;

    const assigned = await lookWith();
    await tool("suggest_substitute", { slotId: assigned.slotId, itemId: assigned.mine });
    // 「使う」は代用の割り当てを呼ぶ
    expect((await json("PUT", `/api/slots/${assigned.slotId}/substitute`, { itemId: assigned.mine })).status).toBe(200);
    expect(await suggestion(assigned.lookId)).toBeNull();
    expect((await getLook(assigned.lookId)).slots[0]?.substitute?.id).toBe(assigned.mine);

    const anyOwned = await lookWith();
    await tool("suggest_substitute", { slotId: anyOwned.slotId, itemId: anyOwned.mine });
    expect((await json("PUT", `/api/slots/${anyOwned.slotId}/any-owned`)).status).toBe(200);
    expect(await suggestion(anyOwned.lookId)).toBeNull();

    const modelOwned = await lookWith();
    await tool("suggest_substitute", { slotId: modelOwned.slotId, itemId: modelOwned.mine });
    expect((await json("PUT", `/api/items/${modelOwned.model}/owned`, { owned: true })).status).toBe(200);
    expect(await suggestion(modelOwned.lookId)).toBeNull();

    const unowned = await lookWith();
    await tool("suggest_substitute", { slotId: unowned.slotId, itemId: unowned.mine });
    expect((await json("PUT", `/api/items/${unowned.mine}/owned`, { owned: false })).status).toBe(200);
    expect(await suggestion(unowned.lookId)).toBeNull();

    const deleted = await lookWith();
    await tool("suggest_substitute", { slotId: deleted.slotId, itemId: deleted.mine });
    expect((await json("DELETE", `/api/items/${deleted.mine}`)).status).toBe(200);
    expect(await suggestion(deleted.lookId)).toBeNull();
    expect(await env.DB.prepare("SELECT suggested_at FROM slots WHERE id = ?1").bind(deleted.slotId).first()).toEqual({ suggested_at: null });

    // 登録案の確定でお手本を所有にしたときも消える
    const viaDraft = await lookWith({ brand: "A", color: "灰" });
    await tool("suggest_substitute", { slotId: viaDraft.slotId, itemId: viaDraft.mine });
    const draftId = await aiDraft([{ category: "tops", brand: "A", name: "お手本のニット", color: "灰" }]);
    await confirm(draftId, { owned: [true] });
    expect(await suggestion(viaDraft.lookId)).toBeNull();
  });
});
