import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runDailyJobs } from "../src/server/index";
import { callTool } from "../src/server/mcp/handler";
import { TOOLS } from "../src/server/mcp/tools";
import { ActivityQueries } from "../src/server/queries/activityQueries";
import { ACTIVITY_KEEP_DAYS } from "../src/server/services/activityLog";
import { BACKUP_TABLES, type BackupData, RESTORE_CONFIRM_WORD } from "../src/shared/backup";
import { jstDate } from "../src/shared/dates";
import type {
  InboxEntry,
  ItemDetail,
  ItemsResponse,
  LogWearResponse,
  LookDetail,
  LookDraftPayload,
  LookSearchResponse,
  LookWearsResponse,
  LooksResponse,
} from "../src/shared/domain";

// 操作の記録・登録案の取得・タグ・画像の置き換え・破棄の提案・メモ・着た記録・本人のまとめ・季節をまたぐ検索を確かめる
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x01]);
const DAY_MS = 24 * 60 * 60 * 1000;

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const getJson = async <T>(path: string): Promise<T> => (await (await json("GET", path)).json()) as T;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...params).first<{ n: number }>())?.n ?? -1;

// 今日から days 日前の日付（日本時間）
const daysAgo = (days: number) => jstDate(new Date(Date.now() - days * DAY_MS));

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

function sendFile(method: "PUT" | "POST", path: string, extra: Record<string, string> = {}): Promise<Response> {
  const form = new FormData();
  form.set("image", new File([PNG], "a.png", { type: "image/png" }));
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return SELF.fetch(`${BASE}${path}`, { method, body: form });
}
async function uploadInbox(): Promise<string> {
  const res = await sendFile("POST", "/api/inbox", { width: "100", height: "200" });
  expect(res.status).toBe(201);
  return idOf(res);
}
async function createItem(over: Record<string, unknown> = {}): Promise<string> {
  const res = await json("POST", "/api/items", { category: "tops", name: "ニット", ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
async function createLook(itemIds: string[], over: Record<string, unknown> = {}): Promise<string> {
  const res = await json("POST", "/api/looks", { title: "コーデ", seasons: ["winter"], itemIds, ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
const draft = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
  title: "お手本",
  seasons: ["winter"],
  sourceUrl: "https://www.instagram.com/p/abc/",
  crop: { x: 0, y: 0, w: 1, h: 1 },
  items: [{ category: "tops", brand: "GU", name: "ニット", color: "黒", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }],
  ...over,
});
async function importedImage(url = "https://shop.example.com/p.webp"): Promise<string> {
  const key = `items/${crypto.randomUUID()}`;
  await env.IMAGES.put(key, WEBP, { httpMetadata: { contentType: "image/webp" } });
  await env.DB.prepare("INSERT INTO product_images (url, image_key, image_url, content_type, bytes) VALUES (?1, ?2, ?1, 'image/webp', ?3)")
    .bind(url, key, WEBP.byteLength)
    .run();
  return key;
}
const activities = async () =>
  (await env.DB.prepare("SELECT type, actor, inbox_id, draft_id, item_ids, look_ids, detail FROM activity ORDER BY seq").all<Record<string, string | null>>())
    .results;

beforeEach(async () => {
  const { objects } = await env.IMAGES.list();
  if (objects.length) await env.IMAGES.delete(objects.map((o) => o.key));
});

describe("操作の記録（list_activity）", () => {
  it("本人と AI の操作を、変更と同じ batch で記録する。確定は作ったアイテムとコーデの ID を持つ", async () => {
    const inboxId = await uploadInbox();
    const saved = await tool<{ draftIds: string[] }>("save_drafts", { inboxId, version: 0, looks: [draft()] });
    const confirmed = (await (await json("POST", `/api/drafts/${saved.draftIds[0]}/confirm`)).json()) as { lookId: string };
    const itemId = await createItem();
    const lookId = await createLook([itemId]);

    const { events } = await tool<{ events: { type: string; actor: string; inboxId: string | null; draftId: string | null; itemIds: string[]; lookIds: string[] }[] }>(
      "list_activity",
      {},
    );
    expect(events.map((e) => [e.type, e.actor])).toEqual([
      ["inbox_added", "owner"],
      ["draft_saved", "agent"],
      ["draft_confirmed", "owner"],
      ["item_created", "owner"],
      ["look_created", "owner"],
    ]);
    const confirm = events[2];
    expect(confirm).toMatchObject({ inboxId, draftId: saved.draftIds[0], lookIds: [confirmed.lookId] });
    const createdItem = (await getJson<LookDetail>(`/api/looks/${confirmed.lookId}`)).slots[0]?.item.id;
    expect(confirm?.itemIds).toEqual([createdItem]);
    expect(events[4]).toMatchObject({ lookIds: [lookId], itemIds: [itemId] });
  });

  it("失敗した変更は記録しない（古い更新番号の保存・確定済みの登録案の破棄）", async () => {
    const inboxId = await uploadInbox();
    await tool("save_drafts", { inboxId, version: 0, looks: [draft()] });
    await toolError("save_drafts", { inboxId, version: 0, looks: [draft({ title: "別の案" })] });
    expect((await activities()).filter((a) => a.type === "draft_saved")).toHaveLength(1);
  });

  it("アイテムだけの登録案の確定は、作成したアイテムと既存のものを使ったアイテムの ID を持つ", async () => {
    const existing = await createItem({ brand: "GU", name: "ニット", color: "黒" });
    const inboxId = await uploadInbox();
    const draftId = await idOf(
      await json("POST", `/api/inbox/${inboxId}/drafts`, {
        kind: "items",
        items: [{ category: "tops", brand: "GU", name: "ニット", color: "黒" }, { category: "pants", name: "デニム" }],
      }),
    );
    expect((await json("POST", `/api/drafts/${draftId}/confirm`)).status).toBe(200);
    const row = (await activities()).find((a) => a.type === "draft_confirmed");
    const ids = JSON.parse(String(row?.item_ids)) as string[];
    expect(ids).toHaveLength(2);
    expect(ids).toContain(existing);
    // 2 回目の確定は何も作らず、記録も増えない
    expect((await json("POST", `/api/drafts/${draftId}/confirm`)).status).toBe(200);
    expect((await activities()).filter((a) => a.type === "draft_confirmed")).toHaveLength(1);
  });

  it("since より後だけを古い順に返し、nextSince で続きを読める。同じ since なら同じ結果", async () => {
    const insert = env.DB.prepare("INSERT INTO activity (at, type, actor) VALUES (?1, 'inbox_added', 'owner')");
    await env.DB.batch([
      insert.bind("2020-12-01T00:00:00.000Z"),
      insert.bind("2020-12-02T00:00:00.000Z"),
      insert.bind("2020-12-03T00:00:00.000Z"),
    ]);
    const first = await tool<{ events: { at: string }[]; nextSince: string; truncated: boolean }>("list_activity", { since: "2020-12-01T00:00:00.000Z" });
    expect(first.events.map((e) => e.at)).toEqual(["2020-12-02T00:00:00.000Z", "2020-12-03T00:00:00.000Z"]);
    expect(first.nextSince).toBe("2020-12-03T00:00:00.000Z");
    expect(first.truncated).toBe(false);
    expect(await tool("list_activity", { since: "2020-12-01T00:00:00.000Z" })).toEqual(first);
    // 時差つき・日付だけの指定も読める
    expect((await tool<{ events: unknown[] }>("list_activity", { since: "2020-12-02T09:00:00+09:00" })).events).toHaveLength(1);
    expect((await tool<{ events: unknown[] }>("list_activity", { since: "2020-12-02" })).events).toHaveLength(1);
    const none = await tool<{ events: unknown[]; nextSince: string }>("list_activity", { since: first.nextSince });
    expect(none).toMatchObject({ events: [], nextSince: "2020-12-03T00:00:00.000Z" });
    // 既定は直近 24 時間なので、古い記録は出ない
    expect((await tool<{ events: unknown[] }>("list_activity", {})).events).toEqual([]);

    for (const since of ["きのう", "2026-13-01", "12/01/2026"]) expect(await toolError("list_activity", { since })).toContain("読めない");
  });

  it("上限で切るときも、同じ時刻の記録の途中では切らない", async () => {
    const insert = env.DB.prepare("INSERT INTO activity (at, type, actor) VALUES (?1, 'wear_logged', 'agent')");
    await env.DB.batch([
      insert.bind("2026-12-01T00:00:00.001Z"),
      insert.bind("2026-12-01T00:00:00.002Z"),
      insert.bind("2026-12-01T00:00:00.002Z"),
      insert.bind("2026-12-01T00:00:00.002Z"),
      insert.bind("2026-12-01T00:00:00.003Z"),
    ]);
    const queries = new ActivityQueries(env.DB);
    const page = await queries.since("2026-12-01T00:00:00.000Z", 2);
    expect(page.events.map((e) => e.at)).toEqual(["2026-12-01T00:00:00.001Z", ...Array(3).fill("2026-12-01T00:00:00.002Z")]);
    expect(page.truncated).toBe(true);
    const rest = await queries.since(page.events.at(-1)?.at ?? "", 2);
    expect(rest).toMatchObject({ truncated: false, events: [{ at: "2026-12-01T00:00:00.003Z" }] });
  });

  it("毎日の仕事で 90 日より古い記録を消す。復元すると記録は消える", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - (ACTIVITY_KEEP_DAYS + 1) * DAY_MS).toISOString();
    const recent = new Date(now.getTime() - (ACTIVITY_KEEP_DAYS - 1) * DAY_MS).toISOString();
    const insert = env.DB.prepare("INSERT INTO activity (at, type, actor) VALUES (?1, 'inbox_added', 'owner')");
    await env.DB.batch([insert.bind(old), insert.bind(recent)]);
    await runDailyJobs(env, now);
    expect((await env.DB.prepare("SELECT at FROM activity").all<{ at: string }>()).results.map((r) => r.at)).toEqual([recent]);

    await createItem();
    const exported = await getJson<BackupData>("/api/backup");
    expect(Object.keys(exported.tables)).not.toContain("activity");
    expect((await json("POST", "/api/backup/restore", { backup: exported, confirm: RESTORE_CONFIRM_WORD })).status).toBe(200);
    expect(await count("activity")).toBe(0);
  });
});

describe("get_drafts", () => {
  it("未確定の登録案を保存したままの内容で返し、無ければ空の配列。無い未整理は断る", async () => {
    const inboxId = await uploadInbox();
    const empty = await tool<{ drafts: unknown[]; version: number; status: string }>("get_drafts", { inboxId });
    expect(empty).toMatchObject({ drafts: [], version: 0, status: "waiting" });

    const saved = await tool<{ draftIds: string[] }>("save_drafts", {
      inboxId, version: 0, looks: [draft()], itemDrafts: [{ items: [{ category: "bag", name: "トート" }] }],
    });
    const ownerDraft = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draft({ title: "本人の案" })));
    const got = await tool<{ version: number; status: string; drafts: Record<string, unknown>[] }>("get_drafts", { inboxId });
    expect(got.status).toBe("drafted");
    expect(got.version).toBe(2);
    // 並びは作成日時の順（AI の登録案は渡した順）。本人の登録案と同じミリ秒になることがあるので、AI の分だけ順を確かめる
    expect(got.drafts.map((d) => d.draftId).filter((id) => id !== ownerDraft)).toEqual(saved.draftIds);
    const byId = Object.fromEntries(got.drafts.map((d) => [d.draftId, d]));
    expect(byId[saved.draftIds[0] ?? ""]).toMatchObject({ kind: "look", kindLabel: "コーデ", editedByOwner: false, payload: { title: "お手本", tags: [] } });
    expect(byId[saved.draftIds[1] ?? ""]).toMatchObject({ kind: "items", kindLabel: "アイテムだけ", payload: { kind: "items" } });
    expect(byId[ownerDraft]).toMatchObject({ editedByOwner: true, payload: { title: "本人の案" } });
    expect(typeof byId[ownerDraft]?.createdAt).toBe("string");
    expect(typeof byId[ownerDraft]?.updatedAt).toBe("string");
    expect(JSON.stringify(got)).not.toContain("imageUrl");

    expect(await toolError("get_drafts", { inboxId: "no-such" })).toContain("見つからない");
  });
});

describe("set_look_tags と search_looks", () => {
  it("今のタグを残して足し外しし、表記の違いはまとめる。変わったときだけ記録する", async () => {
    const lookId = await createLook([await createItem()], { tags: ["休日", "Denim"] });
    const result = await tool<{ tags: string[]; changed: boolean }>("set_look_tags", { lookId, add: ["ＤＥＮＩＭ", "きれいめ"], remove: ["休日", "無いタグ"] });
    expect(result).toMatchObject({ tags: ["Denim", "きれいめ"], changed: true });
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).tags).toEqual(["Denim", "きれいめ"]);
    const again = await tool<{ changed: boolean }>("set_look_tags", { lookId, add: ["denim"] });
    expect(again.changed).toBe(false);
    const rows = (await activities()).filter((a) => a.type === "look_tags_changed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "agent", look_ids: JSON.stringify([lookId]) });
  });

  it("上限を超える・空の指定・足して外す同じタグ・無いコーデを断り、何も変えない", async () => {
    const tags = Array.from({ length: 9 }, (_, i) => `タグ${i}`);
    const lookId = await createLook([await createItem()], { tags });
    expect(await toolError("set_look_tags", { lookId, add: ["新しい1", "新しい2"] })).toContain("10 個まで");
    expect(await toolError("set_look_tags", { lookId })).toContain("1 つ以上");
    expect(await toolError("set_look_tags", { lookId, add: ["x"], remove: ["X"] })).toContain("両方");
    expect(await toolError("set_look_tags", { lookId, add: [" "] })).toContain("空のタグ");
    expect(await toolError("set_look_tags", { lookId: "no-such", add: ["x"] })).toContain("見つからない");
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).tags).toEqual(tags);
  });

  it("untagged でタグの無いコーデだけを探せ、メモ・着た回数・最後に着た日を返す", async () => {
    const item = await createItem({ owned: true });
    const tagged = await createLook([item], { tags: ["休日"] });
    const plain = await createLook([item], { title: "タグ無し" });
    expect((await json("PUT", `/api/looks/${plain}`, { title: "タグ無し", seasons: ["winter"], itemIds: [item], note: "袖をまくる" })).status).toBe(200);
    await json("POST", `/api/looks/${plain}/wears`, { wornOn: daysAgo(3) });
    await json("POST", `/api/looks/${plain}/wears`, { wornOn: daysAgo(1) });

    const found = await tool<{ looks: Record<string, unknown>[] }>("search_looks", { untagged: true });
    expect(found.looks.map((l) => l.id)).toEqual([plain]);
    expect(found.looks[0]).toMatchObject({ note: "袖をまくる", wearCount: 2, lastWornOn: daysAgo(1), tags: [] });
    expect((await tool<{ looks: unknown[] }>("search_looks", {})).looks).toHaveLength(2);
    expect(tagged).toBeTruthy();
    expect(await toolError("search_looks", { untagged: true, tag: "休日" })).toContain("一緒に");
  });
});

describe("replace_item_image と画像の出どころ", () => {
  it("本人の写真を控えに写してから消し、商品画像に置き換える。切り抜き範囲は外れる", async () => {
    const itemId = await createItem();
    expect((await sendFile("PUT", `/api/items/${itemId}/image`)).status).toBe(200);
    const before = await env.DB.prepare("SELECT image_key FROM items WHERE id = ?1").bind(itemId).first<{ image_key: string }>();
    expect((await json("PUT", `/api/items/${itemId}/crop`, { x: 0, y: 0, w: 0.5, h: 0.5 })).status).toBe(200);
    const productKey = await importedImage();

    const result = await tool<{ unchanged: boolean; previousImageRemoved: boolean; previousImageKey: string }>("replace_item_image", { itemId, imageKey: productKey });
    expect(result).toMatchObject({ unchanged: false, previousImageRemoved: true, previousImageKey: before?.image_key });
    const item = await getJson<ItemDetail>(`/api/items/${itemId}`);
    expect(item).toMatchObject({ imageUrl: `/img/${productKey}`, crop: null });
    expect(await env.IMAGES.head(before?.image_key ?? "")).toBeNull();
    expect(await env.IMAGES.head(`backups/images/${before?.image_key}`)).not.toBeNull();
    const row = (await activities()).find((a) => a.type === "item_image_replaced");
    expect(row).toMatchObject({ actor: "agent", item_ids: JSON.stringify([itemId]) });
    expect(JSON.parse(String(row?.detail))).toEqual({ previousImageKey: before?.image_key, imageKey: productKey });

    // 同じ画像なら何もしない
    expect((await tool<{ unchanged: boolean }>("replace_item_image", { itemId, imageKey: productKey })).unchanged).toBe(true);
  });

  it("投稿のスクショ（inbox/）と、取り込んだ商品画像は消さない", async () => {
    const inboxId = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draft()));
    const { lookId } = (await (await json("POST", `/api/drafts/${draftId}/confirm`)).json()) as { lookId: string };
    const itemId = (await getJson<LookDetail>(`/api/looks/${lookId}`)).slots[0]?.item.id ?? "";
    const shot = await env.DB.prepare("SELECT image_key FROM inbox WHERE id = ?1").bind(inboxId).first<{ image_key: string }>();

    // まだ投稿の切り抜きのアイテムを、imageSource: post で探せる
    const posts = await tool<{ items: { id: string; imageSource: string }[] }>("search_items", { imageSource: "post" });
    expect(posts.items.map((i) => i.id)).toEqual([itemId]);

    const first = await importedImage("https://shop.example.com/1.webp");
    const second = await importedImage("https://shop.example.com/2.webp");
    await tool("replace_item_image", { itemId, imageKey: first });
    expect(await env.IMAGES.head(shot?.image_key ?? "")).not.toBeNull();
    await tool("replace_item_image", { itemId, imageKey: second });
    expect(await env.IMAGES.head(first)).not.toBeNull();
    expect((await tool<{ items: unknown[] }>("search_items", { imageSource: "post" })).items).toEqual([]);
    expect((await tool<{ items: { id: string }[] }>("search_items", { imageSource: "product" })).items.map((i) => i.id)).toEqual([itemId]);
  });

  it("取り込んでいない画像・形の違うキー・無いアイテムを断る", async () => {
    const itemId = await createItem();
    expect(await toolError("replace_item_image", { itemId, imageKey: `items/${crypto.randomUUID()}` })).toContain("取り込まれていない");
    expect(await toolError("replace_item_image", { itemId, imageKey: `inbox/${crypto.randomUUID()}` })).toContain("import_product_image");
    expect(await toolError("replace_item_image", { itemId: "no-such", imageKey: await importedImage() })).toContain("見つからない");
  });

  it("search_items は、画像の出どころ・メモ・着た回数を返す", async () => {
    const none = await createItem({ name: "画像なし", note: "M でゆったり" });
    const owner = await createItem({ name: "本人の写真" });
    await sendFile("PUT", `/api/items/${owner}/image`);
    const product = await createItem({ name: "商品画像" });
    await tool("replace_item_image", { itemId: product, imageKey: await importedImage() });

    const { items } = await tool<{ items: Record<string, unknown>[] }>("search_items", {});
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId[none]).toMatchObject({ imageSource: "none", note: "M でゆったり", wearCount: 0, lastWornOn: null });
    expect(byId[owner]).toMatchObject({ imageSource: "owner" });
    expect(byId[product]).toMatchObject({ imageSource: "product" });
    expect((await tool<{ items: { id: string }[] }>("search_items", { imageSource: "owner" })).items.map((i) => i.id)).toEqual([owner]);
    expect(await toolError("search_items", { imageSource: "web" })).toContain("imageSource");
  });

  it("アイテムの詳細に、元の投稿（投稿の URL があるコーデ、同じコーデは 1 回、新しい順）が付く", async () => {
    const itemId = await createItem({ owned: true });
    const other = await createItem({ name: "お手本" });
    const handMade = await createLook([itemId]);
    const older = await createLook([other], { title: "古い投稿" });
    await json("PUT", `/api/looks/${older}`, { title: "古い投稿", seasons: ["winter"], itemIds: [other], sourceUrl: "https://www.instagram.com/p/old/" });
    const slot = (await getJson<LookDetail>(`/api/looks/${older}`)).slots[0];
    await json("PUT", `/api/slots/${slot?.id}/substitute`, { itemId });
    const newer = await createLook([itemId], { title: "新しい投稿" });
    await json("PUT", `/api/looks/${newer}`, { title: "新しい投稿", seasons: ["winter"], itemIds: [itemId], sourceUrl: "https://www.instagram.com/p/new/" });

    const detail = await getJson<ItemDetail>(`/api/items/${itemId}`);
    expect(detail.sourcePosts).toEqual([
      { lookId: newer, title: "新しい投稿", sourceUrl: "https://www.instagram.com/p/new/" },
      { lookId: older, title: "古い投稿", sourceUrl: "https://www.instagram.com/p/old/" },
    ]);
    expect(handMade).toBeTruthy();
  });

  it("ツールの説明に、アイテムの画像は商品画像を先に探し、見つからないときだけ投稿を切り抜くと書いてある", async () => {
    const save = TOOLS.find((t) => t.name === "save_drafts")?.description ?? "";
    expect(save).toContain("import_product_image");
    expect(save).toContain("見つからないときだけ");
    expect(save).toContain("表紙");
    expect(TOOLS.find((t) => t.name === "get_inbox_image")?.description).toContain("見つからないときだけ");
    expect(TOOLS.find((t) => t.name === "replace_item_image")?.description).toContain("imageSource: post");
    expect(TOOLS.find((t) => t.name === "import_product_image")?.description).toContain("twitter:image");
    expect(TOOLS.find((t) => t.name === "import_product_image")?.description).toContain("replace_item_image");
  });
});

describe("未整理の破棄の提案", () => {
  it("提案は破棄せず、list_inbox と画面の一覧に出る。置き換えられ、本人が取り下げられる", async () => {
    const inboxId = await uploadInbox();
    const first = await tool<{ discardSuggestion: Record<string, unknown> }>("suggest_discard_inbox", { inboxId, reason: "duplicate", note: "同じ写真が別にある" });
    expect(first.discardSuggestion).toMatchObject({ reason: "duplicate", reasonLabel: "重複", note: "同じ写真が別にある" });
    await tool("suggest_discard_inbox", { inboxId, reason: "mistake" });

    const listed = await tool<{ inbox: { id: string; status: string; discardSuggestion: unknown }[] }>("list_inbox", {});
    expect(listed.inbox[0]).toMatchObject({ id: inboxId, status: "waiting", discardSuggestion: { reason: "mistake", reasonLabel: "誤アップロード", note: null } });
    const { inbox } = await getJson<{ inbox: InboxEntry[] }>("/api/inbox");
    expect(inbox[0]?.discardSuggestion).toMatchObject({ reason: "mistake", reasonLabel: "誤アップロード" });
    expect((await activities()).filter((a) => a.type === "discard_suggested")).toHaveLength(2);

    expect((await json("DELETE", `/api/inbox/${inboxId}/discard-suggestion`)).status).toBe(200);
    expect((await getJson<{ inbox: InboxEntry[] }>("/api/inbox")).inbox[0]?.discardSuggestion).toBeNull();
    expect((await json("DELETE", "/api/inbox/no-such/discard-suggestion")).status).toBe(404);

    // 本人の破棄はそのまま使え、破棄した未整理は一覧から消える
    await tool("suggest_discard_inbox", { inboxId, reason: "other", note: "服が写っていない" });
    expect((await json("POST", `/api/inbox/${inboxId}/discard`)).status).toBe(200);
    expect((await getJson<{ inbox: InboxEntry[] }>("/api/inbox")).inbox).toEqual([]);
  });

  it("登録済み・破棄した・まとめた未整理と、不正な理由・長すぎる補足は断る", async () => {
    const registered = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${registered}/drafts`, draft()));
    await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(await toolError("suggest_discard_inbox", { inboxId: registered, reason: "duplicate" })).toContain("読み取り待ちか登録案あり");

    const main = await uploadInbox();
    const info = await uploadInbox();
    expect((await json("POST", `/api/inbox/${main}/merge`, { infoInboxId: info })).status).toBe(200);
    expect(await toolError("suggest_discard_inbox", { inboxId: info, reason: "duplicate" })).toContain("まとめてある");

    expect(await toolError("suggest_discard_inbox", { inboxId: main, reason: "ugly" })).toContain("reason");
    expect(await toolError("suggest_discard_inbox", { inboxId: main, reason: "other", note: "あ".repeat(201) })).toContain("200 文字");
    expect(await toolError("suggest_discard_inbox", { inboxId: "no-such", reason: "other" })).toContain("見つからない");
    expect(await count("inbox WHERE discard_reason IS NOT NULL")).toBe(0);
  });
});

describe("メモ", () => {
  it("アイテムとコーデにメモを書け、更新で省くと今のまま、null で消える。長すぎるメモは断る", async () => {
    const itemId = await createItem({ note: "  M でゆったり  " });
    expect((await getJson<ItemDetail>(`/api/items/${itemId}`)).note).toBe("M でゆったり");
    expect((await json("PUT", `/api/items/${itemId}`, { category: "tops", name: "ニット 2" })).status).toBe(200);
    expect((await getJson<ItemDetail>(`/api/items/${itemId}`)).note).toBe("M でゆったり");
    await json("PUT", `/api/items/${itemId}`, { category: "tops", name: "ニット 2", note: null });
    expect((await getJson<ItemDetail>(`/api/items/${itemId}`)).note).toBeNull();
    const tooLong = await json("PUT", `/api/items/${itemId}`, { category: "tops", name: "ニット", note: "あ".repeat(201) });
    expect(tooLong.status).toBe(400);
    expect(await errorOf(tooLong)).toContain("200 文字");

    const lookId = await createLook([itemId]);
    const update = (body: Record<string, unknown>) => json("PUT", `/api/looks/${lookId}`, { title: "コーデ", seasons: ["winter"], itemIds: [itemId], ...body });
    expect((await update({ note: "前だけタックイン" })).status).toBe(200);
    expect((await update({})).status).toBe(200);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).note).toBe("前だけタックイン");
    await update({ note: "" });
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).note).toBeNull();
    expect((await update({ note: "あ".repeat(201) })).status).toBe(400);
    // AI のツールにはメモを書く入力が無い
    expect(TOOLS.some((t) => JSON.stringify(t.inputSchema).includes('"note"') && !["suggest_discard_inbox", "log_wear", "suggest_substitute"].includes(t.name))).toBe(false);
  });
});

describe("着た記録", () => {
  it("コーデを着ると、代用 → 所有しているお手本の順で着たアイテムを決め、「手持ちのどれか」と持っていないお手本は入れない", async () => {
    const ownedTop = await createItem({ name: "持っているニット", owned: true });
    const modelPants = await createItem({ category: "pants", name: "お手本のデニム" });
    const myPants = await createItem({ category: "pants", name: "手持ちのデニム", owned: true });
    const shoes = await createItem({ category: "shoes", name: "ローファー" });
    const bag = await createItem({ category: "bag", name: "持っていないバッグ" });
    const lookId = await createLook([ownedTop, modelPants, shoes, bag]);
    const slots = (await getJson<LookDetail>(`/api/looks/${lookId}`)).slots;
    await json("PUT", `/api/slots/${slots[1]?.id}/substitute`, { itemId: myPants });
    await json("PUT", `/api/slots/${slots[2]?.id}/any-owned`);

    const res = await json("POST", `/api/looks/${lookId}/wears`, { wornOn: daysAgo(1) });
    expect(res.status).toBe(201);
    const logged = (await res.json()) as LogWearResponse;
    expect(logged.alreadyLogged).toBe(false);
    expect(logged.items.map((i) => i.id).sort()).toEqual([ownedTop, myPants].sort());

    // 一覧の絵の材料で、「手持ちのどれか」の枠が分かる
    const { looks } = await getJson<LooksResponse>("/api/looks?season=winter");
    expect(looks[0]?.pieces.map((p) => p.anyOwned)).toEqual([false, false, true, false]);
    // 絵の材料にはブランドも入る（あと1点のコーデで、足りない服の名前に使う）
    expect(looks[0]?.pieces[0]?.item).toMatchObject({ id: ownedTop, brand: null, name: "持っているニット" });
  });

  it("同じ日の同じコーデは 1 つの記録にまとめ、別の日は別に数える。日付を省くと今日", async () => {
    const top = await createItem({ owned: true });
    const extra = await createItem({ category: "acc", name: "帽子" });
    const lookId = await createLook([top]);
    const first = (await (await json("POST", `/api/looks/${lookId}/wears`)).json()) as LogWearResponse;
    const again = await json("POST", `/api/looks/${lookId}/wears`, {});
    expect(again.status).toBe(200);
    expect(((await again.json()) as LogWearResponse)).toMatchObject({ wearId: first.wearId, alreadyLogged: true });
    expect(await env.DB.prepare("SELECT worn_on FROM wears").first<{ worn_on: string }>()).toEqual({ worn_on: jstDate(new Date()) });

    // AI の記録も同じ日のコーデならそこへ足す（アイテムの和、メモは置き換え）
    const viaTool = await tool<LogWearResponse>("log_wear", { date: jstDate(new Date()), lookId, itemIds: [extra], note: "雨" });
    expect(viaTool).toMatchObject({ wearId: first.wearId, alreadyLogged: true });
    expect(viaTool.items.map((i) => i.id).sort()).toEqual([top, extra].sort());
    expect(await env.DB.prepare("SELECT note FROM wears").first<{ note: string }>()).toEqual({ note: "雨" });

    await json("POST", `/api/looks/${lookId}/wears`, { wornOn: daysAgo(5) });
    const detail = await getJson<LookDetail>(`/api/looks/${lookId}`);
    expect(detail).toMatchObject({ wearCount: 2, lastWornOn: jstDate(new Date()) });
    const item = await getJson<ItemDetail>(`/api/items/${top}`);
    expect(item).toMatchObject({ wearCount: 2, lastWornOn: jstDate(new Date()) });
    const { items } = await getJson<ItemsResponse>("/api/items");
    expect(items.find((i) => i.id === extra)).toMatchObject({ wearCount: 1, lastWornOn: jstDate(new Date()) });
    const { looks } = await getJson<LooksResponse>("/api/looks?season=winter");
    expect(looks[0]).toMatchObject({ wearCount: 2 });
    expect((await activities()).filter((a) => a.type === "wear_logged").map((a) => a.actor)).toEqual(["owner", "owner", "agent", "owner"]);
  });

  it("コーデの無い記録は、同じ日の同じアイテムの組だけをまとめる", async () => {
    const a = await createItem({ owned: true });
    const b = await createItem({ category: "pants", name: "デニム", owned: true });
    const date = daysAgo(2);
    const first = await tool<LogWearResponse>("log_wear", { date, itemIds: [a, b] });
    expect((await tool<LogWearResponse>("log_wear", { date, itemIds: [b, a] })).wearId).toBe(first.wearId);
    expect((await tool<LogWearResponse>("log_wear", { date, itemIds: [a] })).alreadyLogged).toBe(false);
    expect(await count("wears")).toBe(2);
  });

  it("未来の日付・存在しない日付・無いコーデやアイテム・どちらも無い指定を断る", async () => {
    const lookId = await createLook([await createItem()]);
    const tomorrow = jstDate(new Date(Date.now() + DAY_MS));
    expect(await errorOf(await json("POST", `/api/looks/${lookId}/wears`, { wornOn: tomorrow }))).toContain("未来");
    expect((await json("POST", `/api/looks/${lookId}/wears`, { wornOn: "2026-02-30" })).status).toBe(400);
    expect((await json("POST", "/api/looks/no-such/wears", {})).status).toBe(404);
    expect(await toolError("log_wear", { date: tomorrow, lookId })).toContain("未来");
    expect(await toolError("log_wear", { date: daysAgo(1) })).toContain("lookId か itemIds");
    expect(await toolError("log_wear", { date: daysAgo(1), itemIds: ["no-such"] })).toContain("見つからない");
    expect(await toolError("log_wear", { date: "12/01", lookId })).toContain("date");
    expect(await count("wears")).toBe(0);
  });

  it("日付つきの着た写真で記録が付き、写真の日付を直すと新しい日にも付く。写真を消しても記録は残る", async () => {
    const lookId = await createLook([await createItem({ owned: true })]);
    const photo = await idOf(await sendFile("POST", `/api/looks/${lookId}/worn`, { wornOn: daysAgo(4) }));
    await sendFile("POST", `/api/looks/${lookId}/worn`, { wornOn: daysAgo(4) });
    expect(await count("wears")).toBe(1);
    expect((await sendFile("POST", `/api/looks/${lookId}/worn`, { wornOn: jstDate(new Date(Date.now() + DAY_MS)) })).status).toBe(400);

    expect((await json("PUT", `/api/looks/${lookId}/worn/${photo}`, { wornOn: daysAgo(2) })).status).toBe(200);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).wornPhotos.map((p) => p.wornOn)).toContain(daysAgo(2));
    expect(await count("wears")).toBe(2);
    expect((await json("PUT", `/api/looks/${lookId}/worn/${photo}`, { wornOn: null })).status).toBe(200);
    expect(await count("wears")).toBe(2);
    expect((await json("PUT", `/api/looks/${lookId}/worn/${photo}`, { wornOn: "2026-13-01" })).status).toBe(400);
    expect((await json("PUT", `/api/looks/${lookId}/worn/no-such`, { wornOn: null })).status).toBe(404);

    expect((await json("DELETE", `/api/looks/${lookId}/worn/${photo}`)).status).toBe(200);
    expect(await count("wears")).toBe(2);
  });

  it("記録を消せる。アイテムを消すと記録から外れ、コーデを消すとつながりだけが外れる（何も残らない記録は消える）", async () => {
    const top = await createItem({ owned: true });
    const wanted = await createItem({ category: "pants", name: "持っていないデニム" });
    const lookA = await createLook([top]);
    const lookB = await createLook([wanted]);
    const a = (await (await json("POST", `/api/looks/${lookA}/wears`, { wornOn: daysAgo(1) })).json()) as LogWearResponse;
    await json("POST", `/api/looks/${lookB}/wears`, { wornOn: daysAgo(1) });
    const itemOnly = await tool<LogWearResponse>("log_wear", { date: daysAgo(3), itemIds: [top] });

    expect((await json("DELETE", `/api/looks/${lookB}`)).status).toBe(200);
    // B の記録はアイテムが無いので消える。A の記録は残る
    expect(await count("wears")).toBe(2);
    expect((await json("DELETE", `/api/looks/${lookA}`)).status).toBe(200);
    expect(await count("wears WHERE look_id IS NULL")).toBe(2);
    expect((await json("DELETE", `/api/items/${top}`)).status).toBe(200);
    expect(await count("wears")).toBe(0);
    expect(await count("wear_items")).toBe(0);

    expect((await json("DELETE", `/api/wears/${a.wearId}`)).status).toBe(404);
    const c = await createItem({ owned: true });
    const kept = await tool<LogWearResponse>("log_wear", { date: daysAgo(1), itemIds: [c] });
    expect((await json("DELETE", `/api/wears/${kept.wearId}`)).status).toBe(200);
    expect(await count("wear_items")).toBe(0);
    expect(itemOnly.wearId).toBeTruthy();
  });

  it("コーデの着た記録の一覧を新しい日から返し、消した記録は出さない。無いコーデは 404", async () => {
    const top = await createItem({ owned: true });
    const wanted = await createItem({ category: "pants", name: "持っていないデニム" });
    const lookId = await createLook([top, wanted]);
    const other = await createLook([top]);
    const older = (await (await json("POST", `/api/looks/${lookId}/wears`, { wornOn: daysAgo(7) })).json()) as LogWearResponse;
    await tool("log_wear", { date: daysAgo(2), lookId, note: "雨" });
    await json("POST", `/api/looks/${other}/wears`, { wornOn: daysAgo(1) });

    const res = await json("GET", `/api/looks/${lookId}/wears`);
    expect(res.status).toBe(200);
    const { wears } = (await res.json()) as LookWearsResponse;
    expect(wears.map((w) => w.wornOn)).toEqual([daysAgo(2), daysAgo(7)]);
    expect(wears[0]).toMatchObject({ actor: "agent", note: "雨", itemIds: [top] });
    expect(wears[1]).toEqual({ id: older.wearId, wornOn: daysAgo(7), actor: "owner", note: null, itemIds: [top] });

    expect((await json("DELETE", `/api/wears/${older.wearId}`)).status).toBe(200);
    expect((await getJson<LookWearsResponse>(`/api/looks/${lookId}/wears`)).wears.map((w) => w.wornOn)).toEqual([daysAgo(2)]);
    expect(await getJson<LookWearsResponse>(`/api/looks/${await createLook([top])}/wears`)).toEqual({ wears: [] });
    expect((await json("GET", "/api/looks/no-such/wears")).status).toBe(404);
  });

  it("search_wears は期間・アイテム・コーデで絞り込み、新しい日から返す。期間の誤りは断る", async () => {
    const top = await createItem({ brand: "GU", name: "ニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム", owned: true });
    const lookId = await createLook([top, pants], { title: "いつもの" });
    await json("POST", `/api/looks/${lookId}/wears`, { wornOn: daysAgo(10) });
    await tool("log_wear", { date: daysAgo(3), itemIds: [pants], note: "雨" });

    const all = await tool<{ total: number; wears: Record<string, unknown>[] }>("search_wears", { from: daysAgo(30), to: daysAgo(0) });
    expect(all.total).toBe(2);
    expect(all.wears[0]).toMatchObject({ date: daysAgo(3), lookId: null, lookTitle: null, note: "雨", actor: "agent", items: [{ id: pants, brand: null, name: "デニム" }] });
    expect(all.wears[1]).toMatchObject({ date: daysAgo(10), lookId, lookTitle: "いつもの", actor: "owner" });
    expect((await tool<{ total: number }>("search_wears", { from: daysAgo(30), to: daysAgo(0), itemId: top })).total).toBe(1);
    expect((await tool<{ total: number }>("search_wears", { from: daysAgo(30), to: daysAgo(0), lookId })).total).toBe(1);
    expect((await tool<{ total: number }>("search_wears", { from: daysAgo(5), to: daysAgo(4) })).total).toBe(0);

    expect(await toolError("search_wears", { from: daysAgo(0), to: daysAgo(1) })).toContain("from は to より前");
    expect(await toolError("search_wears", { from: "2025-01-01", to: "2026-01-02" })).toContain("366 日");
    expect(await toolError("search_wears", { from: "2026-02-30", to: "2026-03-01" })).toContain("from");
  });
});

describe("本人が 2 枚をまとめる", () => {
  it("情報用の 1 枚の登録案（本人が直したものも）を破棄してまとめ、両方の更新番号を進めて記録する。分けると記録する", async () => {
    const main = await uploadInbox();
    const info = await uploadInbox();
    await idOf(await json("POST", `/api/inbox/${info}/drafts`, draft({ title: "本人の案" })));
    const before = await env.DB.prepare("SELECT id, version FROM inbox").all<{ id: string; version: number }>();
    const versions = Object.fromEntries(before.results.map((r) => [r.id, r.version]));

    expect((await json("POST", `/api/inbox/${main}/merge`, { infoInboxId: info })).status).toBe(200);
    const { inbox } = await getJson<{ inbox: InboxEntry[] }>("/api/inbox");
    expect(inbox.map((e) => e.id)).toEqual([main]);
    expect(inbox[0]?.infoShots.map((s) => s.id)).toEqual([info]);
    expect(await count("drafts WHERE inbox_id = ?1 AND status = 'open'", info)).toBe(0);
    const after = await env.DB.prepare("SELECT id, version, status FROM inbox").all<{ id: string; version: number; status: string }>();
    for (const row of after.results) expect(row.version).toBe((versions[row.id] ?? 0) + 1);
    expect(after.results.find((r) => r.id === info)?.status).toBe("waiting");
    // 同じまとめをもう一度しても何も変えない
    expect((await json("POST", `/api/inbox/${main}/merge`, { infoInboxId: info })).status).toBe(200);

    expect((await json("POST", `/api/inbox/${info}/separate`)).status).toBe(200);
    expect((await activities()).filter((a) => String(a.type).startsWith("inbox_m") || a.type === "inbox_separated").map((a) => [a.type, a.actor])).toEqual([
      ["inbox_merged", "owner"],
      ["inbox_separated", "owner"],
    ]);
  });

  it("同じ未整理・無い未整理・登録済み・まとめられた先・ほかの 1 枚がまとまった 1 枚は断り、何も変えない", async () => {
    const main = await uploadInbox();
    const merge = (id: string, infoInboxId: unknown) => json("POST", `/api/inbox/${id}/merge`, { infoInboxId });
    expect((await merge(main, main)).status).toBe(400);
    expect((await merge(main, "no-such")).status).toBe(404);
    expect((await merge("no-such", main)).status).toBe(404);
    expect((await merge(main, "")).status).toBe(400);

    const registered = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${registered}/drafts`, draft()));
    await json("POST", `/api/drafts/${draftId}/confirm`);
    expect((await merge(main, registered)).status).toBe(409);

    const info = await uploadInbox();
    expect((await merge(main, info)).status).toBe(200);
    const other = await uploadInbox();
    // まとめた 1 枚を別の未整理にまとめ直す・まとめた 1 枚に別の 1 枚をまとめる・まとめ先をまとめる
    expect((await merge(other, info)).status).toBe(409);
    expect((await merge(info, other)).status).toBe(409);
    expect((await merge(other, main)).status).toBe(409);
    expect(await count("inbox WHERE merged_into IS NOT NULL")).toBe(1);
  });

  it("AI のまとめも記録する", async () => {
    const main = await uploadInbox();
    const info = await uploadInbox();
    await tool("save_drafts", { inboxId: main, version: 0, infoInboxId: info, looks: [draft()] });
    expect((await activities()).find((a) => a.type === "inbox_merged")).toMatchObject({ actor: "agent", inbox_id: main });
  });
});

describe("季節をまたぐコーデの検索", () => {
  it("名前・タグ・メモ・お手本か代用のアイテムのブランド・名前・色で、大文字小文字を区別せずに探す", async () => {
    const top = await createItem({ brand: "UNIQLO", name: "メリノニット", color: "ネイビー" });
    const sub = await createItem({ brand: "Beams", name: "代用のニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const winter = await createLook([top], { title: "冬の通勤" });
    const summer = await createLook([pants], { title: "夏の休日", seasons: ["summer"], tags: ["Weekend"] });
    await json("PUT", `/api/looks/${summer}`, { title: "夏の休日", seasons: ["summer"], itemIds: [pants], note: "裾を折る" });
    const slot = (await getJson<LookDetail>(`/api/looks/${winter}`)).slots[0];
    await json("PUT", `/api/slots/${slot?.id}/substitute`, { itemId: sub });

    const search = async (q: string) => (await getJson<LookSearchResponse>(`/api/looks/search?q=${encodeURIComponent(q)}`)).looks.map((l) => l.id);
    expect(await search("通勤")).toEqual([winter]);
    expect(await search("uniqlo")).toEqual([winter]);
    expect(await search("ネイビー")).toEqual([winter]);
    expect(await search("BEAMS")).toEqual([winter]);
    expect(await search("weekend")).toEqual([summer]);
    expect(await search("裾")).toEqual([summer]);
    expect(await search("ニット")).toEqual([winter]);
    expect(await search("%")).toEqual([]);
    expect(await search("の")).toEqual([summer, winter]);

    expect((await json("GET", "/api/looks/search?q=")).status).toBe(400);
    expect((await json("GET", "/api/looks/search")).status).toBe(400);
    expect((await json("GET", `/api/looks/search?q=${"あ".repeat(41)}`)).status).toBe(400);
  });
});

describe("書き出しと復元（着た記録・メモ・破棄の提案）", () => {
  it("新しい列とテーブルも元どおりに戻り、無い前のファイルも復元できる。壊れた着た記録は拒否する", async () => {
    const top = await createItem({ owned: true, note: "細身" });
    const lookId = await createLook([top]);
    await json("PUT", `/api/looks/${lookId}`, { title: "コーデ", seasons: ["winter"], itemIds: [top], note: "メモ" });
    await json("POST", `/api/looks/${lookId}/wears`, { wornOn: daysAgo(1) });
    const inboxId = await uploadInbox();
    await tool("suggest_discard_inbox", { inboxId, reason: "other", note: "補足" });
    const snapshot = async () => {
      const results = await env.DB.batch(BACKUP_TABLES.map((table) => env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`)));
      return results.map((r) => r.results);
    };
    const before = await snapshot();
    const exported = await getJson<BackupData>("/api/backup");
    expect(exported.tables.wears).toHaveLength(1);
    expect(exported.tables.wear_items).toHaveLength(1);
    expect((await json("POST", "/api/backup/restore", { backup: exported, confirm: RESTORE_CONFIRM_WORD })).status).toBe(200);
    expect(await snapshot()).toEqual(before);

    // 新しい列とテーブルの無い前のファイル
    const old = structuredClone(exported) as unknown as { tables: Record<string, Record<string, unknown>[] | undefined> };
    delete old.tables.wears;
    delete old.tables.wear_items;
    for (const row of old.tables.items ?? []) delete row.note;
    for (const row of old.tables.looks ?? []) delete row.note;
    for (const row of old.tables.inbox ?? []) {
      delete row.discard_reason;
      delete row.discard_note;
      delete row.discard_suggested_at;
    }
    expect((await json("POST", "/api/backup/restore", { backup: old, confirm: RESTORE_CONFIRM_WORD })).status).toBe(200);
    expect(await count("wears")).toBe(0);
    expect(await count("items WHERE note IS NOT NULL")).toBe(0);
    expect(await count("inbox WHERE discard_reason IS NOT NULL")).toBe(0);

    const broken = structuredClone(exported);
    broken.tables.wear_items = [{ wear_id: "no-such", item_id: top }];
    const res = await json("POST", "/api/backup/check", broken);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("着た記録のアイテム");
  });
});

describe("移行（0006）の着た記録の作り直し", () => {
  it("日付のある着た写真から、コーデと日付の組ごとに記録を作り、着たアイテムを枠の規則で決める", async () => {
    const ownedTop = await createItem({ owned: true });
    const wantedPants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([ownedTop, wantedPants]);
    const insert = env.DB.prepare("INSERT INTO worn_photos (id, look_id, image_key, worn_on) VALUES (?1, ?2, ?3, ?4)");
    await env.DB.batch([
      insert.bind(crypto.randomUUID(), lookId, `worn/${crypto.randomUUID()}`, "2026-11-01"),
      insert.bind(crypto.randomUUID(), lookId, `worn/${crypto.randomUUID()}`, "2026-11-01"),
      insert.bind(crypto.randomUUID(), lookId, `worn/${crypto.randomUUID()}`, "2026-11-02"),
      insert.bind(crypto.randomUUID(), lookId, `worn/${crypto.randomUUID()}`, null),
    ]);
    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0006"));
    const backfill = (migration?.queries ?? []).filter((q) => /^\s*INSERT/i.test(q.replace(/^\s*--.*$/gm, "")));
    expect(backfill).toHaveLength(2);
    for (const query of backfill) await env.DB.prepare(query).run();

    const wears = await env.DB.prepare("SELECT id, worn_on, actor FROM wears ORDER BY worn_on").all<{ id: string; worn_on: string; actor: string }>();
    expect(wears.results.map((w) => [w.worn_on, w.actor])).toEqual([["2026-11-01", "owner"], ["2026-11-02", "owner"]]);
    expect(wears.results[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const items = await env.DB.prepare("SELECT DISTINCT item_id FROM wear_items").all<{ item_id: string }>();
    expect(items.results.map((r) => r.item_id)).toEqual([ownedTop]);
    expect(await getJson<LookDetail>(`/api/looks/${lookId}`)).toMatchObject({ wearCount: 2, lastWornOn: "2026-11-02" });
  });
});

describe("コーデの表紙の範囲（update_look_cover）", () => {
  // 登録案からコーデを作る（写真あり）
  async function lookWithPhoto(): Promise<string> {
    const inboxId = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draft({ crop: { x: 0, y: 0.1, w: 1, h: 0.6 } })));
    const res = await json("POST", `/api/drafts/${draftId}/confirm`);
    return ((await res.json()) as { lookId: string }).lookId;
  }

  it("範囲を変え、前後の範囲を AI の操作として記録する", async () => {
    const lookId = await lookWithPhoto();
    const crop = { x: 0.1, y: 0, w: 0.8, h: 1 };
    const result = await tool<{ lookId: string; crop: typeof crop }>("update_look_cover", { lookId, crop });
    expect(result).toMatchObject({ lookId, crop });
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).crop).toEqual(crop);
    const rows = (await activities()).filter((a) => a.type === "look_cover_changed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "agent", look_ids: JSON.stringify([lookId]) });
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({ before: { x: 0, y: 0.1, w: 1, h: 0.6 }, after: crop });
  });

  it("無いコーデ・写真の無いコーデ・正しくない範囲を断り、何も変えない", async () => {
    expect(await toolError("update_look_cover", { lookId: "missing", crop: { x: 0, y: 0, w: 1, h: 1 } })).toContain("コーデ");
    const plain = await createLook([await createItem()]);
    expect(await toolError("update_look_cover", { lookId: plain, crop: { x: 0, y: 0, w: 1, h: 1 } })).toContain("写真の無いコーデ");

    const lookId = await lookWithPhoto();
    expect(await toolError("update_look_cover", { lookId, crop: { x: 0.5, y: 0, w: 0.8, h: 1 } })).toContain("はみ出している");
    expect(await toolError("update_look_cover", { lookId, crop: { x: 0, y: 0, w: 0, h: 1 } })).toContain("0〜1");
    expect(await toolError("update_look_cover", { lookId, crop: { x: 0, y: 0, w: 1 } })).toBeTruthy();
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).crop).toEqual({ x: 0, y: 0.1, w: 1, h: 0.6 });
    expect((await activities()).filter((a) => a.type === "look_cover_changed")).toHaveLength(0);
  });

  it("本人の切り抜きの変更も、本人の操作として記録する。説明に、範囲の全体が表紙に出ると書いてある", async () => {
    const lookId = await lookWithPhoto();
    expect((await json("PUT", `/api/looks/${lookId}/crop`, { x: 0, y: 0, w: 1, h: 1 })).status).toBe(200);
    expect((await activities()).filter((a) => a.type === "look_cover_changed").map((a) => a.actor)).toEqual(["owner"]);
    for (const name of ["update_look_cover", "save_drafts"]) {
      expect(TOOLS.find((t) => t.name === name)?.description, name).toContain("頭から靴まで");
    }
  });
});

describe("save_drafts の似た登録済みのアイテム", () => {
  it("3 つが一致しない似たアイテムを、登録案ごとに位置と一緒に返す。一致するものと登録済みを指す行は返さない", async () => {
    const pants = await createItem({ category: "pants", brand: "GU", name: "タックワイドパンツ", color: "ブラック" });
    const knit = await createItem({ category: "tops", brand: "UNIQLO", name: "クルーネックセーター", color: "白" });
    const inboxId = await uploadInbox();
    const result = await tool<{ draftIds: string[]; similarExisting: { draftId: string; kind: string; items: unknown[] }[]; message: string }>(
      "save_drafts",
      {
        inboxId,
        version: 0,
        looks: [
          draft({
            items: [
              { existingItemId: knit },
              { category: "pants", brand: "GU", name: "タックワイドパンツ", color: "黒" },
              { category: "tops", brand: "UNIQLO", name: "クルーネックセーター", color: "白" },
              { category: "shoes", name: "白スニーカー" },
            ],
          }),
        ],
        itemDrafts: [{ items: [{ category: "pants", name: "タックワイドパンツ" }] }],
      },
    );
    expect(result.similarExisting).toEqual([
      { draftId: result.draftIds[0], kind: "look", items: [{ index: 1, itemId: pants, brand: "GU", name: "タックワイドパンツ", color: "ブラック" }] },
      { draftId: result.draftIds[1], kind: "items", items: [{ index: 0, itemId: pants, brand: "GU", name: "タックワイドパンツ", color: "ブラック" }] },
    ]);
    expect(result.message).toContain("similarExisting");

    // 似たものが無ければ空で、確かめる文も付けない
    const other = await uploadInbox();
    const plain = await tool<{ similarExisting: { items: unknown[] }[]; message: string }>("save_drafts", {
      inboxId: other,
      version: 0,
      itemDrafts: [{ items: [{ category: "bag", name: "黒のトート" }] }],
    });
    expect(plain.similarExisting.map((d) => d.items)).toEqual([[]]);
    expect(plain.message).not.toContain("similarExisting");
    expect(TOOLS.find((t) => t.name === "save_drafts")?.description).toContain("search_items");
  });
});
