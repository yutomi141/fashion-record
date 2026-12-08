// 操作の記録（activity テーブル）。AI が list_activity で「前回から何が変わったか」を読むために使う。
// 記録の文は、変更と同じ batch（1 つのトランザクション）に入れて流す。変更が失敗したら記録も残らない

export const ACTIVITY_TYPES = [
  "inbox_added",
  "inbox_merged",
  "inbox_separated",
  "draft_saved",
  "draft_confirmed",
  "draft_discarded",
  "inbox_discarded",
  "item_created",
  "look_created",
  "item_image_replaced",
  "discard_suggested",
  "look_tags_changed",
  "look_cover_changed",
  "substitute_suggested",
  "wear_logged",
  "item_merged",
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
// owner は本人（アプリの API）、agent は AI（MCP のツール）
export type Actor = "owner" | "agent";

export type ActivityInput = {
  type: ActivityType;
  actor: Actor;
  inboxId?: string | null;
  draftId?: string | null;
  itemIds?: readonly string[];
  lookIds?: readonly string[];
  detail?: Record<string, unknown> | null;
};

// 残す日数（毎日の Cron で、これより古い記録を消す）
export const ACTIVITY_KEEP_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

// 記録の文の、条件の引数が始まる番号（?1〜?7 は記録の値）
export const ACTIVITY_CONDITION_PARAM = 8;

// 記録を 1 行足す文。condition を渡すと、その条件が成り立つときだけ足す（同じ batch の中で、変更が起きたかを確かめるのに使う）。
// condition の中の引数は ?8 から番号を付け、conditionParams に順に渡す
export function activityStatement(db: D1Database, input: ActivityInput, condition?: string, ...conditionParams: unknown[]): D1PreparedStatement {
  const values = [
    input.type,
    input.actor,
    input.inboxId ?? null,
    input.draftId ?? null,
    JSON.stringify(input.itemIds ?? []),
    JSON.stringify(input.lookIds ?? []),
    input.detail ? JSON.stringify(input.detail) : null,
  ];
  return db
    .prepare(
      `INSERT INTO activity (type, actor, inbox_id, draft_id, item_ids, look_ids, detail)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${condition ?? "1"}`,
    )
    .bind(...values, ...conditionParams);
}

// 古い記録を消す。消した行の数を返す
export async function pruneActivity(db: D1Database, now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - ACTIVITY_KEEP_DAYS * DAY_MS).toISOString();
  const result = await db.prepare("DELETE FROM activity WHERE at < ?1").bind(before).run();
  return result.meta.changes ?? 0;
}
