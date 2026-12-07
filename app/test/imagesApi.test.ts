import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type LookDraftPayload, type InboxEntry, type ItemDetail, LIMITS, type LookDetail, type LooksResponse, type WornPhoto } from "../src/shared/domain";

const BASE = "http://localhost";
// 1x1 の PNG（透明を含む画像として扱う）
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const getJson = async <T>(path: string): Promise<T> => (await (await json("GET", path)).json()) as T;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
const keysUnder = async (prefix: string) => (await env.IMAGES.list({ prefix: `${prefix}/` })).objects.map((o) => o.key);
const keyOf = (url: string | null) => (url ?? "").replace(/^\/img\//, "");

function sendFile(method: "PUT" | "POST", path: string, file: File | null, extra: Record<string, string> = {}): Promise<Response> {
  const form = new FormData();
  if (file) form.set("image", file);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return SELF.fetch(`${BASE}${path}`, { method, body: form });
}
const png = () => new File([PNG], "cut.png", { type: "image/png" });
const jpeg = () => new File([JPEG], "photo.jpg", { type: "image/jpeg" });

async function createItem(over: Record<string, unknown> = {}): Promise<string> {
  const res = await json("POST", "/api/items", { category: "tops", name: "ニット", ...over });
  expect(res.status).toBe(201);
  return idOf(res);
}
async function createLook(itemIds: string[]): Promise<string> {
  const res = await json("POST", "/api/looks", { title: "コーデ", seasons: ["winter"], itemIds });
  expect(res.status).toBe(201);
  return idOf(res);
}
async function uploadInbox(): Promise<string> {
  const form = new FormData();
  form.set("image", png());
  form.set("width", "100");
  form.set("height", "200");
  const res = await SELF.fetch(`${BASE}/api/inbox`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return idOf(res);
}
const draftPayload = (over: Partial<LookDraftPayload> = {}): LookDraftPayload => ({
  title: "お手本",
  seasons: ["winter"],
  crop: { x: 0, y: 0, w: 1, h: 1 },
  items: [{ category: "tops", name: "ニット", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }],
  ...over,
});
async function lookFromDraft(): Promise<{ inboxId: string; draftId: string; lookId: string }> {
  const inboxId = await uploadInbox();
  const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draftPayload()));
  const { lookId } = (await (await json("POST", `/api/drafts/${draftId}/confirm`)).json()) as { lookId: string };
  return { inboxId, draftId, lookId };
}

// R2 はテストどうしで共有されるので、毎回空にする
beforeEach(async () => {
  const { objects } = await env.IMAGES.list();
  if (objects.length) await env.IMAGES.delete(objects.map((o) => o.key));
});

describe("アイテムの写真", () => {
  it("PNG を透明のまま（種類も中身もそのまま）保存し、置き換えると古い画像を消す", async () => {
    const id = await createItem();
    const res = await sendFile("PUT", `/api/items/${id}/image`, png());
    expect(res.status).toBe(200);
    const { imageUrl } = (await res.json()) as { imageUrl: string };
    expect(imageUrl).toMatch(/^\/img\/items\/[0-9a-f-]{36}$/);
    const image = await SELF.fetch(`${BASE}${imageUrl}`);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);
    expect((await getJson<ItemDetail>(`/api/items/${id}`)).imageUrl).toBe(imageUrl);

    const replaced = (await (await sendFile("PUT", `/api/items/${id}/image`, jpeg())).json()) as { imageUrl: string };
    expect(await keysUnder("items")).toEqual([keyOf(replaced.imageUrl)]);

    expect((await json("DELETE", `/api/items/${id}/image`)).status).toBe(200);
    expect(await keysUnder("items")).toEqual([]);
    expect((await getJson<ItemDetail>(`/api/items/${id}`)).imageUrl).toBeNull();
  });

  it("不正な画像を拒否し、画像を残さない", async () => {
    const id = await createItem();
    const cases: [File | null, number, string][] = [
      [null, 400, "画像を選ぶ"],
      [new File(["x"], "a.txt", { type: "text/plain" }), 415, "JPEG・PNG・WebP"],
      [new File([], "a.png", { type: "image/png" }), 400, "画像が空"],
      [new File([new Uint8Array(LIMITS.uploadBytes + 1)], "big.png", { type: "image/png" }), 413, "8MB まで"],
    ];
    for (const [file, status, message] of cases) {
      const res = await sendFile("PUT", `/api/items/${id}/image`, file);
      expect(res.status).toBe(status);
      expect(await errorOf(res)).toContain(message);
    }
    expect((await sendFile("PUT", "/api/items/no-such/image", png())).status).toBe(404);
    expect((await json("DELETE", "/api/items/no-such/image")).status).toBe(404);
    expect(await keysUnder("items")).toEqual([]);
  });

  it("アイテムを削除すると写真も消える", async () => {
    const id = await createItem();
    await sendFile("PUT", `/api/items/${id}/image`, png());
    expect(await keysUnder("items")).toHaveLength(1);
    expect((await json("DELETE", `/api/items/${id}`)).status).toBe(200);
    expect(await keysUnder("items")).toEqual([]);
  });

  it("コーデから外してアイテムも消えたときは写真も消え、アイテムが残るときは写真も残る", async () => {
    const gone = await createItem({ name: "補ったニット" });
    const kept = await createItem({ category: "pants", name: "持っているデニム", owned: true });
    const other = await createItem({ category: "shoes", name: "靴" });
    await sendFile("PUT", `/api/items/${gone}/image`, png());
    await sendFile("PUT", `/api/items/${kept}/image`, png());
    const lookId = await createLook([gone, kept, other]);
    const slots = (await getJson<LookDetail>(`/api/looks/${lookId}`)).slots;
    const slotOf = (itemId: string) => slots.find((s) => s.item.id === itemId)?.id ?? "";
    const keptKey = keyOf((await getJson<ItemDetail>(`/api/items/${kept}`)).imageUrl);

    expect((await json("DELETE", `/api/slots/${slotOf(gone)}`)).status).toBe(200);
    expect(await keysUnder("items")).toEqual([keptKey]);
    expect((await json("DELETE", `/api/slots/${slotOf(kept)}`)).status).toBe(200);
    expect(await keysUnder("items")).toEqual([keptKey]);
  });

  it("登録案から作ったアイテムが指す未整理のスクショは、写真を外しても置き換えても消さない", async () => {
    const { lookId } = await lookFromDraft();
    const item = (await getJson<LookDetail>(`/api/looks/${lookId}`)).slots[0]?.item;
    expect(item?.imageUrl).toMatch(/^\/img\/inbox\//);
    expect(item?.crop).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });
    const res = await sendFile("PUT", `/api/items/${item?.id}/image`, png());
    expect(res.status).toBe(200);
    // 自分の写真になったので、切り抜き範囲は外れる
    expect((await getJson<ItemDetail>(`/api/items/${item?.id}`)).crop).toBeNull();
    expect(await keysUnder("inbox")).toHaveLength(1);
  });
});

describe("コーデの写真と切り抜き範囲", () => {
  it("「自分で組む」コーデに写真を付けると looks/ に保存し、切り抜き範囲を直せる", async () => {
    const lookId = await createLook([await createItem()]);
    // 写真が無いうちは切り抜き範囲を設定できない
    const noImage = await json("PUT", `/api/looks/${lookId}/crop`, { x: 0, y: 0, w: 1, h: 1 });
    expect(noImage.status).toBe(409);
    expect(await errorOf(noImage)).toContain("写真の無いコーデ");

    const res = await sendFile("PUT", `/api/looks/${lookId}/image`, jpeg());
    expect(res.status).toBe(200);
    const { imageUrl } = (await res.json()) as { imageUrl: string };
    expect(imageUrl).toMatch(/^\/img\/looks\/[0-9a-f-]{36}$/);

    expect((await json("PUT", `/api/looks/${lookId}/crop`, { x: 0.1, y: 0.2, w: 0.5, h: 0.6 })).status).toBe(200);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).crop).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.6 });
    const outside = await json("PUT", `/api/looks/${lookId}/crop`, { x: 0.6, y: 0, w: 0.5, h: 1 });
    expect(outside.status).toBe(400);
    expect(await errorOf(outside)).toContain("はみ出している");
    expect((await json("PUT", `/api/looks/${lookId}/crop`, { x: 0, y: 0, w: 0, h: 1 })).status).toBe(400);
    expect((await json("PUT", "/api/looks/no-such/crop", { x: 0, y: 0, w: 1, h: 1 })).status).toBe(404);

    // 置き換えると古い写真を消し、切り抜き範囲は全体に戻る
    await sendFile("PUT", `/api/looks/${lookId}/image`, png());
    expect(await keysUnder("looks")).toHaveLength(1);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).crop).toEqual({ x: 0, y: 0, w: 1, h: 1 });

    expect((await json("DELETE", `/api/looks/${lookId}/image`)).status).toBe(200);
    expect(await keysUnder("looks")).toEqual([]);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).imageUrl).toBeNull();
  });

  it("写真の保存で行を書き換えられなければ、保存した画像を消す", async () => {
    expect((await sendFile("PUT", "/api/looks/no-such/image", png())).status).toBe(404);
    expect(await keysUnder("looks")).toEqual([]);
  });
});

describe("着た写真", () => {
  it("追加・一覧・削除ができ、削除で画像も消える", async () => {
    const lookId = await createLook([await createItem()]);
    const a = await sendFile("POST", `/api/looks/${lookId}/worn`, jpeg(), { wornOn: "2026-12-01" });
    expect(a.status).toBe(201);
    const aId = await idOf(a);
    const b = await idOf(await sendFile("POST", `/api/looks/${lookId}/worn`, png(), { wornOn: "2026-12-05" }));
    await sendFile("POST", `/api/looks/${lookId}/worn`, png());

    const detail = await getJson<LookDetail>(`/api/looks/${lookId}`);
    // 着た日の新しい順、日付の無いものは後ろ
    expect(detail.wornPhotos.map((p) => p.wornOn)).toEqual(["2026-12-05", "2026-12-01", null]);
    expect(detail.wornPhotos[0]?.id).toBe(b);
    expect(detail.wornPhotos[0]?.imageUrl).toMatch(/^\/img\/worn\//);
    const listed = await getJson<{ photos: WornPhoto[] }>(`/api/looks/${lookId}/worn`);
    expect(listed.photos.map((p) => p.id)).toEqual(detail.wornPhotos.map((p) => p.id));
    expect(await keysUnder("worn")).toHaveLength(3);

    expect((await json("DELETE", `/api/looks/${lookId}/worn/${aId}`)).status).toBe(200);
    expect(await keysUnder("worn")).toHaveLength(2);
    expect((await json("DELETE", `/api/looks/${lookId}/worn/${aId}`)).status).toBe(404);
    expect((await json("GET", "/api/looks/no-such/worn")).status).toBe(404);
  });

  it("不正な日付・存在しないコーデ・不正な画像を拒否し、画像を残さない", async () => {
    const lookId = await createLook([await createItem()]);
    for (const wornOn of ["2026/12/01", "2026-13-01", "2026-02-30", "きのう"]) {
      const res = await sendFile("POST", `/api/looks/${lookId}/worn`, png(), { wornOn });
      expect(res.status, wornOn).toBe(400);
      expect(await errorOf(res)).toContain("YYYY-MM-DD");
    }
    expect((await sendFile("POST", "/api/looks/no-such/worn", png())).status).toBe(404);
    expect((await sendFile("POST", `/api/looks/${lookId}/worn`, new File(["x"], "a.gif", { type: "image/gif" }))).status).toBe(415);
    expect(await count("worn_photos")).toBe(0);
    expect(await keysUnder("worn")).toEqual([]);
  });

  it("行の作成に失敗したら、保存した画像を消す", async () => {
    const lookId = await createLook([await createItem()]);
    await env.DB.prepare("CREATE TRIGGER fail_for_test BEFORE INSERT ON worn_photos BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END").run();
    try {
      expect((await sendFile("POST", `/api/looks/${lookId}/worn`, png())).status).toBe(500);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_for_test").run();
    }
    expect(await keysUnder("worn")).toEqual([]);
  });

  it("コーデを削除すると、着た写真とコーデの写真の画像も消える", async () => {
    const lookId = await createLook([await createItem()]);
    await sendFile("PUT", `/api/looks/${lookId}/image`, png());
    await sendFile("POST", `/api/looks/${lookId}/worn`, png());
    expect((await json("DELETE", `/api/looks/${lookId}`)).status).toBe(200);
    expect(await keysUnder("worn")).toEqual([]);
    expect(await keysUnder("looks")).toEqual([]);
    expect(await count("worn_photos")).toBe(0);
  });
});

describe("登録案から作ったコーデの削除", () => {
  it("元の登録案を破棄にし、未整理は読み取り待ちに戻る。未整理のスクショは消さない", async () => {
    const { draftId, lookId } = await lookFromDraft();
    await sendFile("POST", `/api/looks/${lookId}/worn`, png());
    expect((await json("DELETE", `/api/looks/${lookId}`)).status).toBe(200);

    const draft = await env.DB.prepare("SELECT status FROM drafts WHERE id = ?1").bind(draftId).first<{ status: string }>();
    expect(draft?.status).toBe("discarded");
    const { inbox } = await getJson<{ inbox: InboxEntry[] }>("/api/inbox");
    // 破棄した登録案は一覧に出ないので、「この内容で登録」も出ない
    expect(inbox[0]).toMatchObject({ status: "waiting", drafts: [] });
    expect(await keysUnder("inbox")).toHaveLength(1);
    expect(await keysUnder("worn")).toEqual([]);
    // 破棄した登録案は確定できない
    expect((await json("POST", `/api/drafts/${draftId}/confirm`)).status).toBe(409);
  });

  it("同じ未整理に確定済みの登録案が残っていれば「登録済み」、未確定が残っていれば「登録案あり」", async () => {
    const inboxId = await uploadInbox();
    const a = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draftPayload({ title: "A" })));
    const b = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draftPayload({ title: "B" })));
    const c = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draftPayload({ title: "C" })));
    const lookA = ((await (await json("POST", `/api/drafts/${a}/confirm`)).json()) as { lookId: string }).lookId;
    await json("POST", `/api/drafts/${b}/confirm`);
    await json("DELETE", `/api/looks/${lookA}`);
    // C が未確定で残っている
    expect((await getJson<{ inbox: InboxEntry[] }>("/api/inbox")).inbox[0]?.status).toBe("drafted");
    await json("POST", `/api/drafts/${c}/confirm`);
    expect((await getJson<{ inbox: InboxEntry[] }>("/api/inbox")).inbox[0]?.status).toBe("registered");
  });
});

describe("登録案で同じアイテムを 2 回指す", () => {
  it("作成と修正のどちらでも 400 にする", async () => {
    const knit = await createItem();
    const inboxId = await uploadInbox();
    const dup = draftPayload({ items: [{ existingItemId: knit }, { category: "pants", name: "デニム" }, { existingItemId: knit }] });
    const created = await json("POST", `/api/inbox/${inboxId}/drafts`, dup);
    expect(created.status).toBe(400);
    expect(await errorOf(created)).toContain("同じアイテムを 1 つのコーデに 2 回入れられない");

    const draftId = await idOf(await json("POST", `/api/inbox/${inboxId}/drafts`, draftPayload({ items: [{ existingItemId: knit }] })));
    expect((await json("PUT", `/api/drafts/${draftId}`, dup)).status).toBe(400);
    expect(await count("drafts")).toBe(1);
  });
});

describe("服を並べた絵の材料", () => {
  it("一覧とアイテムの詳細の各コーデに、枠の順でお手本と代用の種類・画像・切り抜き範囲・所有が付く", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    await sendFile("PUT", `/api/items/${myTop}/image`, png());
    const lookId = await createLook([modelTop, pants]);
    const other = await createLook([pants]);
    const slot = (await getJson<LookDetail>(`/api/looks/${lookId}`)).slots[0];
    await json("PUT", `/api/slots/${slot?.id}/substitute`, { itemId: myTop });

    const { looks } = await getJson<LooksResponse>("/api/looks?season=winter");
    const pieces = looks.find((l) => l.id === lookId)?.pieces;
    expect(pieces).toHaveLength(2);
    expect(pieces?.[0]).toMatchObject({
      item: { id: modelTop, category: "tops", imageUrl: null, crop: null, owned: false },
      substitute: { id: myTop, category: "tops", owned: true },
    });
    expect(pieces?.[0]?.substitute?.imageUrl).toMatch(/^\/img\/items\//);
    expect(pieces?.[1]).toEqual({
      item: { id: pants, category: "pants", brand: null, name: "デニム", imageUrl: null, crop: null, owned: false },
      substitute: null,
      anyOwned: false,
    });
    expect(looks.find((l) => l.id === other)?.pieces.map((p) => p.item.id)).toEqual([pants]);

    const detail = await getJson<ItemDetail>(`/api/items/${pants}`);
    expect(detail.looks.find((l) => l.id === lookId)?.pieces.map((p) => p.item.id)).toEqual([modelTop, pants]);
    expect((await getJson<LookDetail>(`/api/looks/${lookId}`)).pieces).toEqual(pieces);
  });
});
