import type {
  ApiKeySummary,
  Category,
  ConfirmDraftInput,
  ConfirmDraftResponse,
  ConnectionsResponse,
  DeleteItemResponse,
  MergeItemResponse,
  DraftPayload,
  InboxEntry,
  ItemDetail,
  ItemInput,
  ItemsResponse,
  LogWearResponse,
  LookDetail,
  LookSearchResponse,
  LookWearsResponse,
  LookFilter,
  LookUpdateInput,
  LooksResponse,
  NewLookInput,
  OkResponse,
  OwnedResponse,
  OwnershipFilter,
  Rect,
  RemoveSlotResponse,
  ReplaceSlotItemResponse,
  Season,
  SlotRemovalPreview,
  TagsResponse,
} from "../../shared/domain";
import type { AutoBackupStatus, BackupData, BackupStatus, RestoreCheckResponse, RestoreResponse } from "../../shared/backup";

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
// 取り消しを待つ削除は、アプリを閉じる瞬間に送ることがあるので keepalive にする（閉じても届く）
const del: RequestInit = { method: "DELETE", keepalive: true };

// 画像 1 枚を multipart で送る
function sendImage(method: "POST" | "PUT", image: Blob, fields: Record<string, string> = {}): RequestInit {
  const form = new FormData();
  form.set("image", image, "image");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return { method, body: form };
}

const enc = encodeURIComponent;

export const api = {
  // season が null なら四季すべて
  looks: (season: Season | null, filter: LookFilter, tag: string | null = null) => {
    const query = new URLSearchParams({ filter });
    if (season) query.set("season", season);
    if (tag) query.set("tag", tag);
    return request<LooksResponse>(`/api/looks?${query.toString()}`);
  },
  tags: () => request<TagsResponse>("/api/tags"),
  look: (id: string) => request<LookDetail>(`/api/looks/${enc(id)}`),
  createLook: (input: NewLookInput) => request<{ id: string }>("/api/looks", sendJson("POST", input)),
  updateLook: (id: string, input: LookUpdateInput) => request<OkResponse>(`/api/looks/${enc(id)}`, sendJson("PUT", input)),
  // 登録済みのアイテムを 1 点、お手本としてコーデに足す（種類の順の位置に入る）
  addLookItem: (id: string, itemId: string) => request<{ slotId: string }>(`/api/looks/${enc(id)}/slots`, sendJson("POST", { itemId })),
  deleteLook: (id: string) => request<OkResponse>(`/api/looks/${enc(id)}`, del),
  setLookImage: (id: string, image: Blob) => request<{ imageUrl: string }>(`/api/looks/${enc(id)}/image`, sendImage("PUT", image)),
  removeLookImage: (id: string) => request<OkResponse>(`/api/looks/${enc(id)}/image`, del),
  setLookCrop: (id: string, crop: Rect) => request<OkResponse>(`/api/looks/${enc(id)}/crop`, sendJson("PUT", crop)),
  addWorn: (lookId: string, image: Blob, wornOn: string | null) =>
    request<{ id: string }>(`/api/looks/${enc(lookId)}/worn`, sendImage("POST", image, wornOn ? { wornOn } : {})),
  deleteWorn: (lookId: string, photoId: string) => request<OkResponse>(`/api/looks/${enc(lookId)}/worn/${enc(photoId)}`, del),
  // 着た写真の日付を直す（null で日付を外す）。新しい日付があれば、その日の着た記録も付く
  setWornDate: (lookId: string, photoId: string, wornOn: string | null) =>
    request<OkResponse>(`/api/looks/${enc(lookId)}/worn/${enc(photoId)}`, sendJson("PUT", { wornOn })),
  // 季節をまたいで言葉でコーデを探す（名前・タグ・メモ・アイテムのブランド・名前・色）
  searchLooks: (q: string) => request<LookSearchResponse>(`/api/looks/search?${new URLSearchParams({ q }).toString()}`),
  // このコーデを着た日を記録する。wornOn を省くと日本時間の今日。同じ日の記録があれば、そこへ足す
  logWear: (lookId: string, wornOn?: string) =>
    request<LogWearResponse>(`/api/looks/${enc(lookId)}/wears`, sendJson("POST", wornOn === undefined ? {} : { wornOn })),
  // このコーデを着た記録の一覧（新しい日から順）
  lookWears: (lookId: string) => request<LookWearsResponse>(`/api/looks/${enc(lookId)}/wears`, { cache: "no-store" }),
  deleteWear: (wearId: string) => request<OkResponse>(`/api/wears/${enc(wearId)}`, del),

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
  mergeItem: (id: string, intoItemId: string) => request<MergeItemResponse>(`/api/items/${enc(id)}/merge`, sendJson("POST", { intoItemId })),
  setItemImage: (id: string, image: Blob) => request<{ imageUrl: string }>(`/api/items/${enc(id)}/image`, sendImage("PUT", image)),
  setItemCrop: (id: string, crop: Rect) => request<OkResponse>(`/api/items/${enc(id)}/crop`, sendJson("PUT", crop)),
  removeItemImage: (id: string) => request<OkResponse>(`/api/items/${enc(id)}/image`, del),

  assignSubstitute: (slotId: string, itemId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/substitute`, sendJson("PUT", { itemId })),
  // 代用も「手持ちのどれか」も外す
  clearSubstitute: (slotId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/substitute`, del),
  // AI の代用の候補を外す（使うときは assignSubstitute）
  dismissSubstituteSuggestion: (slotId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/substitute-suggestion`, del),
  // 代用のアイテムを決めずに、手持ちのどれかで合わせる
  assignAnyOwned: (slotId: string) => request<OkResponse>(`/api/slots/${enc(slotId)}/any-owned`, { method: "PUT" }),
  slotRemoval: (slotId: string) => request<SlotRemovalPreview>(`/api/slots/${enc(slotId)}/removal`, { cache: "no-store" }),
  removeSlot: (slotId: string) => request<RemoveSlotResponse>(`/api/slots/${enc(slotId)}`, del),
  replaceSlotItem: (slotId: string, itemId: string) => request<ReplaceSlotItemResponse>(`/api/slots/${enc(slotId)}/item`, sendJson("PUT", { itemId })),

  inbox: () => request<{ inbox: InboxEntry[] }>("/api/inbox"),
  upload: (image: Blob, width: number, height: number) =>
    request<{ id: string }>("/api/inbox", sendImage("POST", image, { width: String(width), height: String(height) })),
  createDraft: (inboxId: string, payload: DraftPayload) => request<{ id: string }>(`/api/inbox/${enc(inboxId)}/drafts`, sendJson("POST", payload)),
  updateDraft: (draftId: string, payload: DraftPayload) => request<OkResponse>(`/api/drafts/${enc(draftId)}`, sendJson("PUT", payload)),
  // owned は、登録案のアイテムごとの所有（並びは登録案の items と同じ。コーデもアイテムだけも）。
  // substitutes は、コーデの登録案で使う代用（使わない行は null）
  confirmDraft: (draftId: string, input: ConfirmDraftInput = {}) =>
    request<ConfirmDraftResponse>(`/api/drafts/${enc(draftId)}/confirm`, sendJson("POST", input)),
  discardDraft: (draftId: string) => request<OkResponse>(`/api/drafts/${enc(draftId)}/discard`, sendJson("POST")),
  discardInbox: (inboxId: string) => request<OkResponse>(`/api/inbox/${enc(inboxId)}/discard`, sendJson("POST")),
  separateInbox: (inboxId: string) => request<OkResponse>(`/api/inbox/${enc(inboxId)}/separate`, sendJson("POST")),
  // 2 枚を 1 件にまとめる。inboxId は写真として使う未整理、infoInboxId はアカウント名などが写った 1 枚
  mergeInbox: (inboxId: string, infoInboxId: string) =>
    request<OkResponse>(`/api/inbox/${enc(inboxId)}/merge`, sendJson("POST", { infoInboxId })),
  // AI の破棄の提案を取り下げる（残す）
  clearDiscardSuggestion: (inboxId: string) => request<OkResponse>(`/api/inbox/${enc(inboxId)}/discard-suggestion`, del),
  connections: () => request<ConnectionsResponse>("/api/connections"),
  createKey: (name: string) => request<ApiKeySummary & { key: string }>("/api/keys", sendJson("POST", { name })),
  revokeKey: (id: string) => request<{ ok: true }>(`/api/keys/${enc(id)}`, del),
  revokeGrant: (id: string) => request<{ ok: true }>(`/api/grants/${enc(id)}`, del),

  // 書き出しと復元
  backupData: (signal?: AbortSignal) => request<BackupData>("/api/backup", { signal, cache: "no-store" }),
  backupStatus: () => request<BackupStatus>("/api/backup/status", { cache: "no-store" }),
  restoreCheck: (data: BackupData, signal?: AbortSignal) => request<RestoreCheckResponse>("/api/backup/check", { ...sendJson("POST", data), signal }),
  // 画像のキー（<接頭辞>/<uuid>）の / はそのまま道の区切りにする
  restoreImage: (key: string, image: Blob, signal?: AbortSignal) =>
    request<OkResponse>(`/api/backup/images/${key.split("/").map(enc).join("/")}`, { ...sendImage("PUT", image), signal }),
  restore: (backup: BackupData, confirm: string | null) => request<RestoreResponse>("/api/backup/restore", sendJson("POST", { backup, confirm })),
  autoBackups: () => request<AutoBackupStatus>("/api/backup/auto", { cache: "no-store" }),
  restoreAutoBackup: (date: string, confirm: string) => request<RestoreResponse>(`/api/backup/auto/${enc(date)}/restore`, sendJson("POST", { confirm })),
};

// 画像 1 枚を取る（書き出し用）。本人確認のクッキーで /img/* から取る
export async function fetchImageBlob(key: string, signal?: AbortSignal): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(`/img/${key.split("/").map(enc).join("/")}`, { signal });
  } catch {
    throw new Error(FALLBACK_ERROR);
  }
  if (!res.ok) throw new Error(`画像（${key}）を取得できなかった。もう一度書き出す`);
  return res.blob();
}

export const errorText = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);
