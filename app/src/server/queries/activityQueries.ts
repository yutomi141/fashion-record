import type { Actor, ActivityType } from "../services/activityLog";

export type ActivityEvent = {
  type: ActivityType;
  at: string;
  actor: Actor;
  inboxId: string | null;
  draftId: string | null;
  itemIds: string[];
  lookIds: string[];
  detail: unknown;
};

type ActivityRow = {
  seq: number;
  at: string;
  type: ActivityType;
  actor: Actor;
  inbox_id: string | null;
  draft_id: string | null;
  item_ids: string;
  look_ids: string;
  detail: string | null;
};

const SELECT = "SELECT seq, at, type, actor, inbox_id, draft_id, item_ids, look_ids, detail FROM activity";

// 壊れた JSON は空として読む（記録は補足なので、読めなくても一覧は返す）
function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const toEvent = (row: ActivityRow): ActivityEvent => ({
  type: row.type,
  at: row.at,
  actor: row.actor,
  inboxId: row.inbox_id,
  draftId: row.draft_id,
  itemIds: parseJson<string[]>(row.item_ids, []),
  lookIds: parseJson<string[]>(row.look_ids, []),
  detail: parseJson<unknown>(row.detail, null),
});

export class ActivityQueries {
  constructor(private readonly db: D1Database) {}

  // since より後の記録を古い順に、上限まで返す。同じ時刻の記録の途中では切らない（最後の時刻の記録はすべて含める）。
  // truncated は、返した後にまだ記録があること。since は ISO 8601（UTC、ミリ秒つき）の文字
  async since(since: string, limit: number): Promise<{ events: ActivityEvent[]; truncated: boolean }> {
    const { results } = await this.db.prepare(`${SELECT} WHERE at > ?1 ORDER BY at, seq LIMIT ?2`).bind(since, limit).all<ActivityRow>();
    const last = results.at(-1);
    if (!last || results.length < limit) return { events: results.map(toEvent), truncated: false };
    const [restResult, moreResult] = await this.db.batch([
      this.db.prepare(`${SELECT} WHERE at = ?1 AND seq > ?2 ORDER BY seq`).bind(last.at, last.seq),
      this.db.prepare("SELECT EXISTS (SELECT 1 FROM activity WHERE at > ?1) AS more").bind(last.at),
    ]);
    const rest = (restResult?.results ?? []) as ActivityRow[];
    const more = ((moreResult?.results ?? []) as { more: number }[])[0]?.more === 1;
    return { events: [...results, ...rest].map(toEvent), truncated: more };
  }
}
