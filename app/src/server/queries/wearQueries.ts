import type { LookWear } from "../../shared/domain";
import type { Actor } from "../services/activityLog";

export type WearSearch = { from: string; to: string; itemId: string | null; lookId: string | null; limit: number };

export type WearHit = {
  id: string;
  wornOn: string;
  lookId: string | null;
  lookTitle: string | null;
  note: string | null;
  actor: Actor;
  items: { id: string; brand: string | null; name: string }[];
};

type WearRow = { id: string; worn_on: string; look_id: string | null; look_title: string | null; note: string | null; actor: Actor };
type WearItemRow = { wear_id: string; id: string; brand: string | null; name: string };

const IDS_IN_JSON = "SELECT value FROM json_each(?1)";

type LookWearRow = { id: string; worn_on: string; actor: Actor; note: string | null; item_ids: string };

// 着た記録の読み取り（AI の search_wears と、コーデの詳細の着た日の一覧）
export class WearQueries {
  constructor(private readonly db: D1Database) {}

  // コーデの着た記録を、新しい日から順にすべて返す（同じ日の同じコーデは 1 つの記録なので、日の数だけ並ぶ）
  async forLook(lookId: string): Promise<LookWear[]> {
    const { results } = await this.db
      .prepare(
        `SELECT w.id, w.worn_on, w.actor, w.note,
           (SELECT json_group_array(wi.item_id) FROM wear_items wi WHERE wi.wear_id = w.id) AS item_ids
         FROM wears w WHERE w.look_id = ?1
         ORDER BY w.worn_on DESC, w.created_at DESC, w.id`,
      )
      .bind(lookId)
      .all<LookWearRow>();
    return results.map((row) => ({
      id: row.id,
      wornOn: row.worn_on,
      actor: row.actor,
      note: row.note,
      itemIds: JSON.parse(row.item_ids) as string[],
    }));
  }

  // 期間（from〜to、両端を含む）の着た記録を、新しい日から順に上限まで返す。itemId・lookId で絞り込める。
  // 着たアイテムは、出す記録の分を 1 回の問い合わせでまとめて取る
  async search({ from, to, itemId, lookId, limit }: WearSearch): Promise<{ total: number; wears: WearHit[] }> {
    const where = `
      WHERE w.worn_on BETWEEN ?1 AND ?2
        AND (?3 IS NULL OR w.look_id = ?3)
        AND (?4 IS NULL OR EXISTS (SELECT 1 FROM wear_items wi WHERE wi.wear_id = w.id AND wi.item_id = ?4))`;
    const params = [from, to, lookId, itemId];
    const [countResult, wearResult] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n FROM wears w ${where}`).bind(...params),
      this.db
        .prepare(
          `SELECT w.id, w.worn_on, w.look_id, l.title AS look_title, w.note, w.actor
           FROM wears w LEFT JOIN looks l ON l.id = w.look_id
           ${where}
           ORDER BY w.worn_on DESC, w.created_at DESC, w.id LIMIT ?5`,
        )
        .bind(...params, limit),
    ]);
    const total = ((countResult?.results ?? []) as { n: number }[])[0]?.n ?? 0;
    const rows = (wearResult?.results ?? []) as WearRow[];
    if (rows.length === 0) return { total, wears: [] };
    const { results: itemRows } = await this.db
      .prepare(
        `SELECT wi.wear_id, i.id, i.brand, i.name FROM wear_items wi JOIN items i ON i.id = wi.item_id
         WHERE wi.wear_id IN (${IDS_IN_JSON}) ORDER BY wi.wear_id, i.category, i.name, i.id`,
      )
      .bind(JSON.stringify(rows.map((row) => row.id)))
      .all<WearItemRow>();
    const items = new Map<string, WearHit["items"]>();
    for (const row of itemRows) {
      const list = items.get(row.wear_id) ?? [];
      list.push({ id: row.id, brand: row.brand, name: row.name });
      items.set(row.wear_id, list);
    }
    return {
      total,
      wears: rows.map((row) => ({
        id: row.id,
        wornOn: row.worn_on,
        lookId: row.look_id,
        lookTitle: row.look_title,
        note: row.note,
        actor: row.actor,
        items: items.get(row.id) ?? [],
      })),
    };
  }
}
