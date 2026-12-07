import {
  type DiscardReason,
  type DiscardSuggestion,
  type Draft,
  type DraftPayload,
  type InboxStatus,
  type ItemsDraftPayload,
  type LookDraftPayload,
  toDiscardSuggestion,
} from "../../shared/domain";

// 保存してある登録案の JSON を読む。種類は必ず付けて返す（種類を持つ前に保存した登録案はコーデ）。
// コーデの登録案で、タグを持つ前に保存したものは、タグを空の配列にそろえる
export function readDraftPayload(json: string): DraftPayload {
  const raw = JSON.parse(json) as { kind?: unknown };
  if (raw.kind === "items") {
    const payload = raw as ItemsDraftPayload;
    return { kind: "items", items: Array.isArray(payload.items) ? payload.items : [] };
  }
  const payload = raw as Omit<LookDraftPayload, "tags"> & { tags?: unknown };
  const tags = Array.isArray(payload.tags) ? payload.tags.filter((tag): tag is string => typeof tag === "string") : [];
  return { ...payload, kind: "look", tags };
}

export type InboxOverviewRow = {
  id: string;
  status: InboxStatus;
  version: number;
  width: number;
  height: number;
  createdAt: string;
  openDrafts: number;
  editedByOwner: boolean;
  // この未整理にまとめた、同じ投稿の情報用の 1 枚の ID
  infoInboxIds: string[];
  // AI の破棄の提案（無ければ null）
  discardSuggestion: DiscardSuggestion | null;
};

// 未整理 1 枚の未確定の登録案（AI の get_drafts）。payload は保存したまま（種類は必ず付く）
export type OpenDraftRow = Pick<Draft, "id" | "editedByOwner" | "payload"> & { createdAt: string; updatedAt: string };
export type InboxDrafts = { inbox: { id: string; status: InboxStatus; version: number; mergedInto: string | null }; drafts: OpenDraftRow[] };

export type InboxImageRow = {
  id: string;
  image_key: string | null;
  status: InboxStatus;
  version: number;
  width: number;
  height: number;
};

type OverviewDbRow = Omit<InboxOverviewRow, "editedByOwner" | "createdAt" | "openDrafts" | "infoInboxIds" | "discardSuggestion"> & {
  created_at: string;
  open_drafts: number;
  edited_by_owner: number;
  info_ids: string;
  discard_reason: DiscardReason | null;
  discard_note: string | null;
  discard_suggested_at: string | null;
};

// 未整理の読み取り（AI のツール向け）
export class InboxQueries {
  constructor(private readonly db: D1Database) {}

  // 状態ごとの件数と、読み取り待ち・登録案ありの未整理（古い順、上限まで）。登録済みと破棄は一覧に含めない
  async overview(limit: number): Promise<{ counts: Record<InboxStatus, number>; entries: InboxOverviewRow[] }> {
    const [countResult, entryResult] = await this.db.batch([
      // まとめた情報用の 1 枚は数えない（写真として使う未整理の一部として扱う）
      this.db.prepare("SELECT status, COUNT(*) AS n FROM inbox WHERE merged_into IS NULL GROUP BY status"),
      this.db
        .prepare(
          `SELECT i.id, i.status, i.version, i.width, i.height, i.created_at, i.discard_reason, i.discard_note, i.discard_suggested_at,
             (SELECT COUNT(*) FROM drafts d WHERE d.inbox_id = i.id AND d.status = 'open') AS open_drafts,
             EXISTS (SELECT 1 FROM drafts d WHERE d.inbox_id = i.id AND d.status = 'open' AND d.edited_by_owner = 1) AS edited_by_owner,
             (SELECT json_group_array(c.id) FROM inbox c WHERE c.merged_into = i.id AND c.status != 'discarded') AS info_ids
           FROM inbox i WHERE i.status IN ('waiting', 'drafted') AND i.merged_into IS NULL
           ORDER BY i.created_at, i.id LIMIT ?1`,
        )
        .bind(limit),
    ]);
    const counts: Record<InboxStatus, number> = { waiting: 0, drafted: 0, registered: 0, discarded: 0 };
    for (const row of (countResult?.results ?? []) as { status: InboxStatus; n: number }[]) counts[row.status] = row.n;
    const entries = ((entryResult?.results ?? []) as OverviewDbRow[]).map((row) => ({
      id: row.id,
      status: row.status,
      version: row.version,
      width: row.width,
      height: row.height,
      createdAt: row.created_at,
      openDrafts: row.open_drafts,
      editedByOwner: row.edited_by_owner === 1,
      infoInboxIds: JSON.parse(row.info_ids) as string[],
      discardSuggestion: toDiscardSuggestion(row),
    }));
    return { counts, entries };
  }

  // 未整理 1 枚と、その未確定の登録案（作成順）。画像は返さない。未整理が無ければ null
  async openDrafts(id: string): Promise<InboxDrafts | null> {
    const [inboxResult, draftResult] = await this.db.batch([
      this.db.prepare("SELECT id, status, version, merged_into FROM inbox WHERE id = ?1").bind(id),
      this.db
        .prepare("SELECT id, edited_by_owner, payload, created_at, updated_at FROM drafts WHERE inbox_id = ?1 AND status = 'open' ORDER BY created_at, id")
        .bind(id),
    ]);
    const inbox = ((inboxResult?.results ?? []) as { id: string; status: InboxStatus; version: number; merged_into: string | null }[])[0];
    if (!inbox) return null;
    const drafts = ((draftResult?.results ?? []) as { id: string; edited_by_owner: number; payload: string; created_at: string; updated_at: string }[]).map(
      (row) => ({
        id: row.id,
        editedByOwner: row.edited_by_owner === 1,
        payload: readDraftPayload(row.payload),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    );
    return { inbox: { id: inbox.id, status: inbox.status, version: inbox.version, mergedInto: inbox.merged_into }, drafts };
  }

  // 未整理 1 枚と、その未確定の登録案
  async withOpenDrafts(id: string): Promise<{ inbox: InboxImageRow; drafts: Pick<Draft, "id" | "editedByOwner" | "payload">[] } | null> {
    const [inboxResult, draftResult] = await this.db.batch([
      this.db.prepare("SELECT id, image_key, status, version, width, height FROM inbox WHERE id = ?1").bind(id),
      this.db.prepare("SELECT id, edited_by_owner, payload FROM drafts WHERE inbox_id = ?1 AND status = 'open' ORDER BY created_at, id").bind(id),
    ]);
    const inbox = ((inboxResult?.results ?? []) as InboxImageRow[])[0];
    if (!inbox) return null;
    const drafts = ((draftResult?.results ?? []) as { id: string; edited_by_owner: number; payload: string }[]).map((row) => ({
      id: row.id,
      editedByOwner: row.edited_by_owner === 1,
      payload: readDraftPayload(row.payload),
    }));
    return { inbox, drafts };
  }
}
