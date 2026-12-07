import {
  type Category,
  type DiscardReason,
  type DiscardSuggestion,
  type Draft,
  type DraftStatus,
  type InboxEntry,
  IMAGE_PREFIX,
  type InboxStatus,
  LIMITS,
  imageUrl,
  toDiscardSuggestion,
} from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { readDraftPayload } from "../queries/inboxQueries";
import type { ParsedDraftPayload } from "../validation";
import { activityStatement } from "./activityLog";
import { ImageStore } from "./imageStore";

type InboxRow = {
  id: string;
  image_key: string | null;
  width: number;
  height: number;
  status: InboxStatus;
  version: number;
  created_at: string;
  merged_into: string | null;
  discard_reason: DiscardReason | null;
  discard_note: string | null;
  discard_suggested_at: string | null;
};
export type DraftRow = {
  id: string;
  inbox_id: string;
  payload: string;
  status: DraftStatus;
  edited_by_owner: number;
  look_id: string | null;
};

// AI の保存の結果
export type SaveDraftsResult = { inboxId: string; version: number; draftIds: string[]; unchanged: boolean };

// 登録案と、その登録案から作ったコーデの ID を一緒に取る
const DRAFT_SELECT = `
  SELECT d.id, d.inbox_id, d.payload, d.status, d.edited_by_owner, l.id AS look_id
  FROM drafts d LEFT JOIN looks l ON l.draft_id = d.id`;

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

// 未整理の状態を、登録案の状態から決め直す。更新番号も進める。
// - 未確定の登録案が残っている → 登録案あり
// - 残っておらず、確定したものが 1 件以上 → 登録済み
// - どちらも無い → 読み取り待ち
// 破棄した未整理は、破棄のまま
export const REFRESH_INBOX_SQL = `
  UPDATE inbox SET version = version + 1,
    status = CASE
      WHEN status = 'discarded' THEN 'discarded'
      WHEN EXISTS (SELECT 1 FROM drafts WHERE inbox_id = ?1 AND status = 'open') THEN 'drafted'
      WHEN EXISTS (SELECT 1 FROM drafts WHERE inbox_id = ?1 AND status = 'confirmed') THEN 'registered'
      ELSE 'waiting'
    END
  WHERE id = ?1`;

const IMAGE_IN_USE = "この画像から登録したコーデがあるため、破棄できない（画像はコーデの写真として使っている）";

// まとめる情報用の 1 枚の確かめ方。AI は本人が修正した登録案のある 1 枚をまとめない。本人はまとめられる（その登録案は破棄する）
type InfoShotCheck = { allowOwnerEdited: boolean };

function toDraft(row: DraftRow): Draft {
  return {
    id: row.id,
    status: row.status,
    editedByOwner: row.edited_by_owner === 1,
    payload: readDraftPayload(row.payload),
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
    const rows = (inboxResult?.results ?? []) as InboxRow[];
    // まとめた側（情報用の 1 枚）は一覧に出さず、写真として使う未整理に付ける
    const infoShots = new Map<string, { id: string; imageUrl: string | null }[]>();
    for (const row of rows) {
      if (row.merged_into === null) continue;
      const list = infoShots.get(row.merged_into) ?? [];
      list.push({ id: row.id, imageUrl: imageUrl(row.image_key) });
      infoShots.set(row.merged_into, list);
    }
    return rows.filter((row) => row.merged_into === null).map((row) => ({
      id: row.id,
      imageUrl: imageUrl(row.image_key),
      width: row.width,
      height: row.height,
      status: row.status,
      version: row.version,
      createdAt: row.created_at,
      drafts: drafts.get(row.id) ?? [],
      infoShots: infoShots.get(row.id) ?? [],
      discardSuggestion: toDiscardSuggestion(row),
    }));
  }

  async upload(file: unknown, width: number, height: number): Promise<{ id: string }> {
    ImageStore.validate(file);
    const validSide = (n: number) => Number.isInteger(n) && n >= 1 && n <= LIMITS.imageSide;
    if (!validSide(width) || !validSide(height)) throw new AppError(400, "画像の大きさが正しくない");

    const id = crypto.randomUUID();
    // 行を作れなかったときは、保存した画像を残さない
    await new ImageStore(this.images).saveWith(IMAGE_PREFIX.inbox, file, (key) =>
      this.db.batch([
        this.db.prepare("INSERT INTO inbox (id, image_key, width, height) VALUES (?1, ?2, ?3, ?4)").bind(id, key, width, height),
        activityStatement(this.db, { type: "inbox_added", actor: "owner", inboxId: id }),
      ]),
    );
    return { id };
  }

  // 本人が手で登録案を作る
  async createDraft(inboxId: string, payload: ParsedDraftPayload): Promise<{ id: string }> {
    const inbox = await this.db.prepare("SELECT status FROM inbox WHERE id = ?1").bind(inboxId).first<{ status: InboxStatus }>();
    if (!inbox) throw notFound("未整理の画像");
    if (inbox.status === "discarded") throw new AppError(409, "破棄した画像には登録案を作れない");
    await this.assertReferences([payload], { items: false });

    const id = crypto.randomUUID();
    await this.db.batch([
      this.db
        .prepare("INSERT INTO drafts (id, inbox_id, payload, edited_by_owner) VALUES (?1, ?2, ?3, 1)")
        .bind(id, inboxId, JSON.stringify(payload)),
      this.db.prepare(REFRESH_INBOX_SQL).bind(inboxId),
      activityStatement(this.db, { type: "draft_saved", actor: "owner", inboxId, draftId: id, detail: { draftIds: [id], kind: payload.kind } }),
    ]);
    return { id };
  }

  // 本人が登録案を修正する。修正した登録案は、AI から上書きできなくなる
  async updateDraft(draftId: string, payload: ParsedDraftPayload): Promise<void> {
    const draft = await this.findDraft(draftId);
    if (!draft) throw notFound("登録案");
    if (draft.status !== "open") throw new AppError(409, "確定または破棄した登録案は修正できない");
    await this.assertReferences([payload], { items: false });
    const [updated] = await this.db.batch([
      this.db
        .prepare(`UPDATE drafts SET payload = ?2, edited_by_owner = 1, updated_at = ${NOW} WHERE id = ?1 AND status = 'open'`)
        .bind(draftId, JSON.stringify(payload)),
      this.db.prepare("UPDATE inbox SET version = version + 1 WHERE id = ?1").bind(draft.inbox_id),
      // 修正できたとき（登録案が未確定のまま）だけ記録する
      activityStatement(
        this.db,
        { type: "draft_saved", actor: "owner", inboxId: draft.inbox_id, draftId, detail: { draftIds: [draftId], kind: payload.kind } },
        "(SELECT status FROM drafts WHERE id = ?8) = 'open'",
        draftId,
      ),
    ]);
    if (!updated?.meta.changes) throw new AppError(409, "確定または破棄した登録案は修正できない");
  }

  // 登録案 1 件を破棄する。未整理の状態は、残りの登録案から決め直す。
  // すでに破棄してあれば何もしない（同じ操作を 2 回しても結果は同じ）
  async discardDraft(draftId: string): Promise<void> {
    const draft = await this.findDraft(draftId);
    if (!draft) throw notFound("登録案");
    if (draft.status === "discarded") return;
    if (draft.status === "confirmed") throw new AppError(409, "登録した登録案は破棄できない。コーデを削除する場合は、コーデの画面から行う");
    const [, discarded] = await this.db.batch([
      // 破棄の前に流し、未確定のときだけ記録する
      activityStatement(
        this.db,
        { type: "draft_discarded", actor: "owner", inboxId: draft.inbox_id, draftId },
        "(SELECT status FROM drafts WHERE id = ?8) = 'open'",
        draftId,
      ),
      this.db.prepare(`UPDATE drafts SET status = 'discarded', updated_at = ${NOW} WHERE id = ?1 AND status = 'open'`).bind(draftId),
      this.db.prepare(REFRESH_INBOX_SQL).bind(draft.inbox_id),
    ]);
    if (!discarded?.meta.changes) {
      const again = await this.findDraft(draftId);
      if (again?.status !== "discarded") throw new AppError(409, "登録した登録案は破棄できない");
    }
  }

  // 未整理 1 枚を破棄する。未確定の登録案もすべて破棄し、元の画像を消す。
  // 確定したコーデ（やそのアイテム）がこの画像を使っている場合は、何も変えずに 409 を返す
  async discardInbox(inboxId: string): Promise<void> {
    const row = await this.db
      .prepare(
        `SELECT i.status, i.image_key,
           EXISTS (SELECT 1 FROM drafts WHERE inbox_id = i.id AND status = 'confirmed')
             OR EXISTS (SELECT 1 FROM looks WHERE image_key = i.image_key)
             OR EXISTS (SELECT 1 FROM items WHERE image_key = i.image_key) AS in_use
         FROM inbox i WHERE i.id = ?1`,
      )
      .bind(inboxId)
      .first<{ status: InboxStatus; image_key: string | null; in_use: number }>();
    if (!row) throw notFound("未整理の画像");
    if (row.status === "discarded") return;
    if (row.in_use) throw new AppError(409, IMAGE_IN_USE);

    // 確かめた後に確定された場合に備えて、同じ条件を更新の中でも確かめる
    const notConfirmed = "NOT EXISTS (SELECT 1 FROM drafts WHERE inbox_id = ?1 AND status = 'confirmed')";
    const [, , updated] = await this.db.batch([
      // 破棄の前に流し、同じ条件のときだけ記録する
      activityStatement(
        this.db,
        { type: "inbox_discarded", actor: "owner", inboxId },
        `(SELECT status FROM inbox WHERE id = ?8) != 'discarded' AND ${notConfirmed.replaceAll("?1", "?8")}`,
        inboxId,
      ),
      this.db.prepare(`UPDATE drafts SET status = 'discarded', updated_at = ${NOW} WHERE inbox_id = ?1 AND status = 'open' AND ${notConfirmed}`).bind(inboxId),
      this.db
        .prepare(`UPDATE inbox SET status = 'discarded', image_key = NULL, version = version + 1 WHERE id = ?1 AND status != 'discarded' AND ${notConfirmed}`)
        .bind(inboxId),
    ]);
    if (!updated?.meta.changes) {
      const again = await this.db.prepare("SELECT status FROM inbox WHERE id = ?1").bind(inboxId).first<{ status: InboxStatus }>();
      if (again?.status === "discarded") return;
      throw new AppError(409, IMAGE_IN_USE);
    }
    // まとめてあった情報用の 1 枚も、一緒に破棄する（写真として使われることはない）
    const { results: infos } = await this.db
      .prepare("SELECT id, image_key FROM inbox WHERE merged_into = ?1 AND status != 'discarded'")
      .bind(inboxId)
      .all<{ id: string; image_key: string | null }>();
    if (infos.length > 0) {
      await this.db.batch([
        this.db.prepare(`UPDATE drafts SET status = 'discarded', updated_at = ${NOW} WHERE status = 'open' AND inbox_id IN (SELECT id FROM inbox WHERE merged_into = ?1)`).bind(inboxId),
        this.db.prepare("UPDATE inbox SET status = 'discarded', image_key = NULL, version = version + 1 WHERE merged_into = ?1 AND status != 'discarded'").bind(inboxId),
      ]);
    }
    await new ImageStore(this.images).removeOwned(IMAGE_PREFIX.inbox, [row.image_key, ...infos.map((info) => info.image_key)]);
  }

  // まとめた情報用の 1 枚を、別の未整理に戻す（AI が別の投稿の 1 枚をまとめてしまったとき）
  async separate(infoId: string): Promise<void> {
    const row = await this.db.prepare("SELECT merged_into FROM inbox WHERE id = ?1").bind(infoId).first<{ merged_into: string | null }>();
    if (!row) throw notFound("未整理の画像");
    if (row.merged_into === null) return;
    await this.db.batch([
      activityStatement(
        this.db,
        { type: "inbox_separated", actor: "owner", inboxId: infoId, detail: { from: row.merged_into } },
        "(SELECT merged_into FROM inbox WHERE id = ?8) IS NOT NULL",
        infoId,
      ),
      this.db.prepare("UPDATE inbox SET merged_into = NULL, version = version + 1 WHERE id = ?1").bind(infoId),
    ]);
  }

  // 本人が 2 枚を 1 件にまとめる（AI の save_drafts の infoInboxId と同じまとめ方）。
  // mainId は写真として使う未整理、infoId はアカウント名などが写った情報用の 1 枚。
  // 情報用の 1 枚の未確定の登録案は（本人が修正したものも）同じ batch で破棄し、両方の更新番号を進める
  async merge(mainId: string, infoId: string): Promise<void> {
    const main = await this.db.prepare("SELECT status, merged_into FROM inbox WHERE id = ?1").bind(mainId).first<{ status: InboxStatus; merged_into: string | null }>();
    if (!main) throw notFound("未整理の画像");
    if (main.status === "discarded") throw new AppError(409, "破棄した未整理にはまとめられない");
    if (main.merged_into !== null) throw new AppError(409, "この未整理は、別の未整理にまとめてある。まとめた先の未整理を選ぶ");
    const info = await this.checkInfoShot(mainId, infoId, { allowOwnerEdited: true });
    if (info.merged_into === mainId) return;

    // 確かめた後に状態が変わっていたら何もしない（どの文も同じ条件を持つ）
    const ready = `(SELECT merged_into FROM inbox WHERE id = ?2) IS NULL
      AND (SELECT status FROM inbox WHERE id = ?2) IN ('waiting', 'drafted')
      AND NOT EXISTS (SELECT 1 FROM inbox c WHERE c.merged_into = ?2)
      AND (SELECT merged_into FROM inbox WHERE id = ?1) IS NULL
      AND (SELECT status FROM inbox WHERE id = ?1) != 'discarded'`;
    const results = await this.db.batch([
      activityStatement(
        this.db,
        { type: "inbox_merged", actor: "owner", inboxId: mainId, detail: { infoInboxId: infoId } },
        ready.replaceAll("?1", "?8").replaceAll("?2", "?9"),
        mainId,
        infoId,
      ),
      this.db.prepare(`UPDATE drafts SET status = 'discarded', updated_at = ${NOW} WHERE inbox_id = ?2 AND status = 'open' AND ${ready}`).bind(mainId, infoId),
      this.db.prepare(`UPDATE inbox SET version = version + 1 WHERE id = ?1 AND ${ready}`).bind(mainId, infoId),
      this.db.prepare(`UPDATE inbox SET merged_into = ?1, status = 'waiting', version = version + 1 WHERE id = ?2 AND ${ready}`).bind(mainId, infoId),
    ]);
    if (!results.at(-1)?.meta.changes) throw new AppError(409, "まとめる途中で、ほかの操作が先に変更した。開き直してから、もう一度試す");
  }

  // AI が破棄を提案する。破棄はしない（本人が決める）。前の提案があれば置き換える。
  // 提案できるのは、読み取り待ちか登録案ありで、ほかの未整理にまとめていない未整理だけ
  async suggestDiscard(inboxId: string, reason: DiscardReason, note: string | null): Promise<DiscardSuggestion> {
    const row = await this.db.prepare("SELECT status, merged_into FROM inbox WHERE id = ?1").bind(inboxId).first<{ status: InboxStatus; merged_into: string | null }>();
    if (!row) throw notFound("未整理の画像");
    if (row.merged_into !== null) {
      throw new AppError(409, `この未整理は、同じ投稿の別の未整理（${row.merged_into}）にまとめてある。提案するならそちらにする`);
    }
    if (row.status !== "waiting" && row.status !== "drafted") throw new AppError(409, "破棄の提案は、読み取り待ちか登録案ありの未整理にだけできる");
    const allowed = "status IN ('waiting', 'drafted') AND merged_into IS NULL";
    const [updated] = await this.db.batch([
      this.db
        .prepare(`UPDATE inbox SET discard_reason = ?2, discard_note = ?3, discard_suggested_at = ${NOW} WHERE id = ?1 AND ${allowed}`)
        .bind(inboxId, reason, note),
      activityStatement(
        this.db,
        { type: "discard_suggested", actor: "agent", inboxId, detail: { reason, note } },
        `EXISTS (SELECT 1 FROM inbox WHERE id = ?8 AND ${allowed})`,
        inboxId,
      ),
    ]);
    if (!updated?.meta.changes) throw new AppError(409, "未整理の状態がほかの操作で変わったため、提案しなかった");
    const saved = await this.db
      .prepare("SELECT discard_reason, discard_note, discard_suggested_at FROM inbox WHERE id = ?1")
      .bind(inboxId)
      .first<{ discard_reason: DiscardReason | null; discard_note: string | null; discard_suggested_at: string | null }>();
    const suggestion = saved ? toDiscardSuggestion(saved) : null;
    if (!suggestion) throw notFound("未整理の画像");
    return suggestion;
  }

  // 破棄の提案を取り下げる（本人が「残す」を選んだ）。提案が無くても成功にする
  async clearDiscardSuggestion(inboxId: string): Promise<void> {
    const result = await this.db
      .prepare("UPDATE inbox SET discard_reason = NULL, discard_note = NULL, discard_suggested_at = NULL WHERE id = ?1")
      .bind(inboxId)
      .run();
    if (!result.meta.changes) throw notFound("未整理の画像");
  }

  // AI が登録案の一式を保存する。
  // - 更新番号が古い・本人が修正した登録案がある・確定済みの登録案がある場合は拒否する
  // - AI が作った未確定の登録案は、新しい一式で置き換える（増やさない）
  // - 今の登録案と同じ内容なら何も変えずに成功を返す（同じ呼び出しを 2 回しても結果が変わらない）
  // infoInboxId は、同じ投稿の、アカウント名などが写ったもう 1 枚の未整理。渡すと、この未整理にまとめる（一覧から消え、写真と登録案はこの未整理のものを使う）
  async saveAiDrafts(inboxId: string, expectedVersion: number, payloads: ParsedDraftPayload[], infoInboxId: string | null = null): Promise<SaveDraftsResult> {
    const [inboxResult, draftResult] = await this.db.batch([
      this.db.prepare("SELECT status, version, merged_into FROM inbox WHERE id = ?1").bind(inboxId),
      this.db.prepare(`${DRAFT_SELECT} WHERE d.inbox_id = ?1 AND d.status != 'discarded' ORDER BY d.created_at, d.id`).bind(inboxId),
    ]);
    const inbox = (inboxResult?.results as { status: InboxStatus; version: number; merged_into: string | null }[] | undefined)?.[0];
    if (!inbox) throw notFound("未整理の画像");
    if (inbox.status === "discarded") throw new AppError(409, "破棄した未整理には保存できない");
    if (inbox.merged_into !== null) {
      throw new AppError(409, `この未整理は、同じ投稿の別の未整理（${inbox.merged_into}）にまとめてある。登録案はそちらに保存する`);
    }
    const info = infoInboxId === null ? null : await this.checkInfoShot(inboxId, infoInboxId, { allowOwnerEdited: false });
    const drafts = (draftResult?.results ?? []) as DraftRow[];
    if (drafts.some((d) => d.status === "open" && d.edited_by_owner === 1)) {
      throw new AppError(409, "本人が修正した登録案があるため、この未整理には保存できない（AI は本人の修正を上書きしない）");
    }
    if (drafts.some((d) => d.status === "confirmed")) {
      throw new AppError(409, "登録済みの登録案（コーデかアイテム）がある未整理には保存できない（登録案の確定は本人がアプリで行う）");
    }

    const serialized = payloads.map((payload) => JSON.stringify(payload));
    const current = drafts.filter((d) => d.status === "open");
    const infoPending = info !== null && info.merged_into !== inboxId;
    if (!infoPending && current.length === serialized.length && current.every((d, i) => d.payload === serialized[i])) {
      return { inboxId, version: inbox.version, draftIds: current.map((d) => d.id), unchanged: true };
    }
    if (inbox.version !== expectedVersion) {
      throw new AppError(
        409,
        `更新番号が古い（渡した番号 ${expectedVersion}、今の番号 ${inbox.version}）。本人か別の AI が先に変更した。get_inbox_image で取り直してから保存する`,
      );
    }
    await this.assertReferences(payloads, { items: true });

    // どの文も「更新番号が渡した番号のまま」を条件にする。1 つの batch（トランザクション）なので、
    // 途中で誰かが変更していれば、どの文も何もしない
    const versionIs = "(SELECT version FROM inbox WHERE id = ?1) = ?2";
    const draftIds = payloads.map(() => crypto.randomUUID());
    // 登録案は作成日時の順に並ぶので、AI が渡した順に 1 ミリ秒ずつずらして並びを保つ
    const now = Date.now();
    const results = await this.db.batch([
      this.db.prepare(`DELETE FROM drafts WHERE inbox_id = ?1 AND status = 'open' AND edited_by_owner = 0 AND ${versionIs}`).bind(inboxId, expectedVersion),
      ...draftIds.map((id, i) =>
        this.db
          .prepare(`INSERT INTO drafts (id, inbox_id, payload, edited_by_owner, created_at, updated_at) SELECT ?3, ?1, ?4, 0, ?5, ?5 WHERE ${versionIs}`)
          .bind(inboxId, expectedVersion, id, serialized[i], new Date(now + i).toISOString()),
      ),
      // 情報用の 1 枚をまとめる。AI がその 1 枚に作った未確定の登録案は破棄する（本人が修正したものがあれば、先に断っている）
      ...(infoPending && infoInboxId !== null
        ? [
            this.db
              .prepare(`UPDATE drafts SET status = 'discarded', updated_at = ${NOW} WHERE inbox_id = ?3 AND status = 'open' AND edited_by_owner = 0 AND ${versionIs}`)
              .bind(inboxId, expectedVersion, infoInboxId),
            this.db
              .prepare(`UPDATE inbox SET merged_into = ?1, status = 'waiting', version = version + 1 WHERE id = ?3 AND merged_into IS NULL AND ${versionIs}`)
              .bind(inboxId, expectedVersion, infoInboxId),
            // まとめられたときだけ記録する
            activityStatement(
              this.db,
              { type: "inbox_merged", actor: "agent", inboxId, detail: { infoInboxId } },
              "(SELECT merged_into FROM inbox WHERE id = ?8) = ?9 AND (SELECT version FROM inbox WHERE id = ?9) = ?10",
              infoInboxId,
              inboxId,
              expectedVersion,
            ),
          ]
        : []),
      // 保存できたとき（更新番号が渡した番号のまま）だけ記録する。更新番号を進める前に流す
      activityStatement(
        this.db,
        { type: "draft_saved", actor: "agent", inboxId, draftId: draftIds.length === 1 ? draftIds[0] : null, detail: { draftIds } },
        "(SELECT version FROM inbox WHERE id = ?8) = ?9",
        inboxId,
        expectedVersion,
      ),
      this.db.prepare("UPDATE inbox SET status = 'drafted', version = version + 1 WHERE id = ?1 AND version = ?2").bind(inboxId, expectedVersion),
    ]);
    if (!results.at(-1)?.meta.changes) {
      throw new AppError(409, "保存の途中で、本人か別の AI が先に変更した。get_inbox_image で取り直してから保存する");
    }
    return { inboxId, version: expectedVersion + 1, draftIds, unchanged: false };
  }

  // まとめる情報用の 1 枚を確かめる。まとめられるのは、まだ登録しておらず、本人が直した登録案も無く、
  // ほかの未整理にまとめられておらず、自分にもまとめられた 1 枚が無い未整理だけ（2 段にしない）
  private async checkInfoShot(inboxId: string, infoId: string, { allowOwnerEdited }: InfoShotCheck): Promise<{ merged_into: string | null }> {
    if (infoId === inboxId) throw new AppError(400, "infoInboxId には、写真として使う未整理とは別の未整理の ID を渡す");
    const info = await this.db
      .prepare(
        `SELECT i.status, i.merged_into,
           EXISTS (SELECT 1 FROM drafts WHERE inbox_id = i.id AND status = 'open' AND edited_by_owner = 1) AS edited,
           EXISTS (SELECT 1 FROM inbox c WHERE c.merged_into = i.id) AS has_children
         FROM inbox i WHERE i.id = ?1`,
      )
      .bind(infoId)
      .first<{ status: InboxStatus; merged_into: string | null; edited: number; has_children: number }>();
    if (!info) throw notFound("infoInboxId の未整理");
    if (info.status === "discarded") throw new AppError(409, "infoInboxId の未整理は破棄してある");
    if (info.status === "registered") throw new AppError(409, "infoInboxId の未整理は登録済みなので、まとめられない");
    if (info.merged_into !== null && info.merged_into !== inboxId) throw new AppError(409, `infoInboxId の未整理は、すでに別の未整理（${info.merged_into}）にまとめてある`);
    if (info.has_children) throw new AppError(409, "infoInboxId の未整理には、ほかの 1 枚がまとめてある。写真として使うのはそちらにする");
    if (info.edited && !allowOwnerEdited) throw new AppError(409, "infoInboxId の未整理には本人が修正した登録案があるため、まとめない");
    return { merged_into: info.merged_into };
  }

  findDraft(draftId: string): Promise<DraftRow | null> {
    return this.db.prepare(`${DRAFT_SELECT} WHERE d.id = ?1`).bind(draftId).first<DraftRow>();
  }

  // 登録案が指す登録済みのアイテムと、取り込んだ商品画像が、実際にあることを確かめる。
  // 本人の登録案は、アイテムが後で消えても確定のときに理由つきで止まるので、商品画像だけを確かめる
  private async assertReferences(payloads: ParsedDraftPayload[], check: { items: boolean }): Promise<void> {
    const itemIds = new Set<string>();
    const imageKeys = new Set<string>();
    // 代用の候補（AI の保存のときだけ確かめる。本人の保存では、AI が付けた候補をそのまま残し、確定のときに確かめ直す）
    const suggestions: { model: { id: string } | { category: Category }; substituteId: string }[] = [];
    for (const payload of payloads) {
      for (const item of payload.items) {
        if ("existingItemId" in item) {
          if (check.items) itemIds.add(item.existingItemId);
        }
        else if (item.imageKey) imageKeys.add(item.imageKey);
        if (check.items && payload.kind === "look" && "suggestedSubstituteId" in item && item.suggestedSubstituteId) {
          itemIds.add(item.suggestedSubstituteId);
          suggestions.push({
            model: "existingItemId" in item ? { id: item.existingItemId } : { category: item.category },
            substituteId: item.suggestedSubstituteId,
          });
        }
      }
    }
    if (itemIds.size === 0 && imageKeys.size === 0) return;
    const [itemResult, imageResult] = await this.db.batch([
      this.db.prepare("SELECT id, category, owned FROM items WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify([...itemIds])),
      this.db.prepare("SELECT image_key FROM product_images WHERE image_key IN (SELECT value FROM json_each(?1))").bind(JSON.stringify([...imageKeys])),
    ]);
    const foundItems = new Map(((itemResult?.results ?? []) as { id: string; category: Category; owned: number }[]).map((r) => [r.id, r]));
    const missingItem = [...itemIds].find((id) => !foundItems.has(id));
    if (missingItem) throw new AppError(409, `登録済みのアイテム「${missingItem}」が見つからない。search_items か一覧で ID を確かめる`);
    for (const { model, substituteId } of suggestions) {
      const substitute = foundItems.get(substituteId);
      const modelItem = "id" in model ? foundItems.get(model.id) : undefined;
      const modelCategory = "id" in model ? modelItem?.category : model.category;
      if (!substitute) continue;
      if (substitute.owned !== 1) throw new AppError(409, `代用の候補「${substituteId}」は本人が所有していない。search_items の owned: true で探す`);
      if ("id" in model && model.id === substituteId) throw new AppError(409, "代用の候補に、お手本のアイテムそのものは入れられない");
      if (modelItem?.owned === 1) throw new AppError(409, `登録済みのアイテム「${modelItem.id}」は本人が所有しているので、代用の候補は要らない（suggestedSubstituteId を外す）`);
      if (modelCategory !== substitute.category) throw new AppError(409, `代用の候補「${substituteId}」は、お手本と同じ種類のアイテムにする`);
    }
    const foundImages = new Set(((imageResult?.results ?? []) as { image_key: string }[]).map((r) => r.image_key));
    const missingImage = [...imageKeys].find((key) => !foundImages.has(key));
    if (missingImage) throw new AppError(409, `商品画像「${missingImage}」は取り込まれていない。import_product_image が返したキーを使う`);
  }
}
