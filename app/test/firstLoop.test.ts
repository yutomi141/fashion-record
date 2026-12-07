import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { LookDraftPayload, InboxEntry, LookDetail, LooksResponse } from "../src/shared/domain";

const BASE = "http://localhost";
// 1x1 の PNG
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function upload(type = "image/png", bytes: Uint8Array = PNG, size = { width: "923", height: "2000" }): Promise<Response> {
  const form = new FormData();
  form.set("image", new File([bytes], "shot.png", { type }));
  form.set("width", size.width);
  form.set("height", size.height);
  return SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form });
}

const payload = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
  title: "ニット × グレーデニム",
  seasons: ["autumn", "winter"],
  sourceAccount: "sample_style_a",
  crop: { x: 0, y: 0, w: 1, h: 1 },
  items: [
    { category: "tops", brand: "GU", name: "ワイドケーブルクルーネックセーター", color: "ネイビー", size: "XL", price: 2990 },
    { category: "pants", brand: "GU", name: "デニムスーパーワイドカーゴパンツ", color: "グレー", price: 2990 },
  ],
  ...over,
});

const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;

describe("最初の一巡: アップロード → 登録案 → 登録 → 一覧", () => {
  it("一巡が通り、コーデが季節の一覧と詳細に出る", async () => {
    const uploaded = await upload();
    expect(uploaded.status).toBe(201);
    const inboxId = await idOf(uploaded);

    const draftRes = await json("POST", `/api/inbox/${inboxId}/drafts`, payload());
    expect(draftRes.status).toBe(201);
    const draftId = await idOf(draftRes);

    const before = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect(before.inbox[0]).toMatchObject({ id: inboxId, status: "drafted", version: 1 });
    expect(before.inbox[0]?.drafts[0]).toMatchObject({ id: draftId, status: "open", editedByOwner: true });

    const confirmed = await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(confirmed.status).toBe(200);
    const { lookId } = (await confirmed.json()) as { lookId: string };

    const winter = (await (await json("GET", "/api/looks?season=winter")).json()) as LooksResponse;
    expect(winter.looks).toHaveLength(1);
    expect(winter.looks[0]).toMatchObject({ id: lookId, title: "ニット × グレーデニム", total: 2, filled: 0, seasons: ["autumn", "winter"] });
    expect(winter.counts).toEqual({ spring: 0, summer: 0, autumn: 1, winter: 1 });
    const summer = (await (await json("GET", "/api/looks?season=summer")).json()) as LooksResponse;
    expect(summer.looks).toHaveLength(0);

    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect(detail.sourceAccount).toBe("sample_style_a");
    expect(detail.slots.map((s) => s.item.name)).toEqual(["ワイドケーブルクルーネックセーター", "デニムスーパーワイドカーゴパンツ"]);
    expect(detail.slots[0]?.item).toMatchObject({ owned: false, price: 2990, category: "tops" });

    const after = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect(after.inbox[0]).toMatchObject({ status: "registered" });
    expect(after.inbox[0]?.drafts[0]).toMatchObject({ status: "confirmed", lookId });

    // アップロードした画像を取得できる
    const image = await SELF.fetch(`${BASE}${detail.imageUrl}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);
  });

  it("同じ登録案を 2 回確定しても、コーデは 1 件しか作成しない", async () => {
    const inboxId = await idOf(await upload());
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload()));
    const first = (await (await json("POST", `/api/drafts/${draftId}/confirm`)).json()) as { lookId: string };
    const second = await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { lookId: string }).lookId).toBe(first.lookId);
    expect(await count("looks")).toBe(1);
    expect(await count("items")).toBe(2);
    expect(await count("slots")).toBe(2);
  });

  it("ほぼ同時に 2 回確定しても、コーデは 1 件しか作成しない", async () => {
    const inboxId = await idOf(await upload());
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload()));
    const results = await Promise.all([json("POST", `/api/drafts/${draftId}/confirm`), json("POST", `/api/drafts/${draftId}/confirm`)]);
    const ids = await Promise.all(results.map(async (r) => ((await r.json()) as { lookId: string }).lookId));
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(ids[0]).toBe(ids[1]);
    expect(await count("looks")).toBe(1);
    expect(await count("items")).toBe(2);
  });

  it("確定の途中で失敗すると、何も作成しない", async () => {
    const inboxId = await idOf(await upload());
    // 新しいアイテム 1 点と、存在しないアイテムを指す 1 点。枠の作成で失敗する
    const draftId = await idOf(
      await json(
        "POST",
        `/api/inbox/${inboxId}/drafts`,
        payload({ items: [{ category: "tops", name: "新しいニット" }, { existingItemId: "no-such-item" }] }),
      ),
    );
    const res = await json("POST", `/api/drafts/${draftId}/confirm`);
    expect(res.status).toBe(409);
    expect(await count("looks")).toBe(0);
    expect(await count("items")).toBe(0);
    expect(await count("slots")).toBe(0);
    expect(await count("look_seasons")).toBe(0);
    const inbox = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect(inbox.inbox[0]).toMatchObject({ status: "drafted" });
    expect(inbox.inbox[0]?.drafts[0]).toMatchObject({ status: "open", lookId: null });
  });

  it("1 枚に 2 件の登録案があるとき、1 件を確定しても未整理は「登録案あり」のまま", async () => {
    const inboxId = await idOf(await upload());
    const a = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload({ title: "左" })));
    const b = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload({ title: "右" })));
    await json("POST", `/api/drafts/${a}/confirm`);
    let inbox = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect(inbox.inbox[0]?.status).toBe("drafted");
    await json("POST", `/api/drafts/${b}/confirm`);
    inbox = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect(inbox.inbox[0]?.status).toBe("registered");
    expect(await count("looks")).toBe(2);
  });
});

describe("入力の検証", () => {
  it("画像でないファイル・空のファイル・大きさの不正を拒否する", async () => {
    expect((await upload("text/plain")).status).toBe(415);
    expect((await upload("image/png", new Uint8Array())).status).toBe(400);
    expect((await upload("image/png", PNG, { width: "0", height: "10" })).status).toBe(400);
    expect((await upload("image/png", PNG, { width: "abc", height: "10" })).status).toBe(400);
    expect(await count("inbox")).toBe(0);
  });

  it("登録案の不正な内容を、理由つきで拒否する", async () => {
    const inboxId = await idOf(await upload());
    const post = (over: Partial<LookDraftPayload> | Record<string, unknown>) =>
      json("POST", `/api/inbox/${inboxId}/drafts`, { ...payload(), ...over });
    const cases: [Record<string, unknown>, string][] = [
      [{ title: "  " }, "名前を入れる"],
      [{ seasons: [] }, "季節を 1 つ以上選ぶ"],
      [{ items: [] }, "アイテムを 1 つ以上入れる"],
      [{ crop: { x: 0.5, y: 0, w: 0.8, h: 1 } }, "切り抜き範囲が画像からはみ出している"],
    ];
    for (const [over, message] of cases) {
      const res = await post(over);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(message);
    }
    expect((await post({ items: [{ category: "hat", name: "帽子" }] })).status).toBe(400);
    expect((await post({ items: [{ category: "tops", name: "ニット", price: -1 }] })).status).toBe(400);
    expect((await post({ items: [{ category: "tops", name: "ニット", price: 1.5 }] })).status).toBe(400);
    expect((await post({ seasons: ["rainy"] })).status).toBe(400);
    expect((await post({ sourceUrl: "javascript:alert(1)" })).status).toBe(400);
    expect(await count("drafts")).toBe(0);
  });

  it("壊れた JSON・存在しない未整理・存在しない登録案・不正な季節を拒否する", async () => {
    const broken = await SELF.fetch(`${BASE}/api/inbox/x/drafts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect(broken.status).toBe(400);
    expect((await json("POST", "/api/inbox/no-such/drafts", payload())).status).toBe(404);
    expect((await json("POST", "/api/drafts/no-such/confirm")).status).toBe(404);
    expect((await json("GET", "/api/looks/no-such")).status).toBe(404);
    expect((await json("GET", "/api/looks?season=rainy")).status).toBe(400);
  });

  it("サーバーが付けた形以外の画像のキーは 404 にする", async () => {
    expect((await SELF.fetch(`${BASE}/img/inbox/..%2Fsecret`)).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/img/other/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/img/inbox/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
  });

  it("季節は重複を除き、春夏秋冬の順で保存する", async () => {
    const inboxId = await idOf(await upload());
    await json("POST", `/api/inbox/${inboxId}/drafts`, payload({ seasons: ["winter", "spring", "winter", "autumn"] }));
    const inbox = (await (await json("GET", "/api/inbox")).json()) as { inbox: InboxEntry[] };
    expect((inbox.inbox[0]?.drafts[0]?.payload as LookDraftPayload | undefined)?.seasons).toEqual(["spring", "autumn", "winter"]);
  });

  it("本人が登録案を修正でき、確定後は修正できない", async () => {
    const inboxId = await idOf(await upload());
    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, payload()));
    expect((await json("PUT", `/api/drafts/${draftId}`, payload({ title: "直した名前" }))).status).toBe(200);
    const { lookId } = (await (await json("POST", `/api/drafts/${draftId}/confirm`)).json()) as { lookId: string };
    const detail = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect(detail.title).toBe("直した名前");
    expect((await json("PUT", `/api/drafts/${draftId}`, payload())).status).toBe(409);
  });
});
