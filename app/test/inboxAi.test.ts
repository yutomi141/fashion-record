import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool } from "../src/server/mcp/handler";
import { TOOLS } from "../src/server/mcp/tools";
import { type Fetcher, ProductImageImporter } from "../src/server/services/productImageImporter";
import { SHARED_URL_TTL_SECONDS, signSharedImage } from "../src/server/services/sharedImageUrl";
import type { LookDraftPayload, InboxEntry, ItemDetail, ItemsResponse, LookDetail } from "../src/shared/domain";

// 未整理と AI 向けのツールの動きを 1 つずつ確かめる
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const TEST_SECRET = env.IMAGE_URL_SECRET ?? "";

type ToolResult = { isError?: boolean; content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] };
type RpcResponse = { result?: Record<string, unknown>; error?: { message: string } };

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
// R2 はテストどうしで消さないので、数は前後で比べる
const r2Count = async (prefix: string) => (await env.IMAGES.list({ prefix })).objects.length;
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...params).first<{ n: number }>())?.n ?? -1;

async function uploadInbox(bytes: Uint8Array = PNG, type = "image/png"): Promise<string> {
  const form = new FormData();
  form.set("image", new File([bytes], "shot", { type }));
  form.set("width", "1080");
  form.set("height", "1920");
  const res = await SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return idOf(res);
}

const look = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
  title: "ニット × デニム",
  seasons: ["winter"],
  sourceAccount: "someone",
  crop: { x: 0, y: 0.1, w: 1, h: 0.7 },
  items: [{ category: "tops", brand: "GU", name: "ケーブルニット", color: "ネイビー", size: "M" }],
  ...over,
});

async function apiKey(): Promise<string> {
  const res = await json("POST", "/api/keys", { name: "テスト" });
  return ((await res.json()) as { key: string }).key;
}

// /mcp に JSON-RPC を送ってツールを呼ぶ（呼び出しごとに新しい接続）
async function tool(key: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as RpcResponse;
  return body.result as unknown as ToolResult;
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

async function confirmFirstDraft(inboxId: string, payload: LookDraftPayload): Promise<string> {
  const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload));
  const res = await json("POST", `/api/drafts/${draftId}/confirm`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { lookId: string }).lookId;
}

describe("同じアイテムの判定", () => {
  it("サイズだけが違う同じ商品は 1 つのアイテムになる（大文字小文字・前後の空白・全角半角は同じとみなす）", async () => {
    await confirmFirstDraft(await uploadInbox(), look());
    const second = await confirmFirstDraft(
      await uploadInbox(),
      look({ items: [{ category: "tops", brand: " gu ", name: "ケーブルニット", color: "ネイビー ", size: "XL" }, { category: "pants", name: "グレーデニム" }] }),
    );
    expect(await count("items WHERE category = 'tops'")).toBe(1);
    const detail = (await (await json("GET", `/api/looks/${second}`)).json()) as LookDetail;
    // 既存のアイテムを使うので、サイズは最初に登録した M のまま
    expect(detail.slots[0]?.item).toMatchObject({ brand: "GU", size: "M" });
  });

  it("ブランド・商品名・色のどれかが空のアイテムどうしは、自動ではまとまらない", async () => {
    const pants = { category: "pants" as const, name: "黒のワイドパンツ", color: "黒" };
    await confirmFirstDraft(await uploadInbox(), look({ items: [pants] }));
    await confirmFirstDraft(await uploadInbox(), look({ items: [pants] }));
    expect(await count("items WHERE category = 'pants'")).toBe(2);
  });

  it("色が違えば別のアイテムになる", async () => {
    await confirmFirstDraft(await uploadInbox(), look());
    await confirmFirstDraft(await uploadInbox(), look({ items: [{ category: "tops", brand: "GU", name: "ケーブルニット", color: "グレー" }] }));
    expect(await count("items")).toBe(2);
  });

  it("1 つの登録案に同じ商品が 2 回あると、確定せずに理由を返す", async () => {
    const inboxId = await uploadInbox();
    const item = { category: "tops" as const, brand: "GU", name: "ケーブルニット", color: "ネイビー" };
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look({ items: [item, { ...item, size: "L" }] })));
    const res = await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("2 回");
    expect(await count("items")).toBe(0);
  });
});

describe("登録案の破棄と未整理の破棄", () => {
  it("登録案 1 件の破棄で、未整理の状態を決め直す", async () => {
    const inboxId = await uploadInbox();
    const a = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look({ title: "左" })));
    const b = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look({ title: "右" })));
    expect((await json("POST", `/api/drafts/${a}/discard`)).status).toBe(200);
    expect((await inboxEntry(inboxId))?.status).toBe("drafted");
    expect((await json("POST", `/api/drafts/${b}/discard`)).status).toBe(200);
    expect((await inboxEntry(inboxId))?.status).toBe("waiting");
    // 2 回目も同じ結果
    expect((await json("POST", `/api/drafts/${b}/discard`)).status).toBe(200);
    // 破棄した登録案は確定できない
    expect((await json("POST", `/api/drafts/${a}/confirm`)).status).toBe(409);
  });

  it("1 件を確定し、残りを破棄すると「登録済み」になる。確定した登録案は破棄できない", async () => {
    const inboxId = await uploadInbox();
    const a = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look({ title: "左" })));
    const b = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look({ title: "右" })));
    await json("POST", `/api/drafts/${a}/confirm`);
    await json("POST", `/api/drafts/${b}/discard`);
    expect((await inboxEntry(inboxId))?.status).toBe("registered");
    expect((await json("POST", `/api/drafts/${a}/discard`)).status).toBe(409);
  });

  it("未整理の破棄で、未確定の登録案もすべて破棄し、元の画像を R2 から消す", async () => {
    const inboxId = await uploadInbox();
    await json("POST", `/api/inbox/${inboxId}/drafts`, look());
    const key = (await env.DB.prepare("SELECT image_key FROM inbox WHERE id = ?1").bind(inboxId).first<{ image_key: string }>())?.image_key ?? "";
    expect(await env.IMAGES.head(key)).not.toBeNull();

    expect((await json("POST", `/api/inbox/${inboxId}/discard`)).status).toBe(200);
    expect(await env.IMAGES.head(key)).toBeNull();
    expect(await count("drafts WHERE inbox_id = ?1 AND status != 'discarded'", inboxId)).toBe(0);
    expect(await inboxEntry(inboxId)).toBeUndefined();
    // 2 回目も成功（何もしない）
    expect((await json("POST", `/api/inbox/${inboxId}/discard`)).status).toBe(200);
    // 破棄した未整理には登録案を作れない
    expect((await json("POST", `/api/inbox/${inboxId}/drafts`, look())).status).toBe(409);
  });

  it("確定したコーデが使っている画像は消さず、409 で理由を返す", async () => {
    const inboxId = await uploadInbox();
    const lookId = await confirmFirstDraft(inboxId, look());
    const res = await json("POST", `/api/inbox/${inboxId}/discard`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("コーデ");
    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect((await SELF.fetch(`${BASE}${detail.imageUrl}`)).status).toBe(200);
    expect((await inboxEntry(inboxId))?.status).toBe("registered");
  });
});

describe("AI 向けのツールの一覧と引数", () => {
  it("15 のツールが出て、どれも入力スキーマと注釈を持つ", async () => {
    const key = await apiKey();
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    type Annotations = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean };
    const tools = ((await res.json()) as RpcResponse).result?.tools as {
      name: string;
      description: string;
      inputSchema: { type: string; properties: object };
      annotations: Annotations;
    }[];
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "get_drafts", "get_inbox_image", "import_product_image", "list_activity", "list_inbox", "log_wear", "replace_item_image",
        "save_drafts", "search_items", "search_looks", "search_wears", "set_look_tags", "suggest_discard_inbox", "suggest_substitute", "update_look_cover",
      ].sort(),
    );
    const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(annotations.replace_item_image).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    expect(annotations.import_product_image).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    for (const name of ["list_inbox", "get_inbox_image", "get_drafts", "search_items", "search_looks", "search_wears", "list_activity"]) {
      expect(annotations[name], name).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
    for (const name of ["save_drafts", "set_look_tags", "suggest_discard_inbox", "log_wear"]) {
      expect(annotations[name]?.readOnlyHint, name).toBe(false);
    }
    expect(annotations.update_look_cover).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(annotations.suggest_substitute).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(typeof t.inputSchema.properties).toBe("object");
      expect(t.description.length).toBeGreaterThan(10);
    }
    // 削除・所有の変更・確定は公開しない
    expect(tools.some((t) => /delete|owned|confirm|note/.test(t.name))).toBe(false);
    // メモと所有は、どのツールの入力にも無い（search_items の owned は絞り込みだけ）
    for (const t of tools.filter((t) => t.name !== "search_items")) expect(Object.keys(t.inputSchema.properties), t.name).not.toContain("owned");
    // 入力の定義に、AI の側が読めないおそれのある書き方（not）を出さない
    expect(JSON.stringify(tools.map((t) => t.inputSchema))).not.toContain('"not"');
    // save_drafts は、コーデ（looks）とアイテムだけ（itemDrafts）の両方を受け取る。渡せない項目（owned）は定義に出さない
    const saveDrafts = tools.find((t) => t.name === "save_drafts");
    expect(Object.keys(saveDrafts?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["inboxId", "version", "looks", "itemDrafts"]));
    expect(JSON.stringify(saveDrafts?.inputSchema)).not.toContain('"owned"');
    const save = tools.find((t) => t.name === "save_drafts");
    expect(JSON.stringify(save?.inputSchema)).toContain("existingItemId");
  });

  it("引数の誤りは、日本語の文で isError として返す", async () => {
    const key = await apiKey();
    const cases: [string, Record<string, unknown>, string][] = [
      ["get_inbox_image", {}, "inboxId"],
      ["save_drafts", { inboxId: "x", version: 0 }, "looks"],
      ["save_drafts", { inboxId: "x", version: -1, looks: [look()] }, "version"],
      ["save_drafts", { inboxId: "x", version: 0, looks: [{ ...look(), seasons: [] }] }, "季節"],
      ["search_items", { limit: 999 }, "limit"],
      ["search_items", { category: "hat" }, "category"],
      ["search_looks", { filter: "half" }, "filter"],
      ["list_inbox", { extra: 1 }, "知らない引数"],
      ["import_product_image", {}, "url"],
    ];
    for (const [name, args, expected] of cases) {
      const result = await tool(key, name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(textOf(result)).toContain(expected);
    }
  });
});

describe("list_inbox", () => {
  it("件数の文を含め、登録済みと破棄は一覧に入れない", async () => {
    const key = await apiKey();
    let data = dataOf<{ summary: string; inbox: unknown[] }>(await tool(key, "list_inbox", {}));
    expect(data.summary).toBe("未整理（読み取り待ち・登録案あり）は 0 件。登録済みは 0 件（一覧には含めない）。");

    await confirmFirstDraft(await uploadInbox(), look());
    const discarded = await uploadInbox();
    await json("POST", `/api/inbox/${discarded}/discard`);
    const waiting = await uploadInbox();
    data = dataOf(await tool(key, "list_inbox", {}));
    expect(data.summary).toBe("未整理（読み取り待ち・登録案あり）は 1 件（読み取り待ち 1 件、登録案あり 0 件）。登録済みは 1 件（一覧には含めない）。");
    expect(data.inbox).toEqual([expect.objectContaining({ id: waiting, status: "waiting", version: 0, editedByOwner: false })]);
  });
});

describe("save_drafts", () => {
  it("AI が保存した登録案は edited_by_owner = 0 で、未整理は「登録案あり」になる。確定は本人が行う", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const data = dataOf<{ version: number; draftIds: string[] }>(
      await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ title: "左" }), look({ title: "右", crop: { x: 0.5, y: 0, w: 0.5, h: 1 } })] }),
    );
    expect(data.version).toBe(1);
    expect(data.draftIds).toHaveLength(2);
    const entry = await inboxEntry(inboxId);
    expect(entry).toMatchObject({ status: "drafted", version: 1 });
    expect(entry?.drafts.map((d) => [(d.payload as LookDraftPayload).title, d.editedByOwner])).toEqual([["左", false], ["右", false]]);
    // 1 件ずつ確定できる
    expect((await json("POST", `/api/drafts/${data.draftIds[0]}/confirm`)).status).toBe(200);
    expect((await inboxEntry(inboxId))?.status).toBe("drafted");
  });

  it("同じ登録案を 2 回保存しても、登録案が増えない", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const args = { inboxId, version: 0, looks: [look()] };
    const first = dataOf<{ draftIds: string[]; version: number }>(await tool(key, "save_drafts", args));
    const second = dataOf<{ draftIds: string[]; version: number; unchanged: boolean }>(await tool(key, "save_drafts", args));
    expect(second.unchanged).toBe(true);
    expect(second.draftIds).toEqual(first.draftIds);
    expect(second.version).toBe(first.version);
    expect(await count("drafts WHERE inbox_id = ?1", inboxId)).toBe(1);

    // 新しい更新番号で別の内容を保存すると、AI の未確定の登録案を置き換える（増やさない）
    const third = dataOf<{ draftIds: string[] }>(await tool(key, "save_drafts", { inboxId, version: first.version, looks: [look({ title: "直した" })] }));
    expect(await count("drafts WHERE inbox_id = ?1", inboxId)).toBe(1);
    expect((await inboxEntry(inboxId))?.drafts.map((d) => (d.payload as LookDraftPayload).title)).toEqual(["直した"]);
    expect(third.draftIds[0]).not.toBe(first.draftIds[0]);
  });

  it("更新番号が古い保存は拒否する", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    dataOf(await tool(key, "save_drafts", { inboxId, version: 0, looks: [look()] }));
    const stale = await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ title: "別の内容" })] });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain("更新番号が古い");
    expect((await inboxEntry(inboxId))?.drafts.map((d) => (d.payload as LookDraftPayload).title)).toEqual(["ニット × デニム"]);
  });

  it("本人が修正した登録案がある未整理への保存は拒否する", async () => {
    const key = await apiKey();
    // 本人が手で作った登録案がある
    const ownInbox = await uploadInbox();
    await json("POST", `/api/inbox/${ownInbox}/drafts`, look({ title: "本人の案" }));
    const own = await tool(key, "save_drafts", { inboxId: ownInbox, version: 1, looks: [look()] });
    expect(own.isError).toBe(true);
    expect(textOf(own)).toContain("本人が修正した");

    // AI の登録案を本人が直した
    const aiInbox = await uploadInbox();
    const saved = dataOf<{ draftIds: string[]; version: number }>(await tool(key, "save_drafts", { inboxId: aiInbox, version: 0, looks: [look()] }));
    expect((await json("PUT", `/api/drafts/${saved.draftIds[0]}`, look({ title: "本人が直した" }))).status).toBe(200);
    const entry = await inboxEntry(aiInbox);
    expect(entry?.drafts[0]?.editedByOwner).toBe(true);
    const again = await tool(key, "save_drafts", { inboxId: aiInbox, version: entry?.version ?? 0, looks: [look()] });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("本人が修正した");
    expect((await inboxEntry(aiInbox))?.drafts.map((d) => (d.payload as LookDraftPayload).title)).toEqual(["本人が直した"]);
  });

  it("確定済みの登録案がある未整理・破棄した未整理・無い未整理への保存は拒否する", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const saved = dataOf<{ draftIds: string[] }>(await tool(key, "save_drafts", { inboxId, version: 0, looks: [look(), look({ title: "2 件目" })] }));
    await json("POST", `/api/drafts/${saved.draftIds[0]}/confirm`);
    const entry = await inboxEntry(inboxId);
    const confirmed = await tool(key, "save_drafts", { inboxId, version: entry?.version ?? 0, looks: [look()] });
    expect(confirmed.isError).toBe(true);
    expect(textOf(confirmed)).toContain("登録済み");

    const discarded = await uploadInbox();
    await json("POST", `/api/inbox/${discarded}/discard`);
    expect((await tool(key, "save_drafts", { inboxId: discarded, version: 1, looks: [look()] })).isError).toBe(true);
    expect((await tool(key, "save_drafts", { inboxId: "no-such", version: 0, looks: [look()] })).isError).toBe(true);
  });

  it("存在しないアイテムの ID と、取り込んでいない商品画像のキーは拒否する", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const missingItem = await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ items: [{ existingItemId: "no-such-item" }] })] });
    expect(missingItem.isError).toBe(true);
    expect(textOf(missingItem)).toContain("no-such-item");
    const missingImage = await tool(key, "save_drafts", {
      inboxId, version: 0,
      looks: [look({ items: [{ category: "tops", name: "ニット", imageKey: "items/00000000-0000-0000-0000-000000000000" }] })],
    });
    expect(missingImage.isError).toBe(true);
    expect(textOf(missingImage)).toContain("取り込まれていない");
    expect(await count("drafts")).toBe(0);
  });
});

describe("get_inbox_image と短時間 URL", () => {
  it("画像（image content）・短時間 URL・更新番号・幅と高さを返し、URL から画像を取得できる", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const result = await tool(key, "get_inbox_image", { inboxId });
    const data = dataOf<{ version: number; width: number; height: number; imageUrl: string; imageIncluded: boolean }>(result);
    expect(data).toMatchObject({ version: 0, width: 1080, height: 1920, imageIncluded: true });
    const image = result.content.find((c) => c.type === "image");
    expect(image).toMatchObject({ type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...PNG)) });

    const url = new URL(data.imageUrl);
    expect(url.pathname).toBe(`/shared/images/${inboxId}`);
    const fetched = await SELF.fetch(url.href);
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(PNG);
  });

  it("期限の切れた URL・署名を書き換えた URL・別の ID に付け替えた URL・署名の無い URL を 403 で拒否する", async () => {
    const inboxId = await uploadInbox();
    const other = await uploadInbox();
    const now = Math.floor(Date.now() / 1000);
    const urlFor = async (id: string, exp: number, sig?: string) =>
      `${BASE}/shared/images/${id}?exp=${exp}&sig=${sig ?? (await signSharedImage(TEST_SECRET, id, exp))}`;

    // 正しい URL は通る
    expect((await SELF.fetch(await urlFor(inboxId, now + 60))).status).toBe(200);
    // 期限切れ
    expect((await SELF.fetch(await urlFor(inboxId, now - 1))).status).toBe(403);
    // 有効期間（5 分）より先の期限は、署名が正しくても通さない
    expect((await SELF.fetch(await urlFor(inboxId, now + SHARED_URL_TTL_SECONDS + 120))).status).toBe(403);
    // 署名の書き換え
    const sig = await signSharedImage(TEST_SECRET, inboxId, now + 60);
    const tampered = `${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`;
    expect((await SELF.fetch(await urlFor(inboxId, now + 60, tampered))).status).toBe(403);
    // 期限の書き換え（署名はそのまま）
    expect((await SELF.fetch(`${BASE}/shared/images/${inboxId}?exp=${now + 120}&sig=${sig}`)).status).toBe(403);
    // 別の ID に付け替え
    expect((await SELF.fetch(`${BASE}/shared/images/${other}?exp=${now + 60}&sig=${sig}`)).status).toBe(403);
    // 別の鍵で署名
    const foreign = await signSharedImage("another-secret-another-secret-another-secret", inboxId, now + 60);
    expect((await SELF.fetch(await urlFor(inboxId, now + 60, foreign))).status).toBe(403);
    // 署名・期限が無い
    expect((await SELF.fetch(`${BASE}/shared/images/${inboxId}`)).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/shared/images/${inboxId}?exp=abc&sig=${sig}`)).status).toBe(403);
  });

  it("破棄した未整理の短時間 URL は画像を返さない", async () => {
    const inboxId = await uploadInbox();
    const exp = Math.floor(Date.now() / 1000) + 60;
    const url = `${BASE}/shared/images/${inboxId}?exp=${exp}&sig=${await signSharedImage(TEST_SECRET, inboxId, exp)}`;
    await json("POST", `/api/inbox/${inboxId}/discard`);
    expect((await SELF.fetch(url)).status).toBe(404);
  });

  it("鍵が設定されていないときは URL を発行せず、画像だけを返す。鍵が短いときも同じ", async () => {
    const inboxId = await uploadInbox();
    for (const secret of [undefined, "too-short"]) {
      const result = await callTool(TOOLS, "get_inbox_image", { inboxId }, { env: { ...env, IMAGE_URL_SECRET: secret } as Env, origin: BASE });
      const data = dataOf<{ imageUrl: string | null; note: string }>(result as ToolResult);
      expect(data.imageUrl).toBeNull();
      expect(data.note).toContain("発行していない");
      expect(result.content.some((c) => c.type === "image")).toBe(true);
    }
  });

  it("2MB を超える画像は image content を付けず、URL とその旨の文だけを返す", async () => {
    const key = await apiKey();
    const inboxId = crypto.randomUUID();
    const imageKey = `inbox/${crypto.randomUUID()}`;
    const big = new Uint8Array(2 * 1024 * 1024 + 10);
    big.set(JPEG);
    await env.IMAGES.put(imageKey, big, { httpMetadata: { contentType: "image/jpeg" } });
    await env.DB.prepare("INSERT INTO inbox (id, image_key, width, height) VALUES (?1, ?2, 1080, 1920)").bind(inboxId, imageKey).run();
    const result = await tool(key, "get_inbox_image", { inboxId });
    const data = dataOf<{ imageUrl: string; imageIncluded: boolean; note: string }>(result);
    expect(data.imageIncluded).toBe(false);
    expect(data.imageUrl).toContain("/shared/images/");
    expect(data.note).toContain("2MB");
    expect(result.content.some((c) => c.type === "image")).toBe(false);
  });
});

// 取得の関数を差し替える。URL ごとに応答を決め、呼ばれた URL を記録する
function fakeFetcher(routes: Record<string, () => Response>): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  const fetcher = (async (input: string) => {
    calls.push(input);
    const route = routes[input];
    if (!route) throw new Error(`想定していない取得: ${input}`);
    return route();
  }) as Fetcher & { calls: string[] };
  fetcher.calls = calls;
  return fetcher;
}
const imageResponse = (bytes: Uint8Array, type = "image/png", headers: Record<string, string> = {}) =>
  new Response(bytes, { headers: { "Content-Type": type, ...headers } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

describe("商品画像の取り込み", () => {
  it("内部のアドレス・http・IP の直書き・localhost を拒否する（MCP から）", async () => {
    const key = await apiKey();
    const before = await r2Count("items/");
    const urls = [
      "http://shop.example.com/item.png",
      "https://127.0.0.1/item.png",
      "https://10.0.0.1/item.png",
      "https://[::1]/item.png",
      "https://0x7f000001/item.png",
      "https://localhost/item.png",
      "https://api.localhost/item.png",
      "https://printer.local/item.png",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet/item.png",
      "https://shop.example.com:8443/item.png",
      "https://user:pass@shop.example.com/item.png",
      "ftp://shop.example.com/item.png",
      "not a url",
    ];
    for (const url of urls) {
      const result = await tool(key, "import_product_image", { url });
      expect(result.isError, url).toBe(true);
    }
    expect(await count("product_images")).toBe(0);
    expect(await r2Count("items/")).toBe(before);
  });

  it("商品ページの og:image をたどって保存し、同じ URL は再取得せず前の結果を返す", async () => {
    const page = "https://shop.example.com/products/123";
    const html = `<html><head><meta property="og:title" content="ニット"><meta content="/img/123.jpg?w=800&amp;h=800" property="og:image"></head></html>`;
    const fetcher = fakeFetcher({
      [page]: () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
      "https://shop.example.com/img/123.jpg?w=800&h=800": () => redirect("https://cdn.example.net/123.jpg"),
      "https://cdn.example.net/123.jpg": () => imageResponse(JPEG, "image/jpeg"),
    });
    const importer = new ProductImageImporter(env.DB, env.IMAGES, fetcher);
    const first = await importer.import(page, null);
    expect(first).toMatchObject({ reused: false, contentType: "image/jpeg", imageUrl: "https://cdn.example.net/123.jpg", bytes: JPEG.byteLength });
    expect(first.imageKey).toMatch(/^items\/[0-9a-f-]{36}$/);
    const stored = await env.IMAGES.get(first.imageKey);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(JPEG);
    expect(fetcher.calls).toHaveLength(3);

    const second = await importer.import(`${page}#reviews`, null);
    expect(second).toMatchObject({ reused: true, imageKey: first.imageKey });
    expect(fetcher.calls).toHaveLength(3);
    expect(await count("product_images")).toBe(1);
  });

  it("リダイレクトの行き先も検査し、回数に上限を設ける", async () => {
    const start = "https://shop.example.com/a.png";
    const toHttp = new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [start]: () => redirect("http://shop.example.com/a.png") }));
    await expect(toHttp.import(start, null)).rejects.toThrow("https");
    const toInternal = new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [start]: () => redirect("https://169.254.169.254/latest/meta-data") }));
    await expect(toInternal.import(start, null)).rejects.toThrow("IP アドレス");
    const loop = new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [start]: () => redirect(start) }));
    await expect(loop.import(start, null)).rejects.toThrow("リダイレクトが多すぎる");
    // og:image が内部のアドレスを指す場合も取得しない
    const page = "https://shop.example.com/p";
    const ogInternal = new ProductImageImporter(
      env.DB, env.IMAGES,
      fakeFetcher({ [page]: () => new Response('<meta property="og:image" content="https://localhost/x.png">', { headers: { "Content-Type": "text/html" } }) }),
    );
    await expect(ogInternal.import(page, null)).rejects.toThrow("内部向け");
    expect(await count("product_images")).toBe(0);
  });

  it("ユニクロ・GU は商品ページを読まず、商品番号と色の番号から画像の URL を組み立てて取る", async () => {
    const uq = "https://www.uniqlo.com/jp/ja/products/E465193-000/00?colorDisplayCode=06&sizeDisplayCode=004";
    const gu = "https://www.gu-global.com/jp/ja/products/E361310-000/00?colorDisplayCode=07";
    const fetcher = fakeFetcher({
      "https://image.uniqlo.com/UQ/ST3/jp/imagesgoods/465193/item/jpgoods_06_465193_3x4.jpg": () => imageResponse(JPEG, "image/jpeg"),
      "https://image.uniqlo.com/GU/ST3/jp/imagesgoods/361310/item/jpgoods_07_361310_3x4.jpg": () => imageResponse(JPEG, "image/jpeg"),
    });
    const importer = new ProductImageImporter(env.DB, env.IMAGES, fetcher);
    expect(await importer.import(uq, null)).toMatchObject({ imageUrl: "https://image.uniqlo.com/UQ/ST3/jp/imagesgoods/465193/item/jpgoods_06_465193_3x4.jpg" });
    expect(await importer.import(gu, null)).toMatchObject({ imageUrl: "https://image.uniqlo.com/GU/ST3/jp/imagesgoods/361310/item/jpgoods_07_361310_3x4.jpg" });
    // 商品ページそのものは読みにいかない
    expect(fetcher.calls).toHaveLength(2);
  });

  it("商品ページを取れないと分かっているサイトでは、失敗の文に画像の URL を渡す案内を足す", async () => {
    const zozo = "https://zozo.jp/shop/astronomy/goods/105369720/";
    const forbidden = new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [zozo]: () => new Response("", { status: 403 }) }));
    await expect(forbidden.import(zozo, null)).rejects.toThrow("c.imgz.jp");
    // 色の番号が無いユニクロの URL はページを読み、og:image が無ければ色の番号か画像の URL を案内する
    const noColor = "https://www.uniqlo.com/jp/ja/products/E465193-000/00";
    const bare = new ProductImageImporter(
      env.DB, env.IMAGES,
      fakeFetcher({ [noColor]: () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }) }),
    );
    await expect(bare.import(noColor, null)).rejects.toThrow("colorDisplayCode");
    expect(await count("product_images")).toBe(0);
  });

  it("画像の種類と大きさを確かめる（Content-Length が無い場合は読みながら打ち切る）", async () => {
    const url = "https://shop.example.com/x";
    const before = await r2Count("items/");
    const importer = (response: () => Response) => new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [url]: response }));
    await expect(importer(() => imageResponse(new Uint8Array([0x47, 0x49, 0x46]), "image/gif")).import(url, null)).rejects.toThrow("JPEG・PNG・WebP");
    // 画像だと名乗っていても、中身が画像でなければ拒否する
    await expect(importer(() => imageResponse(new TextEncoder().encode("hello"), "image/png")).import(url, null)).rejects.toThrow("中身が画像ではなかった");
    await expect(importer(() => imageResponse(PNG, "image/png", { "Content-Length": String(9 * 1024 * 1024) })).import(url, null)).rejects.toThrow("大きすぎる");
    const huge = () => {
      const chunk = new Uint8Array(1024 * 1024);
      chunk.set(PNG);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 9) return controller.close();
          sent += 1;
          controller.enqueue(chunk);
        },
      });
      return new Response(body, { headers: { "Content-Type": "image/png" } });
    };
    await expect(importer(huge).import(url, null)).rejects.toThrow("大きすぎる");
    await expect(importer(() => new Response("<html></html>", { headers: { "Content-Type": "text/html" } })).import(url, null)).rejects.toThrow("og:image");
    expect(await count("product_images")).toBe(0);
    expect(await r2Count("items/")).toBe(before);
  });

  it("itemId を付けると、画像の無いアイテムにだけ付ける", async () => {
    const withoutImage = await idOf(await json("POST", "/api/items", { category: "tops", name: "ニット" }));
    const withImage = await idOf(await json("POST", "/api/items", { category: "pants", name: "デニム" }));
    const form = new FormData();
    form.set("image", new File([PNG], "x.png", { type: "image/png" }));
    await SELF.fetch(`${BASE}/api/items/${withImage}/image`, { method: "PUT", body: form });
    const before = ((await (await json("GET", `/api/items/${withImage}`)).json()) as ItemDetail).imageUrl;

    const url = "https://shop.example.com/knit.png";
    const importer = new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [url]: () => imageResponse(PNG) }));
    const attached = await importer.import(url, withoutImage);
    expect(attached.itemImage).toBe("attached");
    expect(((await (await json("GET", `/api/items/${withoutImage}`)).json()) as ItemDetail).imageUrl).toBe(`/img/${attached.imageKey}`);
    expect((await importer.import(url, withoutImage)).itemImage).toBe("already");
    expect((await importer.import(url, withImage)).itemImage).toBe("kept");
    expect(((await (await json("GET", `/api/items/${withImage}`)).json()) as ItemDetail).imageUrl).toBe(before);
    await expect(importer.import(url, "no-such-item")).rejects.toThrow("アイテムが見つからない");

    // アイテムの画像を置き換えても、取り込んだ商品画像そのものは消さない（同じ URL の結果として使い続けるため）
    const replace = new FormData();
    replace.set("image", new File([PNG], "y.png", { type: "image/png" }));
    await SELF.fetch(`${BASE}/api/items/${withoutImage}/image`, { method: "PUT", body: replace });
    expect(await env.IMAGES.head(attached.imageKey)).not.toBeNull();
  });

  it("save_drafts の新しいアイテムに付けたキーが、確定のときにアイテムの画像になる", async () => {
    const key = await apiKey();
    const url = "https://shop.example.com/knit.png";
    const imported = await new ProductImageImporter(env.DB, env.IMAGES, fakeFetcher({ [url]: () => imageResponse(PNG) })).import(url, null);
    // MCP から同じ URL を渡すと、外へ取りに行かずに前の結果を返す
    const viaTool = dataOf<{ imageKey: string; reused: boolean }>(await tool(key, "import_product_image", { url }));
    expect(viaTool).toMatchObject({ imageKey: imported.imageKey, reused: true });

    const inboxId = await uploadInbox();
    const saved = dataOf<{ draftIds: string[] }>(
      await tool(key, "save_drafts", {
        inboxId, version: 0,
        looks: [look({ items: [{ category: "tops", brand: "GU", name: "ケーブルニット", color: "ネイビー", imageKey: imported.imageKey, crop: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } }] })],
      }),
    );
    const { lookId } = (await (await json("POST", `/api/drafts/${saved.draftIds[0]}/confirm`)).json()) as { lookId: string };
    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect(detail.slots[0]?.item).toMatchObject({ imageUrl: `/img/${imported.imageKey}`, crop: null });
  });
});

describe("search_items と search_looks", () => {
  it("ブランド・名前の一部・種類・所有で探し、上限を超えたらその旨を返す", async () => {
    const key = await apiKey();
    await json("POST", "/api/items", { category: "tops", brand: "UNIQLO", name: "エクストラファインメリノ", color: "黒", owned: true });
    await json("POST", "/api/items", { category: "tops", brand: "GU", name: "ケーブルニット", color: "ネイビー" });
    await json("POST", "/api/items", { category: "pants", brand: "GU", name: "100%コットン_ワイド", color: "グレー" });

    let data = dataOf<{ total: number; truncated: boolean; items: { name: string }[] }>(await tool(key, "search_items", { brand: "gu" }));
    expect(data.total).toBe(2);
    data = dataOf(await tool(key, "search_items", { brand: "GU", category: "tops" }));
    expect(data.items.map((i) => i.name)).toEqual(["ケーブルニット"]);
    data = dataOf(await tool(key, "search_items", { owned: true }));
    expect(data.items.map((i) => i.name)).toEqual(["エクストラファインメリノ"]);
    // % と _ は、そのままの文字として探す
    data = dataOf(await tool(key, "search_items", { name: "0%コ" }));
    expect(data.items.map((i) => i.name)).toEqual(["100%コットン_ワイド"]);
    data = dataOf(await tool(key, "search_items", { name: "%" }));
    expect(data.total).toBe(1);
    data = dataOf(await tool(key, "search_items", { limit: 2 }));
    expect(data).toMatchObject({ total: 3, truncated: true });
    expect(data.items).toHaveLength(2);
  });

  it("季節と揃い具合で探し、枠（お手本・所有・代用）を含める", async () => {
    const key = await apiKey();
    const lookId = await confirmFirstDraft(
      await uploadInbox(),
      look({ title: "冬のニット", items: [{ category: "tops", brand: "GU", name: "ケーブルニット", color: "ネイビー" }, { category: "pants", name: "デニム" }] }),
    );
    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    await json("PUT", `/api/items/${detail.slots[0]?.item.id}/owned`, { owned: true });

    const oneLeft = dataOf<{ total: number; summary: string; looks: { title: string; remainingSlots: number; items: { model: { owned: boolean }; filled: boolean }[] }[] }>(
      await tool(key, "search_looks", { season: "winter", filter: "oneLeft" }),
    );
    expect(oneLeft.total).toBe(1);
    expect(oneLeft.summary).toContain("冬・あと1点");
    expect(oneLeft.looks[0]).toMatchObject({ title: "冬のニット", remainingSlots: 1 });
    expect(oneLeft.looks[0]?.items.map((i) => [i.model.owned, i.filled])).toEqual([[true, true], [false, false]]);
    expect(dataOf<{ total: number }>(await tool(key, "search_looks", { season: "summer" })).total).toBe(0);
    expect(dataOf<{ total: number }>(await tool(key, "search_looks", { filter: "complete" })).total).toBe(0);
    expect(dataOf<{ total: number }>(await tool(key, "search_looks", { title: "ニット" })).total).toBe(1);
  });
});

describe("タグ（登録案とツール）", () => {
  it("登録案のタグが、確定したコーデに引き継がれる", async () => {
    const lookId = await confirmFirstDraft(await uploadInbox(), look({ tags: ["セットアップ", " ｾｯﾄｱｯﾌﾟ", "デート "] }));
    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect(detail.tags).toEqual(["セットアップ", "デート"]);
  });

  it("タグの無い古い登録案も読め、そのまま確定できる（タグ無し）", async () => {
    const inboxId = await uploadInbox();
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, look()));
    // タグを持つ前の形で保存してある登録案にする
    const { tags: _tags, ...legacy } = JSON.parse(
      (await env.DB.prepare("SELECT payload FROM drafts WHERE id = ?1").bind(draftId).first<{ payload: string }>())?.payload ?? "{}",
    ) as LookDraftPayload;
    await env.DB.prepare("UPDATE drafts SET payload = ?2 WHERE id = ?1").bind(draftId, JSON.stringify(legacy)).run();
    expect(((await inboxEntry(inboxId))?.drafts[0]?.payload as LookDraftPayload | undefined)?.tags).toEqual([]);
    const res = await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(res.status).toBe(200);
    const { lookId } = (await res.json()) as { lookId: string };
    expect(((await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail).tags).toEqual([]);
  });

  it("save_drafts でタグを受け取り、確定したコーデに引き継がれる。上限を超えるタグは理由つきで拒否する", async () => {
    const key = await apiKey();
    const inboxId = await uploadInbox();
    const tooMany = await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })] });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toContain("10 個まで");
    const tooLong = await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ tags: ["あ".repeat(21)] })] });
    expect(tooLong.isError).toBe(true);
    expect(textOf(tooLong)).toContain("20 文字まで");

    const saved = dataOf<{ draftIds: string[] }>(await tool(key, "save_drafts", { inboxId, version: 0, looks: [look({ tags: ["デート", "でーと", "DATE", "date"] })] }));
    expect(((await inboxEntry(inboxId))?.drafts[0]?.payload as LookDraftPayload | undefined)?.tags).toEqual(["デート", "でーと", "DATE"]);
    const res = await json("POST", `/api/drafts/${saved.draftIds[0]}/confirm`);
    const { lookId } = (await res.json()) as { lookId: string };
    expect(((await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail).tags).toEqual(["デート", "でーと", "DATE"]);
  });

  it("search_looks は各コーデのタグを返し、タグで絞り込める", async () => {
    const key = await apiKey();
    await confirmFirstDraft(await uploadInbox(), look({ title: "セットアップの日", tags: ["セットアップ", "デート"] }));
    await confirmFirstDraft(await uploadInbox(), look({ title: "普段", tags: ["通勤"] }));
    await confirmFirstDraft(await uploadInbox(), look({ title: "夏のセットアップ", seasons: ["summer"], tags: ["セットアップ"] }));

    type Found = { total: number; summary: string; looks: { title: string; tags: string[] }[] };
    const all = dataOf<Found>(await tool(key, "search_looks", {}));
    expect(all.looks.find((l) => l.title === "セットアップの日")?.tags).toEqual(["セットアップ", "デート"]);
    const setup = dataOf<Found>(await tool(key, "search_looks", { tag: "ｾｯﾄｱｯﾌﾟ" }));
    expect(setup.total).toBe(2);
    expect(setup.summary).toContain("タグ「ｾｯﾄｱｯﾌﾟ」");
    const winterSetup = dataOf<Found>(await tool(key, "search_looks", { tag: "セットアップ", season: "winter" }));
    expect(winterSetup.looks.map((l) => l.title)).toEqual(["セットアップの日"]);
    expect(dataOf<Found>(await tool(key, "search_looks", { tag: "無いタグ" })).total).toBe(0);
  });

  it("ツールの説明に、タグが何かを書いてある", async () => {
    const save = TOOLS.find((t) => t.name === "save_drafts");
    const search = TOOLS.find((t) => t.name === "search_looks");
    for (const t of [save, search]) expect(t?.description).toContain("アルバム分け");
    expect(JSON.stringify(save?.inputSchema)).toContain("tags");
    expect(Object.keys(search?.inputSchema.properties ?? {})).toContain("tag");
  });
});

describe("画面用の API", () => {
  it("一覧のアイテムの API で、登録案の中の登録済みアイテムの名前を引ける", async () => {
    const itemId = await idOf(await json("POST", "/api/items", { category: "shoes", brand: "New Balance", name: "1906R", color: "シルバー" }));
    const inboxId = await uploadInbox();
    await json("POST", `/api/inbox/${inboxId}/drafts`, look({ items: [{ existingItemId: itemId }] }));
    const { items } = (await (await json("GET", "/api/items")).json()) as ItemsResponse;
    const entry = await inboxEntry(inboxId);
    const ref = entry?.drafts[0]?.payload.items[0];
    expect(ref && "existingItemId" in ref ? items.find((i) => i.id === ref.existingItemId)?.name : null).toBe("1906R");
  });
});

describe("同じ投稿の 2 枚をまとめる（save_drafts の infoInboxId）", () => {
  it("全画面の 1 枚に保存し、アカウント名の写った 1 枚をまとめる。まとめた 1 枚は一覧から消え、AI の登録案は破棄される", async () => {
    const key = await apiKey();
    const clean = await uploadInbox();
    const info = await uploadInbox();
    // AI が先に、情報用の 1 枚にも登録案を作っていた
    dataOf(await tool(key, "save_drafts", { inboxId: info, version: 0, looks: [look({ title: "画面のまま" })] }));

    const saved = await tool(key, "save_drafts", { inboxId: clean, version: 0, looks: [look({ sourceAccount: "sample_style_e" })], infoInboxId: info });
    expect(saved.isError).toBeFalsy();
    const listed = dataOf<{ inbox: { id: string; infoInboxIds: string[] }[]; counts: { waiting: number; drafted: number } }>(await tool(key, "list_inbox", {}));
    expect(listed.inbox.map((entry) => entry.id)).toEqual([clean]);
    expect(listed.inbox[0]?.infoInboxIds).toEqual([info]);
    expect(listed.counts).toMatchObject({ waiting: 0, drafted: 1 });
    expect(await count("drafts WHERE inbox_id = ?1 AND status = 'open'", info)).toBe(0);

    const entry = await inboxEntry(clean);
    expect(entry?.infoShots.map((shot) => shot.id)).toEqual([info]);
    expect(await inboxEntry(info)).toBeUndefined();

    // 同じ内容でもう一度呼んでも変わらない
    const again = dataOf<{ unchanged: boolean }>(
      await tool(key, "save_drafts", { inboxId: clean, version: entry?.version ?? 0, looks: [look({ sourceAccount: "sample_style_e" })], infoInboxId: info }),
    );
    expect(again.unchanged).toBe(true);
    // まとめた 1 枚には保存できない
    expect(textOf(await tool(key, "save_drafts", { inboxId: info, version: 2, looks: [look()] }))).toContain("まとめてある");
  });

  it("まとめられない 1 枚は断り、何も変えない", async () => {
    const key = await apiKey();
    const main = await uploadInbox();
    const other = await uploadInbox();
    expect(textOf(await tool(key, "save_drafts", { inboxId: main, version: 0, looks: [look()], infoInboxId: main }))).toContain("別の未整理");
    expect((await tool(key, "save_drafts", { inboxId: main, version: 0, looks: [look()], infoInboxId: "no-such" })).isError).toBe(true);

    // 本人が直した登録案のある 1 枚
    await json("POST", `/api/inbox/${other}/drafts`, look());
    expect(textOf(await tool(key, "save_drafts", { inboxId: main, version: 0, looks: [look()], infoInboxId: other }))).toContain("本人が修正");
    // 別の未整理にまとめてある 1 枚
    const third = await uploadInbox();
    const fourth = await uploadInbox();
    dataOf(await tool(key, "save_drafts", { inboxId: third, version: 0, looks: [look()], infoInboxId: fourth }));
    expect(textOf(await tool(key, "save_drafts", { inboxId: main, version: 0, looks: [look()], infoInboxId: fourth }))).toContain("すでに別の未整理");
    // ほかの 1 枚がまとめてある未整理は、情報用にしない（2 段にしない）
    expect(textOf(await tool(key, "save_drafts", { inboxId: main, version: 0, looks: [look()], infoInboxId: third }))).toContain("ほかの 1 枚");
    expect(await count("drafts WHERE inbox_id = ?1", main)).toBe(0);
  });

  it("「分ける」で別の未整理に戻し、写真の未整理を破棄すると、まとめた 1 枚も一緒に破棄する", async () => {
    const key = await apiKey();
    const clean = await uploadInbox();
    const info = await uploadInbox();
    dataOf(await tool(key, "save_drafts", { inboxId: clean, version: 0, looks: [look()], infoInboxId: info }));

    expect((await json("POST", `/api/inbox/${info}/separate`)).status).toBe(200);
    expect((await inboxEntry(info))?.status).toBe("waiting");
    expect((await inboxEntry(clean))?.infoShots).toEqual([]);

    // まとめ直してから、写真の未整理を破棄する
    const version = (await inboxEntry(clean))?.version ?? 0;
    dataOf(await tool(key, "save_drafts", { inboxId: clean, version, looks: [look()], infoInboxId: info }));
    const before = await r2Count("inbox/");
    expect((await json("POST", `/api/inbox/${clean}/discard`)).status).toBe(200);
    expect(await count("inbox WHERE id IN (?1, ?2) AND status = 'discarded' AND image_key IS NULL", clean, info)).toBe(2);
    expect(await r2Count("inbox/")).toBe(before - 2);
  });
});
