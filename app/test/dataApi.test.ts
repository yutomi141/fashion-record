import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type DeleteItemResponse,
  type ItemDetail,
  type ItemInput,
  type ItemsResponse,
  LIMITS,
  type LookDetail,
  type LooksResponse,
  type OwnedResponse,
  type RemoveSlotResponse,
  type SlotRemovalPreview,
  type TagsResponse,
} from "../src/shared/domain";

const BASE = "http://localhost";

const json = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const getJson = async <T>(path: string): Promise<T> => (await (await json("GET", path)).json()) as T;
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;

async function createItem(over: Partial<ItemInput> = {}): Promise<string> {
  const res = await json("POST", "/api/items", { category: "tops", name: "ニット", ...over });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
async function createLook(itemIds: string[], over: Record<string, unknown> = {}): Promise<string> {
  const res = await json("POST", "/api/looks", { title: "コーデ", seasons: ["winter"], itemIds, ...over });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
const look = (id: string) => getJson<LookDetail>(`/api/looks/${id}`);
const slotOf = async (lookId: string, itemId: string) => {
  const slot = (await look(lookId)).slots.find((s) => s.item.id === itemId);
  if (!slot) throw new Error("枠が見つからない");
  return slot;
};
const setOwned = (itemId: string, owned: boolean) => json("PUT", `/api/items/${itemId}/owned`, { owned });
const assign = (slotId: string, itemId: string) => json("PUT", `/api/slots/${slotId}/substitute`, { itemId });

describe("コーデの API", () => {
  it("自分で組んだコーデを作成でき、詳細に出どころ・写真の無いコーデとして出る", async () => {
    const knit = await createItem({ name: "ニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const id = await createLook([pants, knit], { title: "自分で組む", seasons: ["winter", "autumn"] });
    const detail = await look(id);
    expect(detail).toMatchObject({ title: "自分で組む", seasons: ["autumn", "winter"], sourceAccount: null, sourceUrl: null, imageUrl: null, total: 2, filled: 0 });
    expect(detail.slots.map((s) => [s.position, s.item.id, s.substitute])).toEqual([[0, pants, null], [1, knit, null]]);
  });

  it("作成の不正な入力を、理由つきで拒否する", async () => {
    const knit = await createItem();
    const cases: [Record<string, unknown>, string][] = [
      [{ title: " " }, "名前を入れる"],
      [{ seasons: [] }, "季節を 1 つ以上選ぶ"],
      [{ itemIds: [] }, "アイテムを 1 つ以上入れる"],
      [{ itemIds: [knit, knit] }, "同じアイテムを 1 つのコーデに 2 回入れられない"],
      [{ itemIds: ["no-such-item"] }, "見つからないものがある"],
      [{ title: "あ".repeat(LIMITS.title + 1) }, `${LIMITS.title} 文字まで`],
      [{ itemIds: Array.from({ length: LIMITS.itemsPerLook + 1 }, (_, i) => `id-${i}`) }, `${LIMITS.itemsPerLook} 点まで`],
    ];
    for (const [over, message] of cases) {
      const res = await json("POST", "/api/looks", { title: "コーデ", seasons: ["winter"], itemIds: [knit], ...over });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(await errorOf(res)).toContain(message);
    }
    expect(await count("looks")).toBe(0);
    expect(await count("slots")).toBe(0);
  });

  it("一覧を揃い具合で絞り込める。季節ごとの件数は絞り込みに関係なく全件で数える", async () => {
    const owned = await createItem({ name: "所有のニット", owned: true });
    const wantA = await createItem({ category: "pants", name: "気になるパンツ" });
    const wantB = await createItem({ category: "shoes", name: "気になる靴" });
    const complete = await createLook([owned], { title: "揃った" });
    const oneLeft = await createLook([owned, wantA], { title: "あと1点" });
    const twoLeft = await createLook([wantA, wantB], { title: "あと2点", seasons: ["summer"] });

    const titles = async (query: string) => (await getJson<LooksResponse>(`/api/looks${query}`)).looks.map((l) => l.id).sort();
    expect(await titles("")).toEqual([complete, oneLeft, twoLeft].sort());
    expect(await titles("?filter=all")).toEqual([complete, oneLeft, twoLeft].sort());
    expect(await titles("?filter=complete")).toEqual([complete]);
    expect(await titles("?filter=oneLeft")).toEqual([oneLeft]);
    expect(await titles("?season=winter&filter=oneLeft")).toEqual([oneLeft]);
    expect(await titles("?season=summer&filter=complete")).toEqual([]);

    const filtered = await getJson<LooksResponse>("/api/looks?season=winter&filter=complete");
    expect(filtered.counts).toEqual({ spring: 0, summer: 1, autumn: 0, winter: 2 });
    expect((await json("GET", "/api/looks?filter=half")).status).toBe(400);
  });

  it("更新で名前・季節・出どころ・枠の並びを置き換え、残る枠の代用は保つ", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const shoes = await createItem({ category: "shoes", name: "靴" });
    const id = await createLook([modelTop, pants]);
    const topSlot = await slotOf(id, modelTop);
    expect((await assign(topSlot.id, myTop)).status).toBe(200);

    const res = await json("PUT", `/api/looks/${id}`, {
      title: "直した名前",
      seasons: ["spring"],
      sourceAccount: "someone",
      sourceUrl: "https://www.instagram.com/p/xxx/",
      itemIds: [shoes, modelTop],
    });
    expect(res.status).toBe(200);
    const detail = await look(id);
    expect(detail).toMatchObject({ title: "直した名前", seasons: ["spring"], sourceAccount: "someone", sourceUrl: "https://www.instagram.com/p/xxx/" });
    expect(detail.slots.map((s) => [s.position, s.item.id])).toEqual([[0, shoes], [1, modelTop]]);
    // 残った枠は同じ枠のまま、代用を保つ
    expect(detail.slots[1]).toMatchObject({ id: topSlot.id, substitute: { id: myTop } });
    expect(detail).toMatchObject({ total: 2, filled: 1 });
    // 外したアイテムは消さない
    expect((await json("GET", `/api/items/${pants}`)).status).toBe(200);
    expect(await count("slots")).toBe(2);
  });

  it("更新でも同じアイテムの重複・不正な URL・存在しないコーデを拒否する", async () => {
    const knit = await createItem();
    const id = await createLook([knit]);
    const body = { title: "コーデ", seasons: ["winter"], itemIds: [knit] };
    const dup = await json("PUT", `/api/looks/${id}`, { ...body, itemIds: [knit, knit] });
    expect(dup.status).toBe(400);
    expect(await errorOf(dup)).toContain("同じアイテムを 1 つのコーデに 2 回入れられない");
    const badUrl = await json("PUT", `/api/looks/${id}`, { ...body, sourceUrl: "javascript:alert(1)" });
    expect(badUrl.status).toBe(400);
    expect(await errorOf(badUrl)).toContain("http:// か https://");
    expect((await json("PUT", "/api/looks/no-such", body)).status).toBe(404);
    expect((await look(id)).slots).toHaveLength(1);
  });

  it("削除すると枠と季節も消え、アイテムは残る", async () => {
    const knit = await createItem();
    const id = await createLook([knit], { seasons: ["spring", "winter"] });
    expect((await json("DELETE", `/api/looks/${id}`)).status).toBe(200);
    expect((await json("GET", `/api/looks/${id}`)).status).toBe(404);
    expect(await count("looks")).toBe(0);
    expect(await count("slots")).toBe(0);
    expect(await count("look_seasons")).toBe(0);
    expect(await count("items")).toBe(1);
    expect((await json("DELETE", `/api/looks/${id}`)).status).toBe(404);
  });
});

describe("コーデのタグ", () => {
  const looksOf = (query: string) => getJson<LooksResponse>(`/api/looks?${query}`);

  it("タグを付けたコーデが、一覧のタグの絞り込みに出る。季節・揃い具合と組み合わせられる", async () => {
    const owned = await createItem({ name: "所有のニット", owned: true });
    const want = await createItem({ category: "pants", name: "気になるパンツ" });
    const setup = await createLook([owned], { title: "セットアップ冬", tags: ["セットアップ", "デート"] });
    const date = await createLook([owned, want], { title: "デートだけ", tags: ["デート"] });
    const summer = await createLook([owned], { title: "夏のセットアップ", seasons: ["summer"], tags: ["セットアップ"] });
    await createLook([owned], { title: "タグ無し" });

    // 一覧と詳細にタグが付く（付けた順）
    const winter = await looksOf("season=winter&filter=all");
    expect(winter.looks.find((l) => l.id === setup)?.tags).toEqual(["セットアップ", "デート"]);
    expect((await look(setup)).tags).toEqual(["セットアップ", "デート"]);

    // タグで絞り込む。表記の違い（全角半角・大文字小文字）は区別しない
    expect((await looksOf("season=winter&filter=all&tag=" + encodeURIComponent("デート"))).looks.map((l) => l.id).sort()).toEqual([setup, date].sort());
    expect((await looksOf("season=winter&filter=all&tag=" + encodeURIComponent(" ｾｯﾄｱｯﾌﾟ "))).looks.map((l) => l.id)).toEqual([setup]);
    expect((await looksOf("season=summer&filter=all&tag=" + encodeURIComponent("セットアップ"))).looks.map((l) => l.id)).toEqual([summer]);
    // 揃い具合と組み合わせる
    expect((await looksOf("season=winter&filter=complete&tag=" + encodeURIComponent("デート"))).looks.map((l) => l.id)).toEqual([setup]);
    expect((await looksOf("season=winter&filter=oneLeft&tag=" + encodeURIComponent("デート"))).looks.map((l) => l.id)).toEqual([date]);
    expect((await looksOf("season=winter&filter=all&tag=" + encodeURIComponent("無いタグ"))).looks).toEqual([]);

    // その季節のタグと件数。揃い具合・タグの絞り込みには左右されない
    const expected = [{ tag: "デート", count: 2 }, { tag: "セットアップ", count: 1 }];
    expect(winter.tags).toEqual(expected);
    expect((await looksOf("season=winter&filter=oneLeft&tag=" + encodeURIComponent("デート"))).tags).toEqual(expected);
    expect((await looksOf("season=summer&filter=all")).tags).toEqual([{ tag: "セットアップ", count: 1 }]);
    expect((await looksOf("season=spring&filter=all")).tags).toEqual([]);

    // すでに使っているタグ（全季節）
    expect((await getJson<TagsResponse>("/api/tags")).tags).toEqual([{ tag: "セットアップ", count: 2 }, { tag: "デート", count: 2 }]);
    // 長すぎる指定は拒否する
    expect((await json("GET", `/api/looks?season=winter&tag=${"あ".repeat(LIMITS.tag + 1)}`)).status).toBe(400);
  });

  it("表記の違うだけの同じタグは 1 つにまとまり、最初に入力された表記で出る", async () => {
    const knit = await createItem();
    const first = await createLook([knit], { tags: ["  Date ", "ＤＡＴＥ", "date", "ｾｯﾄｱｯﾌﾟ", "セットアップ"] });
    expect((await look(first)).tags).toEqual(["Date", "ｾｯﾄｱｯﾌﾟ"]);
    expect(await count("look_tags")).toBe(2);
    // 別のコーデで別の表記を使っても、一覧では先に付けた表記の 1 つにまとまる
    await createLook([knit], { tags: ["DATE"] });
    expect((await getJson<TagsResponse>("/api/tags")).tags).toEqual([{ tag: "Date", count: 2 }, { tag: "ｾｯﾄｱｯﾌﾟ", count: 1 }]);
  });

  it("空のタグ・長すぎるタグ・多すぎるタグを、理由つきで拒否する", async () => {
    const knit = await createItem();
    const many = Array.from({ length: LIMITS.tagsPerLook + 1 }, (_, i) => `タグ${i}`);
    const cases: [unknown, string][] = [
      [["  "], "空のタグは付けられない"],
      [["あ".repeat(LIMITS.tag + 1)], `${LIMITS.tag} 文字まで`],
      [many, `${LIMITS.tagsPerLook} 個まで`],
      ["デート", "タグは文字の配列で入れる"],
      [[1], "タグは文字で入れる"],
    ];
    for (const [tags, message] of cases) {
      const res = await json("POST", "/api/looks", { title: "コーデ", seasons: ["winter"], itemIds: [knit], tags });
      expect(res.status, JSON.stringify(tags)).toBe(400);
      expect(await errorOf(res)).toContain(message);
    }
    expect(await count("looks")).toBe(0);
    // ちょうど上限は通る。まとめた後の数で数える（表記の違うだけのものは 1 個）
    const id = await createLook([knit], { tags: [...many.slice(0, LIMITS.tagsPerLook), "ﾀｸﾞ0"] });
    expect((await look(id)).tags).toHaveLength(LIMITS.tagsPerLook);
  });

  it("更新でタグを置き換えられ、省くと今のタグのまま。作成で省くとタグ無し", async () => {
    const knit = await createItem();
    const id = await createLook([knit]);
    expect((await look(id)).tags).toEqual([]);
    const body = { title: "コーデ", seasons: ["winter"], itemIds: [knit] };
    expect((await json("PUT", `/api/looks/${id}`, { ...body, tags: ["デート", "通勤"] })).status).toBe(200);
    expect((await look(id)).tags).toEqual(["デート", "通勤"]);
    expect((await json("PUT", `/api/looks/${id}`, body)).status).toBe(200);
    expect((await look(id)).tags).toEqual(["デート", "通勤"]);
    expect((await json("PUT", `/api/looks/${id}`, { ...body, tags: ["通勤", "旅行", "でーと"] })).status).toBe(200);
    expect((await look(id)).tags).toEqual(["通勤", "旅行", "でーと"]);
    expect((await json("PUT", `/api/looks/${id}`, { ...body, tags: [] })).status).toBe(200);
    expect((await look(id)).tags).toEqual([]);
    expect(await count("look_tags")).toBe(0);
    const tooMany = await json("PUT", `/api/looks/${id}`, { ...body, tags: Array.from({ length: LIMITS.tagsPerLook + 1 }, (_, i) => `t${i}`) });
    expect(tooMany.status).toBe(400);
  });

  it("コーデを消すとタグも消える", async () => {
    const knit = await createItem();
    const id = await createLook([knit], { tags: ["デート", "通勤"] });
    const other = await createLook([knit], { tags: ["デート"] });
    expect(await count("look_tags")).toBe(3);
    expect((await json("DELETE", `/api/looks/${id}`)).status).toBe(200);
    expect(await count("look_tags")).toBe(1);
    expect((await look(other)).tags).toEqual(["デート"]);
    expect((await getJson<TagsResponse>("/api/tags")).tags).toEqual([{ tag: "デート", count: 1 }]);
  });

  it("アイテムの詳細の、使っているコーデにもタグが付く", async () => {
    const knit = await createItem();
    await createLook([knit], { tags: ["デート"] });
    const detail = await getJson<ItemDetail>(`/api/items/${knit}`);
    expect(detail.looks.map((l) => l.tags)).toEqual([["デート"]]);
  });
});

describe("アイテムの API", () => {
  it("作成・詳細・更新ができる", async () => {
    const id = await createItem({
      category: "acc",
      subcategory: "ネックレス",
      brand: "SERACE",
      name: "チェーンネックレス",
      color: "シルバー",
      size: "",
      price: 3850,
      productUrl: "https://example.com/item",
    });
    const created = await getJson<ItemDetail>(`/api/items/${id}`);
    expect(created).toMatchObject({
      category: "acc", subcategory: "ネックレス", brand: "SERACE", name: "チェーンネックレス", color: "シルバー",
      size: null, price: 3850, productUrl: "https://example.com/item", owned: false, imageUrl: null, looks: [],
    });
    const res = await json("PUT", `/api/items/${id}`, { category: "acc", name: "直した名前", price: 0, productUrl: "" });
    expect(res.status).toBe(200);
    expect(await getJson<ItemDetail>(`/api/items/${id}`)).toMatchObject({ name: "直した名前", price: 0, productUrl: null, brand: null, owned: false });
    expect((await json("PUT", "/api/items/no-such", { category: "acc", name: "x" })).status).toBe(404);
    expect((await json("GET", "/api/items/no-such")).status).toBe(404);
  });

  it("不正な入力を、日本語の理由つきで拒否する", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: "" }, "アイテムの名前を入れる"],
      [{ name: undefined }, "アイテムの名前を入れる"],
      [{ price: -1 }, "価格は 0 以上の整数で入れる"],
      [{ price: 1.5 }, "価格は 0 以上の整数で入れる"],
      [{ price: "100" }, "価格は 0 以上の整数で入れる"],
      [{ category: "hat" }, "種類は 7 つの中から選ぶ"],
      [{ productUrl: "javascript:alert(1)" }, "http:// か https://"],
      [{ productUrl: "ftp://example.com" }, "http:// か https://"],
      [{ name: "あ".repeat(LIMITS.name + 1) }, `${LIMITS.name} 文字まで`],
      [{ price: LIMITS.price + 1 }, `${LIMITS.price} 円まで`],
      [{ owned: "yes" }, "true か false"],
    ];
    for (const [over, message] of cases) {
      const res = await json("POST", "/api/items", { category: "tops", name: "ニット", ...over });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(await errorOf(res)).toContain(message);
    }
    expect(await count("items")).toBe(0);
    const id = await createItem();
    expect((await json("PUT", `/api/items/${id}`, { category: "tops", name: "ニット", price: -5 })).status).toBe(400);
    expect((await json("PUT", `/api/items/${id}/owned`, { owned: 1 })).status).toBe(400);
  });

  it("一覧を種類・所有で絞り込め、使っているコーデの件数（お手本と代用、同じコーデは 1 回）が付く", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const unused = await createItem({ category: "pants", name: "使っていないパンツ", owned: true });
    // コーデ A: 手持ちのニットを代用に使う
    const lookA = await createLook([modelTop, pants]);
    await assign((await slotOf(lookA, modelTop)).id, myTop);
    await createLook([modelTop]);
    // コーデ C: 手持ちのニットをお手本としても代用としても使う（同じコーデは 1 回と数える）
    const lookC = await createLook([myTop, modelTop]);
    expect((await assign((await slotOf(lookC, modelTop)).id, myTop)).status).toBe(200);

    const all = await getJson<ItemsResponse>("/api/items");
    const countOf = (id: string) => all.items.find((i) => i.id === id)?.lookCount;
    expect(all.items).toHaveLength(4);
    expect(countOf(modelTop)).toBe(3);
    expect(countOf(myTop)).toBe(2);
    expect(countOf(pants)).toBe(1);
    expect(countOf(unused)).toBe(0);

    const ids = async (query: string) => (await getJson<ItemsResponse>(`/api/items${query}`)).items.map((i) => i.id).sort();
    expect(await ids("?category=pants")).toEqual([pants, unused].sort());
    expect(await ids("?ownership=owned")).toEqual([myTop, unused].sort());
    expect(await ids("?ownership=wanted")).toEqual([modelTop, pants].sort());
    expect(await ids("?category=pants&ownership=owned")).toEqual([unused]);
    expect((await json("GET", "/api/items?category=hat")).status).toBe(400);
    expect((await json("GET", "/api/items?ownership=maybe")).status).toBe(400);
  });

  it("詳細に、そのアイテムをお手本か代用として使っているコーデの一覧が付く", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookA = await createLook([modelTop], { title: "A" });
    const lookB = await createLook([modelTop], { title: "B" });
    await createLook([await createItem({ category: "pants", name: "関係ないパンツ" })], { title: "C" });
    await assign((await slotOf(lookB, modelTop)).id, myTop);

    const model = await getJson<ItemDetail>(`/api/items/${modelTop}`);
    expect(model.looks.map((l) => l.id).sort()).toEqual([lookA, lookB].sort());
    expect(model).toMatchObject({ modelSlotCount: 2, substituteSlotCount: 0 });
    const mine = await getJson<ItemDetail>(`/api/items/${myTop}`);
    expect(mine.looks.map((l) => l.id)).toEqual([lookB]);
    expect(mine.looks[0]).toMatchObject({ title: "B", total: 1, filled: 1 });
    expect(mine).toMatchObject({ modelSlotCount: 0, substituteSlotCount: 1 });
  });
});

describe("代用と所有の規則（要件定義書 4.2・4.3）", () => {
  it("代用に選べるのは、所有している・お手本と同じ種類の・お手本そのものではないアイテムだけ", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const wantedTop = await createItem({ name: "気になるニット" });
    const ownedPants = await createItem({ category: "pants", name: "手持ちのパンツ", owned: true });
    const lookId = await createLook([modelTop]);
    const slot = await slotOf(lookId, modelTop);

    const self = await assign(slot.id, modelTop);
    expect(self.status).toBe(400);
    expect(await errorOf(self)).toBe("お手本のアイテムそのものは代用にできない");
    const notOwned = await assign(slot.id, wantedTop);
    expect(notOwned.status).toBe(409);
    expect(await errorOf(notOwned)).toBe("代用にできるのは所有しているアイテムだけ");
    const otherCategory = await assign(slot.id, ownedPants);
    expect(otherCategory.status).toBe(409);
    expect(await errorOf(otherCategory)).toBe("代用にできるのは、お手本と同じ種類のアイテムだけ");
    expect((await assign("no-such-slot", ownedPants)).status).toBe(404);
    expect((await assign(slot.id, "no-such-item")).status).toBe(404);
    expect((await json("PUT", `/api/slots/${slot.id}/substitute`, {})).status).toBe(400);
    expect((await slotOf(lookId, modelTop)).substitute).toBeNull();
  });

  it("お手本を所有している枠には代用を割り当てられない", async () => {
    const modelTop = await createItem({ name: "所有しているお手本", owned: true });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop]);
    const res = await assign((await slotOf(lookId, modelTop)).id, myTop);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("お手本のアイテムを所有している枠には代用を割り当てられない");
  });

  it("代用を割り当てると揃った数に入り、解除すると外れる", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop, pants]);
    const slot = await slotOf(lookId, modelTop);
    expect(await look(lookId)).toMatchObject({ total: 2, filled: 0 });

    expect((await assign(slot.id, myTop)).status).toBe(200);
    const after = await look(lookId);
    expect(after).toMatchObject({ total: 2, filled: 1 });
    // お手本の商品情報は残る
    expect(after.slots[0]).toMatchObject({ item: { id: modelTop, name: "お手本のニット" }, substitute: { id: myTop } });
    expect((await getJson<LooksResponse>("/api/looks?filter=oneLeft")).looks.map((l) => l.id)).toEqual([lookId]);

    expect((await json("DELETE", `/api/slots/${slot.id}/substitute`)).status).toBe(200);
    expect(await look(lookId)).toMatchObject({ filled: 0 });
    expect((await json("DELETE", "/api/slots/no-such/substitute")).status).toBe(404);
  });

  it("お手本のアイテムを所有にすると、そのアイテムをお手本にしているすべての枠の代用を解除する", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookA = await createLook([modelTop]);
    const lookB = await createLook([modelTop]);
    await assign((await slotOf(lookA, modelTop)).id, myTop);
    await assign((await slotOf(lookB, modelTop)).id, myTop);

    const res = await setOwned(modelTop, true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as OwnedResponse;
    expect(body).toMatchObject({ item: { id: modelTop, owned: true }, clearedSubstitutes: 2 });
    for (const id of [lookA, lookB]) {
      const detail = await look(id);
      expect(detail.slots[0]?.substitute).toBeNull();
      expect(detail).toMatchObject({ total: 1, filled: 1 });
    }
  });

  it("アイテムの所有を外すと、そのアイテムを代用にしているすべての枠の代用を解除する", async () => {
    const modelA = await createItem({ name: "お手本 A" });
    const modelB = await createItem({ name: "お手本 B" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookA = await createLook([modelA]);
    const lookB = await createLook([modelB]);
    await assign((await slotOf(lookA, modelA)).id, myTop);
    await assign((await slotOf(lookB, modelB)).id, myTop);

    const res = await setOwned(myTop, false);
    expect(res.status).toBe(200);
    expect(((await res.json()) as OwnedResponse).clearedSubstitutes).toBe(2);
    expect((await look(lookA)).slots[0]?.substitute).toBeNull();
    expect((await look(lookB)).slots[0]?.substitute).toBeNull();
    expect(await look(lookA)).toMatchObject({ filled: 0 });
    expect((await setOwned("no-such", true)).status).toBe(404);
  });

  it("所有はアイテムの属性で、切り替えると同じアイテムを使う別のコーデの揃った数にも反映される", async () => {
    const shared = await createItem({ name: "共有のニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookA = await createLook([shared, pants]);
    const lookB = await createLook([shared]);
    expect((await setOwned(shared, true)).status).toBe(200);
    expect(await look(lookA)).toMatchObject({ total: 2, filled: 1 });
    expect(await look(lookB)).toMatchObject({ total: 1, filled: 1 });
    expect((await look(lookA)).slots[0]?.item.owned).toBe(true);
    expect((await setOwned(shared, false)).status).toBe(200);
    expect(await look(lookB)).toMatchObject({ filled: 0 });
  });

  it("お手本として使われているアイテムは、使っているコーデから外して削除する", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const shoes = await createItem({ category: "shoes", name: "靴" });
    const lookA = await createLook([modelTop, pants], { title: "A" });
    const lookB = await createLook([shoes, modelTop], { title: "B" });

    const res = await json("DELETE", `/api/items/${modelTop}`);
    expect(res.status).toBe(200);
    expect((await res.json()) as DeleteItemResponse).toEqual({ ok: true, clearedSubstitutes: 0, promotedSubstitutes: 0, removedFromLooks: 2 });
    expect((await json("GET", `/api/items/${modelTop}`)).status).toBe(404);
    expect((await look(lookA)).slots.map((s) => s.item.id)).toEqual([pants]);
    expect((await look(lookB)).slots.map((s) => s.item.id)).toEqual([shoes]);
  });

  it("削除すると 1 点も残らなくなるコーデがあれば、そのコーデの名前を出して拒否し、何も変えない", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const only = await createLook([modelTop], { title: "ニットだけ" });
    const both = await createLook([modelTop, pants], { title: "二点" });
    const other = await createItem({ name: "別のお手本" });
    const withSub = await createLook([other], { title: "代用あり" });
    await assign((await slotOf(withSub, other)).id, myTop);

    const res = await json("DELETE", `/api/items/${modelTop}`);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain("「ニットだけ」");
    expect(await count("items")).toBe(4);
    expect((await look(both)).slots).toHaveLength(2);
    expect((await look(only)).slots.map((slot) => slot.item.id)).toEqual([modelTop]);

    // 代用にしているアイテムの削除は、ほかのアイテムが残るので通る（代用を解除する）
    const sub = await json("DELETE", `/api/items/${myTop}`);
    expect((await sub.json()) as DeleteItemResponse).toEqual({ ok: true, clearedSubstitutes: 1, promotedSubstitutes: 0, removedFromLooks: 0 });
    expect((await look(withSub)).slots[0]?.substitute).toBeNull();
  });

  it("お手本を削除しても、代用のある枠は代用をお手本に繰り上げて残す", async () => {
    const modelTop = await createItem({ name: "お手本のジップ" });
    const myTop = await createItem({ name: "手持ちのジップ", owned: true });
    const pants = await createItem({ category: "pants", name: "スラックス" });
    const withSub = await createLook([modelTop, pants], { title: "代用あり" });
    const onlySub = await createLook([modelTop], { title: "代用だけ" });
    const noSub = await createLook([modelTop, pants], { title: "代用なし" });
    await assign((await slotOf(withSub, modelTop)).id, myTop);
    await assign((await slotOf(onlySub, modelTop)).id, myTop);

    const res = await json("DELETE", `/api/items/${modelTop}`);
    expect(res.status).toBe(200);
    expect((await res.json()) as DeleteItemResponse).toEqual({ ok: true, clearedSubstitutes: 0, promotedSubstitutes: 2, removedFromLooks: 1 });
    // 枠の位置はそのままで、代用だったアイテムがお手本になり、所有なので揃った数に入る
    const kept = await look(withSub);
    expect(kept.slots.map((slot) => [slot.item.id, slot.substitute])).toEqual([
      [myTop, null],
      [pants, null],
    ]);
    expect(kept).toMatchObject({ total: 2, filled: 1 });
    // 代用だけで 1 点のコーデも、空にならないので拒否しない
    expect(await look(onlySub)).toMatchObject({ total: 1, filled: 1 });
    expect((await look(noSub)).slots.map((slot) => slot.item.id)).toEqual([pants]);
  });

  it("代用としてだけ使われているアイテムは、代用を解除して削除する", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop]);
    await assign((await slotOf(lookId, modelTop)).id, myTop);

    const res = await json("DELETE", `/api/items/${myTop}`);
    expect(res.status).toBe(200);
    expect((await res.json()) as DeleteItemResponse).toEqual({ ok: true, clearedSubstitutes: 1, promotedSubstitutes: 0, removedFromLooks: 0 });
    expect((await json("GET", `/api/items/${myTop}`)).status).toBe(404);
    expect((await look(lookId)).slots[0]?.substitute).toBeNull();
  });

  it("どのコーデにも使われていないアイテムは削除できる", async () => {
    const id = await createItem();
    const res = await json("DELETE", `/api/items/${id}`);
    expect(res.status).toBe(200);
    expect((await res.json()) as DeleteItemResponse).toEqual({ ok: true, clearedSubstitutes: 0, promotedSubstitutes: 0, removedFromLooks: 0 });
    expect(await count("items")).toBe(0);
    expect((await json("DELETE", `/api/items/${id}`)).status).toBe(404);
  });

  it("種類を変えたアイテムは、お手本・代用として入っている枠の代用を解除する", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop]);
    await assign((await slotOf(lookId, modelTop)).id, myTop);
    // 種類が同じままの更新では、代用を保つ
    await json("PUT", `/api/items/${myTop}`, { category: "tops", name: "名前だけ直す" });
    expect((await look(lookId)).slots[0]?.substitute?.name).toBe("名前だけ直す");
    await json("PUT", `/api/items/${myTop}`, { category: "outer", name: "実はアウター" });
    expect((await look(lookId)).slots[0]?.substitute).toBeNull();
  });
});

describe("手持ちのどれか（要件定義書 4.2）", () => {
  const anyOwned = (slotId: string) => json("PUT", `/api/slots/${slotId}/any-owned`);

  it("代用のアイテムを決めずに揃った数に入れられ、外すと元に戻る", async () => {
    const shoes = await createItem({ category: "shoes", name: "お手本の靴" });
    const top = await createItem({ name: "所有のニット", owned: true });
    const lookId = await createLook([top, shoes]);
    const slot = await slotOf(lookId, shoes);
    expect(await look(lookId)).toMatchObject({ total: 2, filled: 1 });

    expect((await anyOwned(slot.id)).status).toBe(200);
    expect(await look(lookId)).toMatchObject({ total: 2, filled: 2 });
    // お手本の商品情報は残り、代用のアイテムは持たない
    expect(await slotOf(lookId, shoes)).toMatchObject({ item: { id: shoes, name: "お手本の靴" }, substitute: null, anyOwned: true });
    expect((await getJson<LooksResponse>("/api/looks?filter=complete")).looks.map((l) => l.id)).toEqual([lookId]);

    expect((await json("DELETE", `/api/slots/${slot.id}/substitute`)).status).toBe(200);
    expect(await slotOf(lookId, shoes)).toMatchObject({ substitute: null, anyOwned: false });
    expect(await look(lookId)).toMatchObject({ filled: 1 });
  });

  it("代用のアイテムとはどちらか一方だけで、後から選んだほうに置き換わる", async () => {
    const shoes = await createItem({ category: "shoes", name: "お手本の靴" });
    const myShoes = await createItem({ category: "shoes", name: "手持ちの靴", owned: true });
    const lookId = await createLook([shoes]);
    const slot = await slotOf(lookId, shoes);

    expect((await assign(slot.id, myShoes)).status).toBe(200);
    expect((await anyOwned(slot.id)).status).toBe(200);
    expect(await slotOf(lookId, shoes)).toMatchObject({ substitute: null, anyOwned: true });

    expect((await assign(slot.id, myShoes)).status).toBe(200);
    expect(await slotOf(lookId, shoes)).toMatchObject({ substitute: { id: myShoes }, anyOwned: false });
    expect(await look(lookId)).toMatchObject({ total: 1, filled: 1 });
  });

  it("お手本を所有している枠には付けられず、無い枠は 404", async () => {
    const owned = await createItem({ category: "shoes", name: "所有の靴", owned: true });
    const lookId = await createLook([owned]);
    const res = await anyOwned((await slotOf(lookId, owned)).id);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("お手本のアイテムを所有している枠には「手持ちのどれか」を付けられない");
    expect((await slotOf(lookId, owned)).anyOwned).toBe(false);
    expect((await anyOwned("no-such-slot")).status).toBe(404);
  });

  it("お手本を所有にすると外れ、所有を戻しても付け直さない", async () => {
    const shoes = await createItem({ category: "shoes", name: "お手本の靴" });
    const lookId = await createLook([shoes]);
    expect((await anyOwned((await slotOf(lookId, shoes)).id)).status).toBe(200);

    const res = await setOwned(shoes, true);
    expect(((await res.json()) as OwnedResponse).clearedSubstitutes).toBe(1);
    expect(await slotOf(lookId, shoes)).toMatchObject({ anyOwned: false });
    expect(await look(lookId)).toMatchObject({ filled: 1 });

    expect((await setOwned(shoes, false)).status).toBe(200);
    expect(await slotOf(lookId, shoes)).toMatchObject({ anyOwned: false });
    expect(await look(lookId)).toMatchObject({ filled: 0 });
  });
});

describe("コーデから外す（要件定義書 4.2）", () => {
  const preview = (slotId: string) => getJson<SlotRemovalPreview>(`/api/slots/${slotId}/removal`);
  const removeSlot = (slotId: string) => json("DELETE", `/api/slots/${slotId}`);
  const removedItem = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as RemoveSlotResponse).itemDeleted;
  };

  it("所有しておらず、ほかで使われていないアイテムは、枠と一緒に消える", async () => {
    const knit = await createItem({ name: "補ったニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([knit, pants]);
    const slot = await slotOf(lookId, knit);
    expect(await preview(slot.id)).toEqual({ deletesItem: true, lastSlot: false });

    expect(await removedItem(await removeSlot(slot.id))).toBe(true);
    const detail = await look(lookId);
    expect(detail.slots.map((s) => s.item.id)).toEqual([pants]);
    expect(detail).toMatchObject({ total: 1, filled: 0 });
    expect((await json("GET", `/api/items/${knit}`)).status).toBe(404);
    expect((await removeSlot(slot.id)).status).toBe(404);
  });

  it("確認の後にほかのコーデで使われたアイテムは、外しても消さない", async () => {
    const knit = await createItem({ name: "ニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookA = await createLook([knit, pants], { title: "A" });
    const slot = await slotOf(lookA, knit);
    expect((await preview(slot.id)).deletesItem).toBe(true);
    await createLook([knit], { title: "B" });
    expect(await removedItem(await removeSlot(slot.id))).toBe(false);
    expect((await json("GET", `/api/items/${knit}`)).status).toBe(200);
  });

  it("所有しているアイテムは残る", async () => {
    const knit = await createItem({ name: "持っているニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([knit, pants]);
    const slot = await slotOf(lookId, knit);
    expect(await preview(slot.id)).toEqual({ deletesItem: false, lastSlot: false });
    expect(await removedItem(await removeSlot(slot.id))).toBe(false);
    expect((await json("GET", `/api/items/${knit}`)).status).toBe(200);
  });

  it("ほかのコーデのお手本として使われているアイテムは残る", async () => {
    const knit = await createItem({ name: "ニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookA = await createLook([knit, pants], { title: "A" });
    const lookB = await createLook([knit], { title: "B" });
    const slot = await slotOf(lookA, knit);
    expect((await preview(slot.id)).deletesItem).toBe(false);
    expect(await removedItem(await removeSlot(slot.id))).toBe(false);
    expect((await look(lookB)).slots.map((s) => s.item.id)).toEqual([knit]);
  });

  it("ほかのコーデの代用として使われているアイテムは残る", async () => {
    // 所有を外すと代用が解除されるため、代用のまま「所有していない」状態は表を直接書き換えて作る
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookA = await createLook([modelTop], { title: "A" });
    await assign((await slotOf(lookA, modelTop)).id, myTop);
    await env.DB.prepare("UPDATE items SET owned = 0 WHERE id = ?1").bind(myTop).run();
    const lookB = await createLook([myTop, pants], { title: "B" });
    const slot = await slotOf(lookB, myTop);

    expect((await preview(slot.id)).deletesItem).toBe(false);
    expect(await removedItem(await removeSlot(slot.id))).toBe(false);
    expect((await look(lookA)).slots[0]?.substitute?.id).toBe(myTop);
  });

  it("最後の 1 点は外せず、理由とコーデごと削除する方法を返す", async () => {
    const knit = await createItem();
    const lookId = await createLook([knit]);
    const slot = await slotOf(lookId, knit);
    expect(await preview(slot.id)).toEqual({ deletesItem: true, lastSlot: true });

    const res = await removeSlot(slot.id);
    expect(res.status).toBe(409);
    const message = await errorOf(res);
    expect(message).toContain("最後の 1 点は外せない");
    expect(message).toContain("削除");
    expect((await look(lookId)).slots).toHaveLength(1);
    expect(await count("items")).toBe(1);
  });

  it("代用つきの枠を外すと代用の割り当ても消え、代用にしていたアイテムは残る", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([modelTop, pants]);
    const slot = await slotOf(lookId, modelTop);
    await assign(slot.id, myTop);

    expect(await removedItem(await removeSlot(slot.id))).toBe(true);
    expect((await look(lookId)).slots.map((s) => [s.item.id, s.substitute])).toEqual([[pants, null]]);
    expect((await json("GET", `/api/items/${myTop}`)).status).toBe(200);
    expect((await json("GET", `/api/items/${modelTop}`)).status).toBe(404);
  });

  it("存在しない枠は 404", async () => {
    expect((await json("GET", "/api/slots/no-such/removal")).status).toBe(404);
    expect((await removeSlot("no-such")).status).toBe(404);
  });
});

describe("代用の解除を伴う操作は、途中で失敗したら何も変えない", () => {
  // 指定した表への書き込みを必ず失敗させるトリガーを置き、batch の途中で失敗させる
  async function withFailingTrigger(sql: string, run: () => Promise<void>): Promise<void> {
    await env.DB.prepare(sql).run();
    try {
      await run();
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_for_test").run();
    }
  }

  it("所有の切り替えで代用の解除に失敗すると、所有も変わらない", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop]);
    await assign((await slotOf(lookId, modelTop)).id, myTop);

    await withFailingTrigger(
      "CREATE TRIGGER fail_for_test BEFORE UPDATE ON slots BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END",
      async () => {
        expect((await setOwned(modelTop, true)).status).toBe(500);
      },
    );
    const detail = await look(lookId);
    expect(detail.slots[0]?.item.owned).toBe(false);
    expect(detail.slots[0]?.substitute?.id).toBe(myTop);
  });

  it("削除に失敗すると、代用の解除も取り消される", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const myTop = await createItem({ name: "手持ちのニット", owned: true });
    const lookId = await createLook([modelTop]);
    await assign((await slotOf(lookId, modelTop)).id, myTop);

    await withFailingTrigger(
      "CREATE TRIGGER fail_for_test BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END",
      async () => {
        expect((await json("DELETE", `/api/items/${myTop}`)).status).toBe(500);
      },
    );
    expect((await look(lookId)).slots[0]?.substitute?.id).toBe(myTop);
    expect(await count("items")).toBe(2);
  });

  it("アイテムの削除に失敗すると、コーデから外した枠も戻る", async () => {
    const modelTop = await createItem({ name: "お手本のニット" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([modelTop, pants]);

    await withFailingTrigger(
      "CREATE TRIGGER fail_for_test BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END",
      async () => {
        expect((await json("DELETE", `/api/items/${modelTop}`)).status).toBe(500);
        // 枠を外すときも、アイテムの削除に失敗したら枠は消さない
        expect((await json("DELETE", `/api/slots/${(await slotOf(lookId, modelTop)).id}`)).status).toBe(500);
      },
    );
    expect((await look(lookId)).slots.map((s) => s.item.id)).toEqual([modelTop, pants]);
    expect(await count("items")).toBe(2);
  });
});

describe("作ったあとのコーデにアイテムを足す（要件定義書 4.2）", () => {
  const add = (lookId: string, itemId: string) => json("POST", `/api/looks/${lookId}/slots`, { itemId });

  it("種類の順の位置に差し込み、同じ種類があればその後ろに置く", async () => {
    const tops = await createItem({ name: "シャツ" });
    const pants = await createItem({ category: "pants", name: "デニム" });
    const lookId = await createLook([tops, pants]);
    const outer = await createItem({ category: "outer", name: "コート", owned: true });
    const inner = await createItem({ category: "inner", name: "タンク" });
    const tops2 = await createItem({ name: "ニット" });
    const bag = await createItem({ category: "bag", name: "バッグ" });
    for (const id of [outer, inner, tops2, bag]) expect((await add(lookId, id)).status).toBe(201);
    const detail = await look(lookId);
    expect(detail.slots.map((slot) => [slot.position, slot.item.id])).toEqual([
      [0, outer],
      [1, tops],
      [2, tops2],
      [3, inner],
      [4, pants],
      [5, bag],
    ]);
    // 所有のアイテムを足すと、揃った数に入る
    expect(detail).toMatchObject({ total: 6, filled: 1 });
  });

  it("お手本か代用としてもう入っているアイテム、無いアイテム・コーデ、上限を超える数は断る", async () => {
    const model = await createItem({ name: "お手本" });
    const mine = await createItem({ name: "手持ち", owned: true });
    const lookId = await createLook([model]);
    await assign((await slotOf(lookId, model)).id, mine);
    expect((await add(lookId, model)).status).toBe(409);
    const dup = await add(lookId, mine);
    expect(dup.status).toBe(409);
    expect(await errorOf(dup)).toContain("もうこのコーデに入っている");
    expect((await add(lookId, "missing")).status).toBe(404);
    expect((await add("missing", mine)).status).toBe(404);
    expect((await json("POST", `/api/looks/${lookId}/slots`, {})).status).toBe(400);

    const many = await Promise.all(Array.from({ length: LIMITS.itemsPerLook }, (_, i) => createItem({ name: `服${i}` })));
    const fullLook = await createLook(many);
    const over = await add(fullLook, mine);
    expect(over.status).toBe(409);
    expect((await look(fullLook)).slots).toHaveLength(LIMITS.itemsPerLook);
  });
});

describe("アイテムの写真の切り抜き", () => {
  it("写真のあるアイテムは切り抜き範囲を保存でき、写真の無いアイテムは断る", async () => {
    const withImage = await createItem({ name: "スクショから" });
    await env.DB.prepare("UPDATE items SET image_key = 'items/test-shot' WHERE id = ?1").bind(withImage).run();
    const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.6 };
    expect((await json("PUT", `/api/items/${withImage}/crop`, crop)).status).toBe(200);
    expect((await getJson<ItemDetail>(`/api/items/${withImage}`)).crop).toEqual(crop);

    const noImage = await createItem({ name: "写真なし" });
    const res = await json("PUT", `/api/items/${noImage}/crop`, crop);
    expect(res.status).toBe(409);
    expect((await json("PUT", "/api/items/missing/crop", crop)).status).toBe(404);
    expect((await json("PUT", `/api/items/${withImage}/crop`, { x: 0.9, y: 0, w: 0.5, h: 1 })).status).toBe(400);
  });
});
