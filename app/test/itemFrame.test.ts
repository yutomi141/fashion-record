import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Item, ItemsResponse, LookDetail } from "../src/shared/domain";

// 「枠だけ」のアイテム（コーデの「枠だけ足す」で作る、写真の無い気になる）
const BASE = "http://localhost";
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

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
const listedIds = async () => ((await (await json("GET", "/api/items")).json()) as ItemsResponse).items.map((item) => item.id);
const getItem = async (id: string) => (await (await json("GET", `/api/items/${id}`)).json()) as Item;

describe("枠だけのアイテム", () => {
  it("一覧には出さず、コーデの枠と詳細では枠だけとして読める", async () => {
    const frame = await createItem({ frame: true });
    const normal = await createItem({ name: "ふつうの気になるパンツ" });
    const lookId = await idOf(await json("POST", "/api/looks", { title: "枠の確認", seasons: ["winter"], itemIds: [frame] }));

    const ids = await listedIds();
    expect(ids).toContain(normal);
    expect(ids).not.toContain(frame);
    expect((await getItem(frame)).frame).toBe(true);
    const look = (await (await json("GET", `/api/looks/${lookId}`)).json()) as LookDetail;
    expect(look.slots[0]?.item.frame).toBe(true);
    expect(look.total - look.filled).toBe(1);
  });

  it("所有にするか写真を付けると、ふつうのアイテムに戻って一覧に出る", async () => {
    const owned = await createItem({ frame: true });
    expect((await json("PUT", `/api/items/${owned}/owned`, { owned: true })).status).toBe(200);
    expect((await getItem(owned)).frame).toBe(false);

    const photo = await createItem({ frame: true });
    const form = new FormData();
    form.set("image", new File([PNG], "image", { type: "image/png" }));
    expect((await SELF.fetch(`${BASE}/api/items/${photo}/image`, { method: "PUT", body: form })).status).toBe(200);
    expect((await getItem(photo)).frame).toBe(false);

    const ids = await listedIds();
    expect(ids).toContain(owned);
    expect(ids).toContain(photo);
  });

  it("所有しているものとして作ると、枠だけにはしない", async () => {
    const id = await createItem({ frame: true, owned: true });
    expect((await getItem(id)).frame).toBe(false);
    expect(await listedIds()).toContain(id);
  });
});
