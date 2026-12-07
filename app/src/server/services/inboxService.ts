import {
  type Draft,
  type DraftPayload,
  type DraftStatus,
  type InboxEntry,
  type InboxStatus,
  LIMITS,
  UPLOAD_TYPES,
  imageUrl,
} from "../../shared/domain";
import { AppError, notFound } from "../errors";
import type { ParsedDraftPayload } from "../validation";

type InboxRow = {
  id: string;
  image_key: string | null;
  width: number;
  height: number;
  status: InboxStatus;
  version: number;
  created_at: string;
};
export type DraftRow = {
  id: string;
  inbox_id: string;
  payload: string;
  status: DraftStatus;
  edited_by_owner: number;
  look_id: string | null;
};

// 登録案と、その登録案から作ったコーデの ID を一緒に取る
const DRAFT_SELECT = `
  SELECT d.id, d.inbox_id, d.payload, d.status, d.edited_by_owner, l.id AS look_id
  FROM drafts d LEFT JOIN looks l ON l.draft_id = d.id`;

function toDraft(row: DraftRow): Draft {
  return {
    id: row.id,
    status: row.status,
    editedByOwner: row.edited_by_owner === 1,
    payload: JSON.parse(row.payload) as DraftPayload,
    lookId: row.look_id,
  };
}

export class InboxService {
  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
  ) {}

  // 未整理の一覧。登録案は 1 回の問い合わせでまとめて取り、未整理ごとに振り分ける
  async list(): Promise<InboxEntry[]> {
    const [inboxResult, draftResult] = await this.db.batch([
      this.db.prepare("SELECT * FROM inbox WHERE status != 'discarded' ORDER BY created_at DESC, id"),
      this.db.prepare(`${DRAFT_SELECT} WHERE d.status != 'discarded' ORDER BY d.created_at, d.id`),
    ]);
    const drafts = new Map<string, Draft[]>();
    for (const row of (draftResult?.results ?? []) as DraftRow[]) {
      const list = drafts.get(row.inbox_id) ?? [];
      list.push(toDraft(row));
      drafts.set(row.inbox_id, list);
    }
    return ((inboxResult?.results ?? []) as InboxRow[]).map((row) => ({
      id: row.id,
      imageUrl: imageUrl(row.image_key),
      width: row.width,
      height: row.height,
      status: row.status,
      version: row.version,
      createdAt: row.created_at,
      drafts: drafts.get(row.id) ?? [],
    }));
  }

  async upload(file: File, width: number, height: number): Promise<{ id: string }> {
    if (!(UPLOAD_TYPES as readonly string[]).includes(file.type)) {
      throw new AppError(415, "JPEG・PNG・WebP の画像だけアップロードできる");
    }
    if (file.size === 0) throw new AppError(400, "画像が空になっている");
    if (file.size > LIMITS.uploadBytes) throw new AppError(413, "画像が大きすぎる（8MB まで）");
    const validSide = (n: number) => Number.isInteger(n) && n >= 1 && n <= LIMITS.imageSide;
    if (!validSide(width) || !validSide(height)) throw new AppError(400, "画像の大きさが正しくない");

    const id = crypto.randomUUID();
    const key = `inbox/${id}`;
    await this.images.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
    try {
      await this.db
        .prepare("INSERT INTO inbox (id, image_key, width, height) VALUES (?1, ?2, ?3, ?4)")
        .bind(id, key, width, height)
        .run();
    } catch (e) {
      // 行を作れなかったときは、保存した画像を残さない
      await this.images.delete(key);
      throw e;
    }
    return { id };
  }

  // 本人が手で登録案を作る
  async createDraft(inboxId: string, payload: ParsedDraftPayload): Promise<{ id: string }> {
    const inbox = await this.db.prepare("SELECT status FROM inbox WHERE id = ?1").bind(inboxId).first<{ status: InboxStatus }>();
    if (!inbox) throw notFound("未整理の画像");
    if (inbox.status === "discarded") throw new AppError(409, "破棄した画像には登録案を作れない");

    const id = crypto.randomUUID();
    await this.db.batch([
      this.db
        .prepare("INSERT INTO drafts (id, inbox_id, payload, edited_by_owner) VALUES (?1, ?2, ?3, 1)")
        .bind(id, inboxId, JSON.stringify(payload)),
      this.db.prepare("UPDATE inbox SET status = 'drafted', version = version + 1 WHERE id = ?1").bind(inboxId),
    ]);
    return { id };
  }

  // 本人が登録案を修正する。修正した登録案は、AI から上書きできなくなる
  async updateDraft(draftId: string, payload: ParsedDraftPayload): Promise<void> {
    const draft = await this.findDraft(draftId);
    if (!draft) throw notFound("登録案");
    if (draft.status !== "open") throw new AppError(409, "確定または破棄した登録案は修正できない");
    await this.db.batch([
      this.db
        .prepare(
          "UPDATE drafts SET payload = ?2, edited_by_owner = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status = 'open'",
        )
        .bind(draftId, JSON.stringify(payload)),
      this.db.prepare("UPDATE inbox SET version = version + 1 WHERE id = ?1").bind(draft.inbox_id),
    ]);
  }

  findDraft(draftId: string): Promise<DraftRow | null> {
    return this.db.prepare(`${DRAFT_SELECT} WHERE d.id = ?1`).bind(draftId).first<DraftRow>();
  }
}
