import type {
  ApiKeySummary,
  Category,
  ConnectionsResponse,
  DeleteItemResponse,
  DraftPayload,
  InboxEntry,
  ItemDetail,
  ItemInput,
  ItemsResponse,
  LookDetail,
  LookFilter,
  LookUpdateInput,
  LooksResponse,
  NewLookInput,
  OkResponse,
  OwnedResponse,
  OwnershipFilter,
  Rect,
  Season,
  TagsResponse,
} from "../../shared/domain";

const FALLBACK_ERROR = "通信に失敗した。電波の状態を確かめて、もう一度試す";

// サーバーが返した日本語の文を、そのまま画面に出せるエラーにする
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error(FALLBACK_ERROR);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // JSON でない応答は、下でまとめてエラーにする
  }
  if (!res.ok) {
    const message = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : FALLBACK_ERROR;
    throw new Error(message);
  }
  if (body === null) throw new Error(FALLBACK_ERROR);
  return body as T;
}

const sendJson = (method: "POST" | "PUT", body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? undefined : { "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const del: RequestInit = { method: "DELETE" };

// 画像 1 枚を multipart で送る
function sendImage(method: "POST" | "PUT", image: Blob, fields: Record<string, string> = {}): RequestInit {
  const form = new FormData();
  form.set("image", image, "image");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return { method, body: form };
}

const enc = encodeURIComponent;

export const api = {
  looks: (season: Season, filter: LookFilter, tag: string | null = null) => {
    const query = new URLSearchParams({ season, filter });
    if (tag) query.set("tag", tag);
    return request<LooksResponse>(`/api/looks?${query.toString()}`);
  },
  tags: () => request<TagsResponse>("/api/tags"),
  look: (id: string) => request<LookDetail>(`/api/looks/${enc(id)}`),
  createLook: (input: NewLookInput) => request<{ id: string }>("/api/looks", sendJson("POST", input)),
  updateLook: (id: string, input: LookUpdateInput) => request<OkResponse>(`/api/looks/${enc(id)}`, sendJson("PUT", input)),
  deleteLook: (id: string) => request<OkResponse>(`/api/looks/${enc(id)}`, del),
  setLookImage: (id: string, image: Blob) => request<{ imageUrl: string }>(`/api/looks/${enc(id)}/image`, sendImage("PUT", image)),
  removeLookImage: (id: string) => request<OkResponse>(`/api/looks/${enc(id)}/image`, del),
  setLookCrop: (id: string, crop: Rect) => request<OkResponse>(`/api/looks/${enc(id)}/crop`, sendJson("PUT", crop)),
  addWorn: (lookId: string, image: Blob, wornOn: string | null) =>
    request<{ id: string }>(`/api/looks/${enc(lookId)}/worn`, sendImage("POST", image, wornOn ? { wornOn } : {})),
  deleteWorn: (lookId: string, photoId: string) => request<OkResponse>(`/api/looks/${enc(lookId)}/worn/${enc(photoId)}`, del),

  items: (filter: { category?: Category; ownership?: OwnershipFilter } = {}) => {
    const query = new URLSearchParams();
    if (filter.category) query.set("category", filter.category);
    if (filter.ownership) query.set("ownership", filter.ownership);
    const qs = query.toString();
    return request<ItemsResponse>(`/api/items${qs ? `?${qs}` : ""}`);
  },
  item: (id: string) => request<ItemDetail>(`/api/items/${enc(id)}`),
  createItem: (input: ItemInput) => request<{ id: string }>("/api/items", sendJson("POST", input)),
  updateItem: (id: string, input: Omit<ItemInput, "owned">) => request<OkResponse>(`/api/items/${enc(id)}`, sendJson("PUT", input)),
  setOwned: (id: string, owned: boolean) => request<OwnedResponse>(`/api/items/${enc(id)}/owned`, sendJson("PUT", { owned })),
  deleteItem: (id: string) => request<DeleteItemResponse>(`/api/items/${enc(id)}`, del),
  setItemImage: (id: string, image: Blob) => request<{ imageUrl: string }>(`/api/items/${enc(id)}/image`, sendImage("PUT", image)),
  removeItemImage: (id: string) => request<OkResponse>(`/api/items/${enc(id)}/image`, del),

  assignSubstitute: (slotId: string, itemId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/substitute`, sendJson("PUT", { itemId })),
  clearSubstitute: (slotId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/substitute`, del),

  inbox: () => request<{ inbox: InboxEntry[] }>("/api/inbox"),
  upload: (image: Blob, width: number, height: number) =>
    request<{ id: string }>("/api/inbox", sendImage("POST", image, { width: String(width), height: String(height) })),
  createDraft: (inboxId: string, payload: DraftPayload) => request<{ id: string }>(`/api/inbox/${enc(inboxId)}/drafts`, sendJson("POST", payload)),
  updateDraft: (draftId: string, payload: DraftPayload) => request<OkResponse>(`/api/drafts/${enc(draftId)}`, sendJson("PUT", payload)),
  confirmDraft: (draftId: string) => request<{ lookId: string }>(`/api/drafts/${enc(draftId)}/confirm`, sendJson("POST")),
  discardDraft: (draftId: string) => request<OkResponse>(`/api/drafts/${enc(draftId)}/discard`, sendJson("POST")),
  discardInbox: (inboxId: string) => request<OkResponse>(`/api/inbox/${enc(inboxId)}/discard`, sendJson("POST")),
  connections: () => request<ConnectionsResponse>("/api/connections"),
  createKey: (name: string) => request<ApiKeySummary & { key: string }>("/api/keys", sendJson("POST", { name })),
  revokeKey: (id: string) => request<{ ok: true }>(`/api/keys/${enc(id)}`, del),
  revokeGrant: (id: string) => request<{ ok: true }>(`/api/grants/${enc(id)}`, del),
};

export const errorText = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);
