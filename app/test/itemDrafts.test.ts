import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ConfirmDraftResponse, InboxEntry, ItemsDraftPayload, LookDraftPayload, NewItemInput } from "../src/shared/domain";

// 写真からアイテムだけを登録する
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

type ToolResult = { isError?: boolean; content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] };
type ItemRow = {
  id: string;
  brand: string | null;
  name: string;
  owned: number;
  image_key: string | null;
  crop_x: number | null;
  crop_y: number | null;
  crop_w: number | null;
  crop_h: number | null;
};

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...params).first<{ n: number }>())?.n ?? -1;
const itemByName = (name: string) => env.DB.prepare("SELECT * FROM items WHERE name = ?1").bind(name).first<ItemRow>();

async function uploadInbox(): Promise<string> {
  const form = new FormData();
  form.set("image", new File([PNG], "shot", { type: "image/png" }));
  form.set("width", "1080");
  form.set("height", "1920");
  const res = await SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return idOf(res);
}

const inboxImageKey = async (inboxId: string) =>
  (await env.DB.prepare("SELECT image_key FROM inbox WHERE id = ?1").bind(inboxId).first<{ image_key: string }>())?.image_key ?? "";

async function apiKey(): Promise<string> {
  const res = await json("POST", "/api/keys", { name: "テスト" });
  return ((await res.json()) as { key: string }).key;
}

async function tool(key: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: unknown }).result as ToolResult;
}
const textOf = (result: ToolResult) => {
  const first = result.content[0];
  return first && first.type === "text" ? first.text : "";
};
const dataOf = <T = Record<string, unknown>>(result: ToolResult): T => {
  expect(result.isError, textOf(result)).toBeFalsy();
  return JSON.parse(textOf(result)) as T;
};

async function inboxEntry(id: string): Promise<InboxEntry | undefined> {
  const { inbox } = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
  return inbox.find((entry) => entry.id === id);
}

const look = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
  title: "ニット × デニム",
  seasons: ["winter"],
  crop: { x: 0, y: 0.1, w: 1, h: 0.7 },
  items: [{ category: "tops", brand: "GU", name: "ケーブルニット", color: "ネイビー" }],
  ...over,
});
const itemsDraft = (items: NewItemInput[]): ItemsDraftPayload => ({ kind: "items", items });

// 本人が手でアイテムだけの登録案を作る
async function ownerItemsDraft(inboxId: string, items: NewItemInput[]): Promise<string> {
  const res = await json("POST", `/api/inbox/${inboxId}/drafts`, itemsDraft(items));
  expect(res.status, await res.clone().text()).toBe(201);
  return idOf(res);
}

async function confirm(draftId: string, owned?: boolean[]): Promise<ConfirmDraftResponse> {
  const res = await json("POST", `/api/drafts/${draftId}/confirm`, owned === undefined ? undefined : { owned });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as ConfirmDraftResponse;
}

describe("AI のツールでアイテムだけの登録案を保存する", () => {
  it("itemDrafts で保存でき、種類が分かる形で返る。確定は本人が行う", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const saved = dataOf<{ draftIds: string[]; version: number }>(
      await tool(key, "save_drafts", {
        inboxId,
        version: 0,
        itemDrafts: [{ items: [{ category: "pants", brand: "AURALEE", name: "ワイドスラックス", color: "グレー", crop: { x: 0, y: 0.5, w: 0.5, h: 0.5 } }] }],
      }),
    );
    expect(saved.draftIds).toHaveLength(1);
    const entry = await inboxEntry(inboxId);
    expect(entry?.status).toBe("drafted");
    expect(entry?.drafts[0]).toMatchObject({ status: "open", editedByOwner: false, payload: { kind: "items" } });
    // 名前・季節・タグ・コーデの切り抜き範囲は持たない
    expect(Object.keys(entry?.drafts[0]?.payload ?? {}).sort()).toEqual(["items", "kind"]);

    const image = dataOf<{ openDrafts: { kind: string; kindLabel: string }[] }>(await tool(key, "get_inbox_image", { inboxId }));
    expect(image.openDrafts[0]).toMatchObject({ kind: "items", kindLabel: "アイテムだけ" });
    // 確定はしていない
    expect(await count("items WHERE name = 'ワイドスラックス'")).toBe(0);
  });

  it("種類を省いた looks の保存は、今までどおりコーデの登録案になる。looks と itemDrafts を一緒に渡せる", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    dataOf(await tool(key, "save_drafts", { inboxId, version: 0, looks: [look()] }));
    expect((await inboxEntry(inboxId))?.drafts[0]?.payload).toMatchObject({ kind: "look", title: "ニット × デニム" });

    const other = await uploadInbox();
    dataOf(
      await tool(key, "save_drafts", {
        inboxId: other,
        version: 0,
        looks: [look({ title: "まとめて" })],
        itemDrafts: [{ items: [{ category: "bag", name: "黒のトート" }] }],
      }),
    );
    expect((await inboxEntry(other))?.drafts.map((d) => d.payload.kind)).toEqual(["look", "items"]);
  });

  it("所有（owned）・登録済みのアイテム・コーデの項目を渡すと拒否し、何も保存しない", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const owned = await tool(key, "save_drafts", { inboxId, version: 0, itemDrafts: [{ items: [{ category: "tops", name: "白シャツ", owned: true }] }] });
    expect(owned.isError).toBe(true);
    expect(textOf(owned)).toContain("所有かどうかは登録案に入れられない");

    const existing = await tool(key, "save_drafts", { inboxId, version: 0, itemDrafts: [{ items: [{ existingItemId: "x" }] }] });
    expect(existing.isError).toBe(true);
    expect(textOf(existing)).toContain("existingItemId");

    const titled = await tool(key, "save_drafts", { inboxId, version: 0, itemDrafts: [{ title: "名前", items: [{ category: "tops", name: "白シャツ" }] }] });
    expect(titled.isError).toBe(true);
    expect(textOf(titled)).toContain("items だけを持つ");

    const empty = await tool(key, "save_drafts", { inboxId, version: 0 });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain("1 つ以上");

    expect(await count("drafts WHERE inbox_id = ?1", inboxId)).toBe(0);
  });

  it("本人が修正したアイテムだけの登録案は、AI が上書きできない", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const saved = dataOf<{ draftIds: string[]; version: number }>(
      await tool(key, "save_drafts", { inboxId, version: 0, itemDrafts: [{ items: [{ category: "shoes", name: "白スニーカー" }] }] }),
    );
    const draftId = saved.draftIds[0] ?? "";
    expect((await json("PUT", `/api/drafts/${draftId}`, itemsDraft([{ category: "shoes", name: "直した名前" }]))).status).toBe(200);
    const version = (await inboxEntry(inboxId))?.version ?? 0;

    const res = await tool(key, "save_drafts", { inboxId, version, itemDrafts: [{ items: [{ category: "shoes", name: "上書き" }] }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("本人が修正した");
    const entry = await inboxEntry(inboxId);
    expect(entry?.drafts).toHaveLength(1);
    expect(entry?.drafts[0]).toMatchObject({ editedByOwner: true, payload: { kind: "items", items: [{ name: "直した名前" }] } });
  });

  it("同じ未整理への保存は、前のアイテムだけの登録案を置き換える", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const first = dataOf<{ version: number }>(await tool(key, "save_drafts", { inboxId, version: 0, itemDrafts: [{ items: [{ category: "acc", name: "一つ目" }] }] }));
    dataOf(await tool(key, "save_drafts", { inboxId, version: first.version, itemDrafts: [{ items: [{ category: "acc", name: "二つ目" }] }] }));
    const entry = await inboxEntry(inboxId);
    expect(entry?.drafts).toHaveLength(1);
    expect(entry?.drafts[0]?.payload).toMatchObject({ kind: "items", items: [{ name: "二つ目" }] });
  });
});

describe("本人が作るアイテムだけの登録案", () => {
  it("所有・コーデの項目・登録済みのアイテムを入れた登録案は 400 で拒否する", async () => {
    const inboxId = await uploadInbox();
    const owned = await json("POST", `/api/inbox/${inboxId}/drafts`, { kind: "items", items: [{ category: "tops", name: "白シャツ", owned: true }] });
    expect(owned.status).toBe(400);
    expect(await errorOf(owned)).toContain("所有かどうかは登録案に入れられない");
    const titled = await json("POST", `/api/inbox/${inboxId}/drafts`, { kind: "items", title: "名前", items: [{ category: "tops", name: "白シャツ" }] });
    expect(titled.status).toBe(400);
    const none = await json("POST", `/api/inbox/${inboxId}/drafts`, { kind: "items", items: [] });
    expect(none.status).toBe(400);
    expect(await errorOf(none)).toContain("アイテムを 1 つ以上入れる");
  });

  it("種類を持たない保存済みの登録案は、コーデとして読み、コーデとして確定する", async () => {
    const inboxId = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look()));
    const { kind: _kind, ...legacy } = JSON.parse(
      (await env.DB.prepare("SELECT payload FROM drafts WHERE id = ?1").bind(draftId).first<{ payload: string }>())?.payload ?? "{}",
    ) as LookDraftPayload;
    await env.DB.prepare("UPDATE drafts SET payload = ?2 WHERE id = ?1").bind(draftId, JSON.stringify(legacy)).run();
    expect((await inboxEntry(inboxId))?.drafts[0]?.payload.kind).toBe("look");
    const result = await confirm(draftId);
    expect(result.kind).toBe("look");
  });
});

describe("アイテムだけの登録案の確定", () => {
  it("アイテムだけを作成し、コーデは作成しない。所有は選んだとおりで、省いたものは気になる", async () => {
    const inboxId = await uploadInbox();
    const looksBefore = await count("looks");
    const draftId = await ownerItemsDraft(inboxId, [
      { category: "tops", name: "確定A" },
      { category: "pants", name: "確定B" },
    ]);
    const result = await confirm(draftId, [true, false]);
    expect(result).toEqual({ kind: "items", created: 2, reused: 0, alreadyConfirmed: false });
    expect(await count("looks")).toBe(looksBefore);
    expect((await itemByName("確定A"))?.owned).toBe(1);
    expect((await itemByName("確定B"))?.owned).toBe(0);

    // 所有の指定を省くと、すべて気になる
    const other = await ownerItemsDraft(await uploadInbox(), [{ category: "bag", name: "確定C" }]);
    await confirm(other);
    expect((await itemByName("確定C"))?.owned).toBe(0);
  });

  it("所有の指定の数が登録案のアイテムの数と合わなければ、何も作成せずに 409 を返す", async () => {
    const draftId = await ownerItemsDraft(await uploadInbox(), [{ category: "tops", name: "数違い" }]);
    const res = await json("POST", `/api/drafts/${draftId}/confirm`, { owned: [true, true] });
    expect(res.status).toBe(409);
    expect(await count("items WHERE name = '数違い'")).toBe(0);
  });

  it("絵は、商品画像 → 切り抜き範囲 → 写真の全体の順に決まる", async () => {
    const inboxId = await uploadInbox();
    const shot = await inboxImageKey(inboxId);
    const productKey = `items/${crypto.randomUUID()}`;
    await env.IMAGES.put(productKey, PNG, { httpMetadata: { contentType: "image/png" } });
    await env.DB.prepare("INSERT INTO product_images (url, image_key, image_url, content_type, bytes) VALUES (?1, ?2, ?3, 'image/png', ?4)")
      .bind(`https://shop.example.com/${productKey}`, productKey, "https://cdn.example.com/p.png", PNG.byteLength)
      .run();
    const draftId = await ownerItemsDraft(inboxId, [
      { category: "tops", name: "絵・全体" },
      { category: "pants", name: "絵・範囲", crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
      { category: "shoes", name: "絵・商品画像", imageKey: productKey, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } },
    ]);
    await confirm(draftId);
    expect(await itemByName("絵・全体")).toMatchObject({ image_key: shot, crop_x: null, crop_w: null });
    expect(await itemByName("絵・範囲")).toMatchObject({ image_key: shot, crop_x: 0.1, crop_y: 0.2, crop_w: 0.3, crop_h: 0.4 });
    expect(await itemByName("絵・商品画像")).toMatchObject({ image_key: productKey, crop_x: null });
  });

  it("登録済みと同じ商品は作成せず、画像の無い既存のアイテムに画像を付け、所有を選べば所有にする", async () => {
    const created = await json("POST", "/api/items", { category: "outer", brand: "Ｓｔｕｄｉｏｕｓ", name: "同じコート", color: "黒", owned: false });
    const existingId = await idOf(created);
    const inboxId = await uploadInbox();
    const draftId = await ownerItemsDraft(inboxId, [
      { category: "outer", brand: "studious", name: "同じコート", color: "黒", size: "L", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } },
      { category: "acc", name: "新しい指輪" },
    ]);
    const result = await confirm(draftId, [true, false]);
    expect(result).toEqual({ kind: "items", created: 1, reused: 1, alreadyConfirmed: false });
    expect(await count("items WHERE name = '同じコート'")).toBe(1);
    const existing = await env.DB.prepare("SELECT * FROM items WHERE id = ?1").bind(existingId).first<ItemRow>();
    expect(existing).toMatchObject({ owned: 1, image_key: await inboxImageKey(inboxId), crop_w: 0.5 });
  });

  it("画像のある既存のアイテムの画像は変えず、所有の既存のアイテムは気になるを選んでも所有のまま", async () => {
    const existingId = await idOf(await json("POST", "/api/items", { category: "shoes", brand: "NB", name: "所有の靴", color: "白", owned: true }));
    const imageKey = `items/${crypto.randomUUID()}`;
    await env.DB.prepare("UPDATE items SET image_key = ?2 WHERE id = ?1").bind(existingId, imageKey).run();
    const draftId = await ownerItemsDraft(await uploadInbox(), [{ category: "shoes", brand: "NB", name: "所有の靴", color: "白" }]);
    const result = await confirm(draftId, [false]);
    expect(result).toMatchObject({ created: 0, reused: 1 });
    expect(await env.DB.prepare("SELECT owned, image_key FROM items WHERE id = ?1").bind(existingId).first()).toEqual({ owned: 1, image_key: imageKey });
  });

  it("所有にした既存のアイテムをお手本にしている枠の代用を解除する", async () => {
    const model = await idOf(await json("POST", "/api/items", { category: "tops", brand: "A", name: "お手本ニット", color: "灰", owned: false }));
    const sub = await idOf(await json("POST", "/api/items", { category: "tops", name: "手持ちのニット", owned: true }));
    const lookId = await idOf(await json("POST", "/api/looks", { title: "代用あり", seasons: ["winter"], itemIds: [model] }));
    const slot = await env.DB.prepare("SELECT id FROM slots WHERE look_id = ?1").bind(lookId).first<{ id: string }>();
    expect((await json("PUT", `/api/slots/${slot?.id}/substitute`, { itemId: sub })).status).toBe(200);

    const draftId = await ownerItemsDraft(await uploadInbox(), [{ category: "tops", brand: "A", name: "お手本ニット", color: "灰" }]);
    await confirm(draftId, [true]);
    expect(await env.DB.prepare("SELECT substitute_item_id FROM slots WHERE id = ?1").bind(slot?.id).first()).toEqual({ substitute_item_id: null });
  });

  it("2 回確定しても、ほぼ同時に 2 回押されても、アイテムは 1 回分だけ作成する", async () => {
    const draftId = await ownerItemsDraft(await uploadInbox(), [{ category: "tops", name: "二度押し" }]);
    await confirm(draftId);
    const again = await confirm(draftId, [true]);
    expect(again).toEqual({ kind: "items", created: 0, reused: 0, alreadyConfirmed: true });
    expect(await count("items WHERE name = '二度押し'")).toBe(1);
    // 2 回目の所有の指定は反映しない
    expect((await itemByName("二度押し"))?.owned).toBe(0);

    const both = await ownerItemsDraft(await uploadInbox(), [
      { category: "tops", name: "同時A" },
      { category: "pants", name: "同時B" },
    ]);
    const results = await Promise.all([json("POST", `/api/drafts/${both}/confirm`), json("POST", `/api/drafts/${both}/confirm`)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await count("items WHERE name IN ('同時A', '同時B')")).toBe(2);
  });

  it("確定後の未整理の状態は、残りの登録案で決まり、元の画像は残る。アイテムの削除でも画像は消えない", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const shot = await inboxImageKey(inboxId);
    const saved = dataOf<{ draftIds: string[] }>(
      await tool(key, "save_drafts", {
        inboxId,
        version: 0,
        itemDrafts: [{ items: [{ category: "tops", name: "状態A" }] }, { items: [{ category: "pants", name: "状態B" }] }],
      }),
    );
    await confirm(saved.draftIds[0] ?? "");
    expect((await inboxEntry(inboxId))?.status).toBe("drafted");
    expect((await inboxEntry(inboxId))?.drafts[0]).toMatchObject({ status: "confirmed", lookId: null, payload: { kind: "items" } });
    // 確定済みの登録案がある未整理には、AI は保存できない
    const blocked = await tool(key, "save_drafts", { inboxId, version: (await inboxEntry(inboxId))?.version ?? 0, itemDrafts: [{ items: [{ category: "acc", name: "x" }] }] });
    expect(blocked.isError).toBe(true);
    await confirm(saved.draftIds[1] ?? "");
    expect((await inboxEntry(inboxId))?.status).toBe("registered");
    expect(await env.IMAGES.head(shot)).not.toBeNull();

    // アイテムが指しているので、未整理は破棄できない
    expect((await json("POST", `/api/inbox/${inboxId}/discard`)).status).toBe(409);
    expect(await env.IMAGES.head(shot)).not.toBeNull();
    // アイテムを削除しても、未整理のスクショは消えない
    const item = await itemByName("状態A");
    expect((await json("DELETE", `/api/items/${item?.id}`)).status).toBe(200);
    expect(await env.IMAGES.head(shot)).not.toBeNull();
  });

  it("破棄したアイテムだけの登録案は確定できない", async () => {
    const draftId = await ownerItemsDraft(await uploadInbox(), [{ category: "tops", name: "破棄済み" }]);
    expect((await json("POST", `/api/drafts/${draftId}/discard`)).status).toBe(200);
    expect((await json("POST", `/api/drafts/${draftId}/confirm`)).status).toBe(409);
    expect(await count("items WHERE name = '破棄済み'")).toBe(0);
  });
});

describe("コーデの登録案の所有の選択", () => {
  // 本人が手でコーデの登録案を作る
  async function ownerLookDraft(inboxId: string, over: Partial<LookDraftPayload> = {}): Promise<string> {
    const res = await json("POST", `/api/inbox/${inboxId}/drafts`, look(over));
    expect(res.status, await res.clone().text()).toBe(201);
    return idOf(res);
  }

  it("新しいアイテムは選んだとおり所有・気になるで作り、省いたものは気になる", async () => {
    const draftId = await ownerLookDraft(await uploadInbox(), {
      items: [
        { category: "tops", name: "コーデ所有A" },
        { category: "pants", name: "コーデ気になるB" },
      ],
    });
    expect((await confirm(draftId, [true, false])).kind).toBe("look");
    expect((await itemByName("コーデ所有A"))?.owned).toBe(1);
    expect((await itemByName("コーデ気になるB"))?.owned).toBe(0);

    const other = await ownerLookDraft(await uploadInbox(), { items: [{ category: "bag", name: "コーデ省略C" }] });
    await confirm(other);
    expect((await itemByName("コーデ省略C"))?.owned).toBe(0);
  });

  it("同じ商品として使う既存のアイテムと、登録済みを指す行は、所有を選べば所有にし、気になるでも所有を外さない", async () => {
    const matched = await idOf(await json("POST", "/api/items", { category: "outer", brand: "A", name: "一致コート", color: "黒", owned: false }));
    const pointed = await idOf(await json("POST", "/api/items", { category: "shoes", name: "指す靴", owned: false }));
    const kept = await idOf(await json("POST", "/api/items", { category: "bag", name: "所有のバッグ", owned: true }));
    const draftId = await ownerLookDraft(await uploadInbox(), {
      items: [
        { category: "outer", brand: "Ａ", name: "一致コート", color: "黒" },
        { existingItemId: pointed },
        { existingItemId: kept },
      ],
    });
    await confirm(draftId, [true, true, false]);
    const owned = async (id: string) => (await env.DB.prepare("SELECT owned FROM items WHERE id = ?1").bind(id).first<{ owned: number }>())?.owned;
    expect(await count("items WHERE name = '一致コート'")).toBe(1);
    expect(await owned(matched)).toBe(1);
    expect(await owned(pointed)).toBe(1);
    expect(await owned(kept)).toBe(1);
  });

  it("所有の指定の数が合わなければ、何も作成せずに 409 を返す", async () => {
    const inboxId = await uploadInbox();
    const draftId = await ownerLookDraft(inboxId, { title: "数違いコーデ", items: [{ category: "tops", name: "コーデ数違い" }] });
    const res = await json("POST", `/api/drafts/${draftId}/confirm`, { owned: [true, false] });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain("所有の指定と合わない");
    expect(await count("items WHERE name = 'コーデ数違い'")).toBe(0);
    expect(await count("looks WHERE title = '数違いコーデ'")).toBe(0);
  });

  it("所有にした既存のアイテムをお手本にしている、ほかのコーデの枠の代用と「手持ちのどれか」を解除する", async () => {
    const model = await idOf(await json("POST", "/api/items", { category: "tops", brand: "B", name: "お手本カーデ", color: "白", owned: false }));
    const sub = await idOf(await json("POST", "/api/items", { category: "tops", name: "手持ちのカーデ", owned: true }));
    const first = await idOf(await json("POST", "/api/looks", { title: "代用の枠", seasons: ["winter"], itemIds: [model] }));
    const second = await idOf(await json("POST", "/api/looks", { title: "手持ちの枠", seasons: ["winter"], itemIds: [model] }));
    const slotOf = async (lookId: string) => (await env.DB.prepare("SELECT id FROM slots WHERE look_id = ?1").bind(lookId).first<{ id: string }>())?.id;
    expect((await json("PUT", `/api/slots/${await slotOf(first)}/substitute`, { itemId: sub })).status).toBe(200);
    await env.DB.prepare("UPDATE slots SET any_owned = 1 WHERE look_id = ?1").bind(second).run();

    const draftId = await ownerLookDraft(await uploadInbox(), { items: [{ category: "tops", brand: "B", name: "お手本カーデ", color: "白" }] });
    await confirm(draftId, [true]);
    const slots = await env.DB.prepare("SELECT substitute_item_id, any_owned FROM slots WHERE look_id IN (?1, ?2)").bind(first, second).all();
    expect(slots.results).toEqual([
      { substitute_item_id: null, any_owned: 0 },
      { substitute_item_id: null, any_owned: 0 },
    ]);
  });
});
