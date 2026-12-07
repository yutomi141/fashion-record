import {
  type Category,
  type Item,
  type LookDetail,
  type LookFilter,
  type LookSummary,
  type PieceItem,
  type Rect,
  SEASONS,
  type Season,
  type Slot,
  type SlotPiece,
  type WornPhoto,
  imageUrl,
} from "../../shared/domain";

// 絵の材料を付ける前のコーデ
type LookBase = Omit<LookSummary, "pieces">;
type WornRow = { id: string; image_key: string; worn_on: string | null; created_at: string };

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

export function toSummary(row: LookRow): LookBase {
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

// 枠と、そのお手本・代用のアイテムを、接頭辞つきの列（i_*, s_*）で取る
const SLOT_SELECT = `
  SELECT sl.id AS slot_id, sl.look_id, sl.position, ${itemColumns("i", "i_")}, ${itemColumns("s", "s_")}
  FROM slots sl
  JOIN items i ON i.id = sl.item_id
  LEFT JOIN items s ON s.id = sl.substitute_item_id`;

const toPieceItem = ({ id, category, name, imageUrl: url, crop, owned }: Item): PieceItem => ({ id, category, name, imageUrl: url, crop, owned });
const toPiece = (slot: Pick<Slot, "item" | "substitute">): SlotPiece => ({
  item: toPieceItem(slot.item),
  substitute: slot.substitute ? toPieceItem(slot.substitute) : null,
});

// 枠の行（SLOT_SELECT）を、コーデごとの絵の材料に振り分ける（行は位置の順に並んでいる前提）
function groupPieces(rows: Record<string, unknown>[]): Map<string, SlotPiece[]> {
  const byLook = new Map<string, SlotPiece[]>();
  for (const row of rows) {
    const item = pickItem(row, "i_");
    if (!item) continue;
    const list = byLook.get(String(row.look_id)) ?? [];
    list.push(toPiece({ item, substitute: pickItem(row, "s_") }));
    byLook.set(String(row.look_id), list);
  }
  return byLook;
}

const withPieces = (looks: LookBase[], pieces: Map<string, SlotPiece[]>): LookSummary[] =>
  looks.map((look) => ({ ...look, pieces: pieces.get(look.id) ?? [] }));

const toWornPhoto = (row: WornRow): WornPhoto => ({
  id: row.id,
  imageUrl: imageUrl(row.image_key) ?? "",
  wornOn: row.worn_on,
  createdAt: row.created_at,
});

// 接頭辞つきの列（i_id, s_id …）から、アイテム 1 件分を取り出す
function pickItem(row: Record<string, unknown>, prefix: string): Item | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) return null;
  const plain = Object.fromEntries(ITEM_COLUMNS.map((c) => [c, row[`${prefix}${c}`]]));
  return toItem(plain as ItemRow);
}

// 検索（AI のツール）の結果のコーデ。枠ごとのお手本・代用を含む
export type LookSearchHit = LookBase & { sourceAccount: string | null; sourceUrl: string | null; slots: Slot[] };
export type LookSearch = { season: Season | null; filter: LookFilter; title: string | null; limit: number };

// LIKE の特別な文字（% と _）を、そのままの文字として探せるようにする
export const likePattern = (text: string | null): string | null => (text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null);

export class LookQueries {
  constructor(private readonly db: D1Database) {}

  // 季節・揃い具合・名前の一部で探す。件数の合計と、上限までのコーデ（枠つき）を返す。
  // 枠は、出すコーデの分を 1 回の問い合わせでまとめて取る
  async search({ season, filter, title, limit }: LookSearch): Promise<{ total: number; looks: LookSearchHit[] }> {
    const where = `
      WHERE (?1 IS NULL OR EXISTS (SELECT 1 FROM look_seasons s WHERE s.look_id = l.id AND s.season = ?1))
        AND (?3 IS NULL OR l.title LIKE ?3 ESCAPE '\\')
      GROUP BY l.id
      ${PROGRESS_HAVING}`;
    const pattern = likePattern(title);
    const [countResult, lookResult] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n FROM (${LOOK_SELECT} ${where})`).bind(season, filter, pattern),
      this.db.prepare(`${LOOK_SELECT} ${where} ${LOOK_ORDER} LIMIT ?4`).bind(season, filter, pattern, limit),
    ]);
    const total = ((countResult?.results ?? []) as { n: number }[])[0]?.n ?? 0;
    const rows = (lookResult?.results ?? []) as LookRow[];
    if (rows.length === 0) return { total, looks: [] };
    const slotRows = await this.db
      .prepare(`${SLOT_SELECT} WHERE sl.look_id IN (SELECT value FROM json_each(?1)) ORDER BY sl.look_id, sl.position`)
      .bind(JSON.stringify(rows.map((row) => row.id)))
      .all<Record<string, unknown>>();
    const slots = new Map<string, Slot[]>();
    for (const row of slotRows.results) {
      const item = pickItem(row, "i_");
      if (!item) continue;
      const list = slots.get(String(row.look_id)) ?? [];
      list.push({ id: String(row.slot_id), position: Number(row.position), item, substitute: pickItem(row, "s_") });
      slots.set(String(row.look_id), list);
    }
    return {
      total,
      looks: rows.map((row) => ({ ...toSummary(row), sourceAccount: row.source_account, sourceUrl: row.source_url, slots: slots.get(row.id) ?? [] })),
    };
  }

  // 一覧。揃い具合は 1 回の問い合わせで集計し、絵の材料（枠とアイテム）は、
  // 一覧に出るコーデの分を 1 回の問い合わせでまとめて取る。コーデごとに問い合わせない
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
    const looks = results.map(toSummary);
    if (looks.length === 0) return [];
    const pieces = await this.db
      .prepare(`${SLOT_SELECT} WHERE sl.look_id IN (SELECT value FROM json_each(?1)) ORDER BY sl.look_id, sl.position`)
      .bind(JSON.stringify(looks.map((look) => look.id)))
      .all<Record<string, unknown>>();
    return withPieces(looks, groupPieces(pieces.results));
  }

  // あるアイテムをお手本か代用として使っているコーデの一覧を取る文（コーデと絵の材料の 2 つ）。
  // ほかの問い合わせと batch でまとめて流し、結果は usingItemResults で組み立てる
  usingItemStatements(itemId: string): [D1PreparedStatement, D1PreparedStatement] {
    const using = "SELECT look_id FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1";
    return [
      this.db.prepare(`${LOOK_SELECT} WHERE l.id IN (${using}) GROUP BY l.id ${LOOK_ORDER}`).bind(itemId),
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id IN (${using}) ORDER BY sl.look_id, sl.position`).bind(itemId),
    ];
  }

  static usingItemResults(lookResult: D1Result | undefined, pieceResult: D1Result | undefined): LookSummary[] {
    const looks = ((lookResult?.results ?? []) as LookRow[]).map(toSummary);
    return withPieces(looks, groupPieces((pieceResult?.results ?? []) as Record<string, unknown>[]));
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
    const [lookResult, slotResult, wornResult] = await this.db.batch([
      this.db.prepare(`${LOOK_SELECT} WHERE l.id = ?1 GROUP BY l.id`).bind(id),
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id = ?1 ORDER BY sl.position`).bind(id),
      this.wornStatement(id),
    ]);
    const look = (lookResult?.results as LookRow[] | undefined)?.[0];
    if (!look) return null;
    const slots: Slot[] = ((slotResult?.results ?? []) as Record<string, unknown>[]).flatMap((row) => {
      const item = pickItem(row, "i_");
      if (!item) return [];
      return [{ id: String(row.slot_id), position: Number(row.position), item, substitute: pickItem(row, "s_") }];
    });
    return {
      ...toSummary(look),
      pieces: slots.map(toPiece),
      sourceAccount: look.source_account,
      sourceUrl: look.source_url,
      slots,
      wornPhotos: ((wornResult?.results ?? []) as WornRow[]).map(toWornPhoto),
    };
  }

  // 着た写真の一覧。着た日の新しい順（日付の無いものは後ろ）、同じ日は追加した順の新しいほうから
  async wornPhotos(lookId: string): Promise<WornPhoto[]> {
    const { results } = await this.wornStatement(lookId).all<WornRow>();
    return results.map(toWornPhoto);
  }

  private wornStatement(lookId: string): D1PreparedStatement {
    return this.db
      .prepare(
        `SELECT id, image_key, worn_on, created_at FROM worn_photos WHERE look_id = ?1
         ORDER BY worn_on IS NULL, worn_on DESC, created_at DESC, id`,
      )
      .bind(lookId);
  }
}
