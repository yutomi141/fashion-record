import type { Category, ImageSource, Item, ItemDetail, ItemSummary, OwnershipFilter, SourcePost, WearStats } from "../../shared/domain";
import type { MatchTarget } from "../../shared/itemMatch";
import { ITEM_SELECT, ITEM_WEAR_STATS, type ItemRow, LookQueries, likePattern, toItem } from "./lookQueries";

export type ItemSearch = {
  brand: string | null;
  name: string | null;
  category: Category | null;
  owned: boolean | null;
  imageSource?: ImageSource | null;
  limit: number;
};
export type ItemSearchHit = Item & WearStats & { imageSource: ImageSource };

// 画像の出どころ（別名 it の items の行の image_key から決める）。商品画像の記録は image_key に一意の索引があるので、
// 行ごとの確かめは索引で済む（アイテムごとに問い合わせない）
const IMAGE_SOURCE_EXPR = `CASE
  WHEN it.image_key IS NULL THEN 'none'
  WHEN EXISTS (SELECT 1 FROM product_images p WHERE p.image_key = it.image_key) THEN 'product'
  WHEN it.image_key LIKE 'inbox/%' THEN 'post'
  ELSE 'owner' END`;

type WearStatsRow = { wear_count: number | null; last_worn_on: string | null };
type ItemSummaryRow = ItemRow & { look_count: number } & WearStatsRow;

const toWearStats = (row: WearStatsRow | undefined): WearStats => ({ wearCount: row?.wear_count ?? 0, lastWornOn: row?.last_worn_on ?? null });

// 所有の絞り込みを、items.owned の値に置き換える（null は絞り込まない）
const OWNED_VALUE: Record<OwnershipFilter, number | null> = { all: null, owned: 1, wanted: 0 };

export class ItemQueries {
  constructor(private readonly db: D1Database) {}

  // 一覧（「枠だけ」のアイテムは出さない）。使っているコーデの件数は、枠をお手本と代用の 2 通りで (アイテム, コーデ) の組にし、
  // UNION で同じ組を 1 つにまとめてから数える。アイテムごとに問い合わせない
  async list(category: Category | null, ownership: OwnershipFilter): Promise<ItemSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT it.*, COALESCE(u.look_count, 0) AS look_count, ws.wear_count, ws.last_worn_on
         FROM items it
         LEFT JOIN (${ITEM_WEAR_STATS}) ws ON ws.wear_item_id = it.id
         LEFT JOIN (
           SELECT item_id, COUNT(*) AS look_count FROM (
             SELECT item_id, look_id FROM slots
             UNION
             SELECT substitute_item_id AS item_id, look_id FROM slots WHERE substitute_item_id IS NOT NULL
           ) GROUP BY item_id
         ) u ON u.item_id = it.id
         WHERE it.frame = 0 AND (?1 IS NULL OR it.category = ?1) AND (?2 IS NULL OR it.owned = ?2)
         ORDER BY it.created_at DESC, it.id`,
      )
      .bind(category, OWNED_VALUE[ownership])
      .all<ItemSummaryRow>();
    return results.map((row) => ({ ...toItem(row), lookCount: row.look_count, ...toWearStats(row) }));
  }

  // ブランド・名前の一部・種類・所有・画像の出どころで探す（AI のツール。「枠だけ」のアイテムは出さない）。件数の合計と、上限までのアイテムを返す
  async search({ brand, name, category, owned, imageSource = null, limit }: ItemSearch): Promise<{ total: number; items: ItemSearchHit[] }> {
    const where = `
      WHERE it.frame = 0 AND (?1 IS NULL OR it.brand LIKE ?1 ESCAPE '\\') AND (?2 IS NULL OR it.name LIKE ?2 ESCAPE '\\')
        AND (?3 IS NULL OR it.category = ?3) AND (?4 IS NULL OR it.owned = ?4)
        AND (?6 IS NULL OR ${IMAGE_SOURCE_EXPR} = ?6)`;
    const params = [likePattern(brand), likePattern(name), category, owned === null ? null : owned ? 1 : 0, limit, imageSource];
    const [countResult, itemResult] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n FROM items it ${where}`).bind(...params),
      this.db
        .prepare(
          `SELECT it.*, ws.wear_count, ws.last_worn_on, ${IMAGE_SOURCE_EXPR} AS image_source
           FROM items it LEFT JOIN (${ITEM_WEAR_STATS}) ws ON ws.wear_item_id = it.id
           ${where} ORDER BY it.created_at DESC, it.id LIMIT ?5`,
        )
        .bind(...params),
    ]);
    return {
      total: ((countResult?.results ?? []) as { n: number }[])[0]?.n ?? 0,
      items: ((itemResult?.results ?? []) as (ItemRow & WearStatsRow & { image_source: ImageSource })[]).map((row) => ({
        ...toItem(row),
        ...toWearStats(row),
        imageSource: row.image_source,
      })),
    };
  }

  // 同じ・似たアイテムの照合に使う、すべてのアイテム（「枠だけ」を除く）の種類・ブランド・名前・色（1 回の問い合わせ）。古い順
  async matchTargets(): Promise<MatchTarget[]> {
    const { results } = await this.db
      .prepare("SELECT id, category, brand, name, color FROM items WHERE frame = 0 ORDER BY created_at, id")
      .all<MatchTarget>();
    return results;
  }

  async find(id: string): Promise<Item | null> {
    const row = await this.db.prepare(`${ITEM_SELECT} WHERE id = ?1`).bind(id).first<ItemRow>();
    return row ? toItem(row) : null;
  }

  // 詳細。アイテム・枠での使われ方・使っているコーデの一覧を、1 回の batch で取る
  async detail(id: string): Promise<ItemDetail | null> {
    const [usingLooks, usingPieces, usingTags] = new LookQueries(this.db).usingItemStatements(id);
    const [itemResult, usageResult, wearResult, sourceResult, lookResult, pieceResult, tagResult] = await this.db.batch([
      this.db.prepare(`${ITEM_SELECT} WHERE id = ?1`).bind(id),
      this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN item_id = ?1 THEN 1 ELSE 0 END), 0) AS model_slots,
             COALESCE(SUM(CASE WHEN substitute_item_id = ?1 THEN 1 ELSE 0 END), 0) AS substitute_slots
           FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1`,
        )
        .bind(id),
      this.db.prepare(`SELECT wear_count, last_worn_on FROM (${ITEM_WEAR_STATS}) WHERE wear_item_id = ?1`).bind(id),
      // 元の投稿: お手本か代用として使っていて、投稿の URL があるコーデ（同じコーデは 1 回、新しい順）
      this.db
        .prepare(
          `SELECT l.id AS look_id, l.title, l.source_url FROM looks l
           WHERE l.source_url IS NOT NULL AND l.id IN (SELECT look_id FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1)
           ORDER BY l.created_at DESC, l.id`,
        )
        .bind(id),
      usingLooks,
      usingPieces,
      usingTags,
    ]);
    const row = (itemResult?.results as ItemRow[] | undefined)?.[0];
    if (!row) return null;
    const usage = (usageResult?.results as { model_slots: number; substitute_slots: number }[] | undefined)?.[0];
    return {
      ...toItem(row),
      looks: LookQueries.usingItemResults(lookResult, pieceResult, tagResult),
      modelSlotCount: usage?.model_slots ?? 0,
      substituteSlotCount: usage?.substitute_slots ?? 0,
      ...toWearStats((wearResult?.results as WearStatsRow[] | undefined)?.[0]),
      sourcePosts: ((sourceResult?.results ?? []) as { look_id: string; title: string; source_url: string }[]).map(
        (row): SourcePost => ({ lookId: row.look_id, title: row.title, sourceUrl: row.source_url }),
      ),
    };
  }
}
