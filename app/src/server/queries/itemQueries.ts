import type { Category, Item, ItemDetail, ItemSummary, OwnershipFilter } from "../../shared/domain";
import { ITEM_SELECT, type ItemRow, LookQueries, toItem } from "./lookQueries";

type ItemSummaryRow = ItemRow & { look_count: number };

// 所有の絞り込みを、items.owned の値に置き換える（null は絞り込まない）
const OWNED_VALUE: Record<OwnershipFilter, number | null> = { all: null, owned: 1, wanted: 0 };

export class ItemQueries {
  constructor(private readonly db: D1Database) {}

  // 一覧。使っているコーデの件数は、枠をお手本と代用の 2 通りで (アイテム, コーデ) の組にし、
  // UNION で同じ組を 1 つにまとめてから数える。アイテムごとに問い合わせない
  async list(category: Category | null, ownership: OwnershipFilter): Promise<ItemSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT it.*, COALESCE(u.look_count, 0) AS look_count
         FROM items it
         LEFT JOIN (
           SELECT item_id, COUNT(*) AS look_count FROM (
             SELECT item_id, look_id FROM slots
             UNION
             SELECT substitute_item_id AS item_id, look_id FROM slots WHERE substitute_item_id IS NOT NULL
           ) GROUP BY item_id
         ) u ON u.item_id = it.id
         WHERE (?1 IS NULL OR it.category = ?1) AND (?2 IS NULL OR it.owned = ?2)
         ORDER BY it.created_at DESC, it.id`,
      )
      .bind(category, OWNED_VALUE[ownership])
      .all<ItemSummaryRow>();
    return results.map((row) => ({ ...toItem(row), lookCount: row.look_count }));
  }

  async find(id: string): Promise<Item | null> {
    const row = await this.db.prepare(`${ITEM_SELECT} WHERE id = ?1`).bind(id).first<ItemRow>();
    return row ? toItem(row) : null;
  }

  // 詳細。アイテム・枠での使われ方・使っているコーデの一覧を、1 回の batch で取る
  async detail(id: string): Promise<ItemDetail | null> {
    const [usingLooks, usingPieces] = new LookQueries(this.db).usingItemStatements(id);
    const [itemResult, usageResult, lookResult, pieceResult] = await this.db.batch([
      this.db.prepare(`${ITEM_SELECT} WHERE id = ?1`).bind(id),
      this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN item_id = ?1 THEN 1 ELSE 0 END), 0) AS model_slots,
             COALESCE(SUM(CASE WHEN substitute_item_id = ?1 THEN 1 ELSE 0 END), 0) AS substitute_slots
           FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1`,
        )
        .bind(id),
      usingLooks,
      usingPieces,
    ]);
    const row = (itemResult?.results as ItemRow[] | undefined)?.[0];
    if (!row) return null;
    const usage = (usageResult?.results as { model_slots: number; substitute_slots: number }[] | undefined)?.[0];
    return {
      ...toItem(row),
      looks: LookQueries.usingItemResults(lookResult, pieceResult),
      modelSlotCount: usage?.model_slots ?? 0,
      substituteSlotCount: usage?.substitute_slots ?? 0,
    };
  }
}
