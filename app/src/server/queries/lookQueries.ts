import {
  type Category,
  type Item,
  type LookDetail,
  type LookFilter,
  type LookSummary,
  type Rect,
  SEASONS,
  type Season,
  type Slot,
  imageUrl,
} from "../../shared/domain";

export type LookRow = {
  id: string;
  title: string;
  image_key: string | null;
  crop_x: number;
  crop_y: number;
  crop_w: number;
  crop_h: number;
  source_account: string | null;
  source_url: string | null;
  seasons: string | null;
  total: number;
  filled: number | null;
};

export type ItemRow = {
  id: string;
  category: Category;
  subcategory: string | null;
  brand: string | null;
  name: string;
  color: string | null;
  size: string | null;
  price: number | null;
  product_url: string | null;
  image_key: string | null;
  crop_x: number | null;
  crop_y: number | null;
  crop_w: number | null;
  crop_h: number | null;
  owned: number;
};

// 揃った枠の数は「代用がある、またはお手本を所有している」枠を数える
const TOTAL_EXPR = "COUNT(sl.id)";
const FILLED_EXPR = "COALESCE(SUM(CASE WHEN sl.substitute_item_id IS NOT NULL OR i.owned = 1 THEN 1 ELSE 0 END), 0)";
// 「あと1点」は、揃っていない枠がちょうどこの数のコーデ
const ONE_LEFT = 1;

const LOOK_SELECT = `
  SELECT l.id, l.title, l.image_key, l.crop_x, l.crop_y, l.crop_w, l.crop_h, l.source_account, l.source_url,
    (SELECT group_concat(s.season) FROM look_seasons s WHERE s.look_id = l.id) AS seasons,
    ${TOTAL_EXPR} AS total,
    ${FILLED_EXPR} AS filled
  FROM looks l
  LEFT JOIN slots sl ON sl.look_id = l.id
  LEFT JOIN items i ON i.id = sl.item_id`;

// 揃い具合の絞り込み。枠が 0 件のコーデは「揃った」に入れない
const PROGRESS_HAVING = `
  HAVING ?2 = 'all'
    OR (?2 = 'complete' AND ${TOTAL_EXPR} > 0 AND ${FILLED_EXPR} = ${TOTAL_EXPR})
    OR (?2 = 'oneLeft' AND ${TOTAL_EXPR} - ${FILLED_EXPR} = ${ONE_LEFT})`;

const LOOK_ORDER = "ORDER BY l.created_at DESC, l.id";

const ITEM_COLUMNS = [
  "id", "category", "subcategory", "brand", "name", "color", "size", "price",
  "product_url", "image_key", "crop_x", "crop_y", "crop_w", "crop_h", "owned",
] as const;
const itemColumns = (alias: string, prefix: string) => ITEM_COLUMNS.map((c) => `${alias}.${c} AS ${prefix}${c}`).join(", ");

function toSeasons(csv: string | null): Season[] {
  const found = new Set((csv ?? "").split(","));
  return SEASONS.filter((s) => found.has(s));
}

export function toSummary(row: LookRow): LookSummary {
  return {
    id: row.id,
    title: row.title,
    imageUrl: imageUrl(row.image_key),
    crop: { x: row.crop_x, y: row.crop_y, w: row.crop_w, h: row.crop_h },
    seasons: toSeasons(row.seasons),
    total: row.total,
    filled: row.filled ?? 0,
  };
}

export const ITEM_SELECT = `SELECT ${ITEM_COLUMNS.join(", ")} FROM items`;

export function toItem(row: ItemRow): Item {
  const crop: Rect | null =
    row.crop_x === null || row.crop_y === null || row.crop_w === null || row.crop_h === null
      ? null
      : { x: row.crop_x, y: row.crop_y, w: row.crop_w, h: row.crop_h };
  return {
    id: row.id,
    category: row.category,
    subcategory: row.subcategory,
    brand: row.brand,
    name: row.name,
    color: row.color,
    size: row.size,
    price: row.price,
    productUrl: row.product_url,
    imageUrl: imageUrl(row.image_key),
    crop,
    owned: row.owned === 1,
  };
}

// 接頭辞つきの列（i_id, s_id …）から、アイテム 1 件分を取り出す
function pickItem(row: Record<string, unknown>, prefix: string): Item | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) return null;
  const plain = Object.fromEntries(ITEM_COLUMNS.map((c) => [c, row[`${prefix}${c}`]]));
  return toItem(plain as ItemRow);
}

export class LookQueries {
  constructor(private readonly db: D1Database) {}

  // 一覧。コーデごとの枠やアイテムを 1 件ずつ問い合わせず、1 回の問い合わせで集計する
  async list(season: Season | null, filter: LookFilter = "all"): Promise<LookSummary[]> {
    const { results } = await this.db
      .prepare(
        `${LOOK_SELECT}
         WHERE (?1 IS NULL OR EXISTS (SELECT 1 FROM look_seasons s WHERE s.look_id = l.id AND s.season = ?1))
         GROUP BY l.id
         ${PROGRESS_HAVING}
         ${LOOK_ORDER}`,
      )
      .bind(season, filter)
      .all<LookRow>();
    return results.map(toSummary);
  }

  // あるアイテムをお手本か代用として使っているコーデの一覧を取る文。ほかの問い合わせと batch でまとめて流す
  usingItemStatement(itemId: string): D1PreparedStatement {
    return this.db
      .prepare(
        `${LOOK_SELECT}
         WHERE l.id IN (SELECT look_id FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1)
         GROUP BY l.id
         ${LOOK_ORDER}`,
      )
      .bind(itemId);
  }

  async seasonCounts(): Promise<Record<Season, number>> {
    const { results } = await this.db
      .prepare("SELECT season, COUNT(*) AS n FROM look_seasons GROUP BY season")
      .all<{ season: Season; n: number }>();
    const counts: Record<Season, number> = { spring: 0, summer: 0, autumn: 0, winter: 0 };
    for (const row of results) counts[row.season] = row.n;
    return counts;
  }

  async find(id: string): Promise<LookDetail | null> {
    const [lookResult, slotResult] = await this.db.batch([
      this.db.prepare(`${LOOK_SELECT} WHERE l.id = ?1 GROUP BY l.id`).bind(id),
      this.db
        .prepare(
          `SELECT sl.id AS slot_id, sl.position, ${itemColumns("i", "i_")}, ${itemColumns("s", "s_")}
           FROM slots sl
           JOIN items i ON i.id = sl.item_id
           LEFT JOIN items s ON s.id = sl.substitute_item_id
           WHERE sl.look_id = ?1
           ORDER BY sl.position`,
        )
        .bind(id),
    ]);
    const look = (lookResult?.results as LookRow[] | undefined)?.[0];
    if (!look) return null;
    const slots: Slot[] = ((slotResult?.results ?? []) as Record<string, unknown>[]).flatMap((row) => {
      const item = pickItem(row, "i_");
      if (!item) return [];
      return [{ id: String(row.slot_id), position: Number(row.position), item, substitute: pickItem(row, "s_") }];
    });
    return { ...toSummary(look), sourceAccount: look.source_account, sourceUrl: look.source_url, slots };
  }
}
