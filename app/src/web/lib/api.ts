import type { ApiKeySummary, ConnectionsResponse, DraftPayload, InboxEntry, LookDetail, LooksResponse, Season } from "../../shared/domain";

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

export const api = {
  looks: (season: Season) => request<LooksResponse>(`/api/looks?season=${season}`),
  look: (id: string) => request<LookDetail>(`/api/looks/${encodeURIComponent(id)}`),
  inbox: () => request<{ inbox: InboxEntry[] }>("/api/inbox"),
  upload: (image: Blob, width: number, height: number) => {
    const form = new FormData();
    form.set("image", image, "shot");
    form.set("width", String(width));
    form.set("height", String(height));
    return request<{ id: string }>("/api/inbox", { method: "POST", body: form });
  },
  createDraft: (inboxId: string, payload: DraftPayload) =>
    request<{ id: string }>(`/api/inbox/${encodeURIComponent(inboxId)}/drafts`, sendJson("POST", payload)),
  confirmDraft: (draftId: string) => request<{ lookId: string }>(`/api/drafts/${encodeURIComponent(draftId)}/confirm`, sendJson("POST")),
  connections: () => request<ConnectionsResponse>("/api/connections"),
  createKey: (name: string) => request<ApiKeySummary & { key: string }>("/api/keys", sendJson("POST", { name })),
  revokeKey: (id: string) => request<{ ok: true }>(`/api/keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  revokeGrant: (id: string) => request<{ ok: true }>(`/api/grants/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
