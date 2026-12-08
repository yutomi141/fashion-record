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
  type TagCount,
  type WornPhoto,
  imageUrl,
} from "../../shared/domain";

// 絵の材料とタグを付ける前のコーデ
type LookBase = Omit<LookSummary, "pieces" | "tags">;
type TagRow = { look_id: string; label: string };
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
  note: string | null;
  seasons: string | null;
  total: number;
  filled: number | null;
  wear_count: number;
  last_worn_on: string | null;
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
  note: string | null;
  frame: number;
};

// 揃った枠の数は「代用がある、手持ちのどれかで合わせる、またはお手本を所有している」枠を数える
const TOTAL_EXPR = "COUNT(sl.id)";
const FILLED_EXPR = "COALESCE(SUM(CASE WHEN sl.substitute_item_id IS NOT NULL OR sl.any_owned = 1 OR i.owned = 1 THEN 1 ELSE 0 END), 0)";
// 「あと1点」は、揃っていない枠がちょうどこの数のコーデ
const ONE_LEFT = 1;

// 着た回数（着た日の数）と最後に着た日を、コーデごと・アイテムごとに集計する。
// 一覧の問い合わせに結合して使い、コーデやアイテムごとに問い合わせない
const LOOK_WEAR_STATS = `
  SELECT look_id AS wear_look_id, COUNT(DISTINCT worn_on) AS wear_count, MAX(worn_on) AS last_worn_on
  FROM wears WHERE look_id IS NOT NULL GROUP BY look_id`;
export const ITEM_WEAR_STATS = `
  SELECT wi.item_id AS wear_item_id, COUNT(DISTINCT w.worn_on) AS wear_count, MAX(w.worn_on) AS last_worn_on
  FROM wear_items wi JOIN wears w ON w.id = wi.wear_id GROUP BY wi.item_id`;

// ws はコーデ 1 件に 1 行までなので、枠との結合で行が増えても MAX で 1 つに戻る
const LOOK_SELECT = `
  SELECT l.id, l.title, l.image_key, l.crop_x, l.crop_y, l.crop_w, l.crop_h, l.source_account, l.source_url, l.note,
    (SELECT group_concat(s.season) FROM look_seasons s WHERE s.look_id = l.id) AS seasons,
    ${TOTAL_EXPR} AS total,
    ${FILLED_EXPR} AS filled,
    COALESCE(MAX(ws.wear_count), 0) AS wear_count,
    MAX(ws.last_worn_on) AS last_worn_on
  FROM looks l
  LEFT JOIN slots sl ON sl.look_id = l.id
  LEFT JOIN items i ON i.id = sl.item_id
  LEFT JOIN (${LOOK_WEAR_STATS}) ws ON ws.wear_look_id = l.id`;

// 揃い具合の絞り込み。枠が 0 件のコーデは「揃った」に入れない
const PROGRESS_HAVING = `
  HAVING ?2 = 'all'
    OR (?2 = 'complete' AND ${TOTAL_EXPR} > 0 AND ${FILLED_EXPR} = ${TOTAL_EXPR})
    OR (?2 = 'oneLeft' AND ${TOTAL_EXPR} - ${FILLED_EXPR} = ${ONE_LEFT})`;

const LOOK_ORDER = "ORDER BY l.created_at DESC, l.id";

const ITEM_COLUMNS = [
  "id", "category", "subcategory", "brand", "name", "color", "size", "price",
  "product_url", "image_key", "crop_x", "crop_y", "crop_w", "crop_h", "owned", "note", "frame",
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
    wearCount: row.wear_count ?? 0,
    lastWornOn: row.last_worn_on ?? null,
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
    note: row.note ?? null,
    frame: row.frame === 1,
  };
}

// 枠と、そのお手本・代用・代用の候補のアイテムを、接頭辞つきの列（i_*, s_*, g_*）で取る
const SLOT_SELECT = `
  SELECT sl.id AS slot_id, sl.look_id, sl.position, sl.any_owned, sl.suggested_at, sl.suggested_note,
    ${itemColumns("i", "i_")}, ${itemColumns("s", "s_")}, ${itemColumns("g", "g_")}
  FROM slots sl
  JOIN items i ON i.id = sl.item_id
  LEFT JOIN items s ON s.id = sl.substitute_item_id
  LEFT JOIN items g ON g.id = sl.suggested_substitute_id`;

const toPieceItem = ({ id, category, brand, name, imageUrl: url, crop, owned }: Item): PieceItem => ({ id, category, brand, name, imageUrl: url, crop, owned });
const toPiece = (slot: Pick<Slot, "item" | "substitute" | "anyOwned">): SlotPiece => ({
  item: toPieceItem(slot.item),
  substitute: slot.substitute ? toPieceItem(slot.substitute) : null,
  anyOwned: slot.anyOwned,
});

// 枠の行（SLOT_SELECT）を、コーデごとの絵の材料に振り分ける（行は位置の順に並んでいる前提）
function groupPieces(rows: Record<string, unknown>[]): Map<string, SlotPiece[]> {
  const byLook = new Map<string, SlotPiece[]>();
  for (const row of rows) {
    const item = pickItem(row, "i_");
    if (!item) continue;
    const list = byLook.get(String(row.look_id)) ?? [];
    list.push(toPiece({ item, substitute: pickItem(row, "s_"), anyOwned: row.any_owned === 1 }));
    byLook.set(String(row.look_id), list);
  }
  return byLook;
}

// タグの行を、コーデごとに振り分ける（行はコーデの中の並び順に並んでいる前提）
function groupTags(rows: TagRow[]): Map<string, string[]> {
  const byLook = new Map<string, string[]>();
  for (const row of rows) {
    const list = byLook.get(row.look_id) ?? [];
    list.push(row.label);
    byLook.set(row.look_id, list);
  }
  return byLook;
}

const withPieces = (looks: LookBase[], pieces: Map<string, SlotPiece[]>, tags: Map<string, string[]>): LookSummary[] =>
  looks.map((look) => ({ ...look, pieces: pieces.get(look.id) ?? [], tags: tags.get(look.id) ?? [] }));

// タグの行を取る文の部品。コーデの中の並び順に並べる
const TAG_SELECT = "SELECT look_id, label FROM look_tags";
const TAG_ORDER = "ORDER BY look_id, position";
const IDS_IN_JSON = "SELECT value FROM json_each(?1)";

const toWornPhoto = (row: WornRow): WornPhoto => ({
  id: row.id,
  imageUrl: imageUrl(row.image_key) ?? "",
  wornOn: row.worn_on,
  createdAt: row.created_at,
});

// 枠の行（SLOT_SELECT）から、枠 1 つ分を組み立てる
function toSlot(row: Record<string, unknown>, item: Item): Slot {
  const suggested = pickItem(row, "g_");
  return {
    id: String(row.slot_id),
    position: Number(row.position),
    item,
    substitute: pickItem(row, "s_"),
    anyOwned: row.any_owned === 1,
    suggestion: suggested
      ? { item: suggested, note: typeof row.suggested_note === "string" ? row.suggested_note : null, suggestedAt: String(row.suggested_at ?? "") }
      : null,
  };
}

// 接頭辞つきの列（i_id, s_id …）から、アイテム 1 件分を取り出す
function pickItem(row: Record<string, unknown>, prefix: string): Item | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) return null;
  const plain = Object.fromEntries(ITEM_COLUMNS.map((c) => [c, row[`${prefix}${c}`]]));
  return toItem(plain as ItemRow);
}

// 検索（AI のツール）の結果のコーデ。枠ごとのお手本・代用を含む
export type LookSearchHit = LookBase & { sourceAccount: string | null; sourceUrl: string | null; note: string | null; slots: Slot[]; tags: string[] };
// tag は照合用の値（tagKey）。untagged は、タグの無いコーデだけにする
export type LookSearch = { season: Season | null; filter: LookFilter; title: string | null; tag: string | null; untagged?: boolean; limit: number };

// タグの絞り込み（?5 に照合用の値）
const TAG_CONDITION = "(?5 IS NULL OR EXISTS (SELECT 1 FROM look_tags t WHERE t.look_id = l.id AND t.tag_key = ?5))";
const SEASON_CONDITION = "(?1 IS NULL OR EXISTS (SELECT 1 FROM look_seasons s WHERE s.look_id = l.id AND s.season = ?1))";

// LIKE の特別な文字（% と _）を、そのままの文字として探せるようにする
export const likePattern = (text: string | null): string | null => (text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null);

export class LookQueries {
  constructor(private readonly db: D1Database) {}

  // 季節・揃い具合・名前の一部・タグで探す。件数の合計と、上限までのコーデ（枠・タグつき）を返す。
  // 枠とタグは、出すコーデの分を 1 回の batch でまとめて取る
  async search({ season, filter, title, tag, untagged = false, limit }: LookSearch): Promise<{ total: number; looks: LookSearchHit[] }> {
    const where = `
      WHERE ${SEASON_CONDITION}
        AND (?3 IS NULL OR l.title LIKE ?3 ESCAPE '\\')
        AND ${TAG_CONDITION}
        AND (?6 = 0 OR NOT EXISTS (SELECT 1 FROM look_tags t WHERE t.look_id = l.id))
      GROUP BY l.id
      ${PROGRESS_HAVING}`;
    const pattern = likePattern(title);
    const params = [season, filter, pattern, limit, tag, untagged ? 1 : 0];
    const [countResult, lookResult] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS n FROM (${LOOK_SELECT} ${where})`).bind(...params),
      this.db.prepare(`${LOOK_SELECT} ${where} ${LOOK_ORDER} LIMIT ?4`).bind(...params),
    ]);
    const total = ((countResult?.results ?? []) as { n: number }[])[0]?.n ?? 0;
    const rows = (lookResult?.results ?? []) as LookRow[];
    if (rows.length === 0) return { total, looks: [] };
    const ids = JSON.stringify(rows.map((row) => row.id));
    const [slotResult, tagResult] = await this.db.batch([
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id IN (${IDS_IN_JSON}) ORDER BY sl.look_id, sl.position`).bind(ids),
      this.db.prepare(`${TAG_SELECT} WHERE look_id IN (${IDS_IN_JSON}) ${TAG_ORDER}`).bind(ids),
    ]);
    const tags = groupTags((tagResult?.results ?? []) as TagRow[]);
    const slots = new Map<string, Slot[]>();
    for (const row of (slotResult?.results ?? []) as Record<string, unknown>[]) {
      const item = pickItem(row, "i_");
      if (!item) continue;
      const list = slots.get(String(row.look_id)) ?? [];
      list.push(toSlot(row, item));
      slots.set(String(row.look_id), list);
    }
    return {
      total,
      looks: rows.map((row) => ({
        ...toSummary(row),
        sourceAccount: row.source_account,
        sourceUrl: row.source_url,
        note: row.note,
        slots: slots.get(row.id) ?? [],
        tags: tags.get(row.id) ?? [],
      })),
    };
  }

  // 一覧。季節・揃い具合・タグ（照合用の値）で絞り込む。揃い具合は 1 回の問い合わせで集計し、
  // 絵の材料（枠とアイテム）とタグは、一覧に出るコーデの分を 1 回の batch でまとめて取る。コーデごとに問い合わせない
  async list(season: Season | null, filter: LookFilter = "all", tag: string | null = null): Promise<LookSummary[]> {
    const { results } = await this.db
      .prepare(
        `${LOOK_SELECT}
         WHERE ${SEASON_CONDITION} AND ${TAG_CONDITION}
         GROUP BY l.id
         ${PROGRESS_HAVING}
         ${LOOK_ORDER}`,
      )
      // ?3・?4 は検索（search）の名前と件数の位置。一覧では使わない
      .bind(season, filter, null, null, tag)
      .all<LookRow>();
    return this.summaries(results);
  }

  // 季節をまたいで、言葉でコーデを探す（名前・タグ・メモ・お手本か代用のアイテムのブランド・名前・色）。
  // 大文字と小文字は区別しない。新しい順に、上限まで
  async searchText(q: string, limit: number): Promise<LookSummary[]> {
    const { results } = await this.db
      .prepare(
        `${LOOK_SELECT}
         WHERE l.title LIKE ?1 ESCAPE '\\' OR l.note LIKE ?1 ESCAPE '\\'
           OR EXISTS (SELECT 1 FROM look_tags t WHERE t.look_id = l.id AND t.label LIKE ?1 ESCAPE '\\')
           OR EXISTS (
             SELECT 1 FROM slots s JOIN items it ON it.id = s.item_id OR it.id = s.substitute_item_id
             WHERE s.look_id = l.id
               AND (it.brand LIKE ?1 ESCAPE '\\' OR it.name LIKE ?1 ESCAPE '\\' OR it.color LIKE ?1 ESCAPE '\\'))
         GROUP BY l.id
         ${LOOK_ORDER}
         LIMIT ?2`,
      )
      .bind(likePattern(q), limit)
      .all<LookRow>();
    return this.summaries(results);
  }

  // コーデの行に、絵の材料（枠とアイテム）とタグを付ける。出すコーデの分を 1 回の batch でまとめて取る
  private async summaries(rows: LookRow[]): Promise<LookSummary[]> {
    const looks = rows.map(toSummary);
    if (looks.length === 0) return [];
    const ids = JSON.stringify(looks.map((look) => look.id));
    const [pieceResult, tagResult] = await this.db.batch([
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id IN (${IDS_IN_JSON}) ORDER BY sl.look_id, sl.position`).bind(ids),
      this.db.prepare(`${TAG_SELECT} WHERE look_id IN (${IDS_IN_JSON}) ${TAG_ORDER}`).bind(ids),
    ]);
    return withPieces(
      looks,
      groupPieces((pieceResult?.results ?? []) as Record<string, unknown>[]),
      groupTags((tagResult?.results ?? []) as TagRow[]),
    );
  }

  // タグと、そのタグが付いているコーデの件数。season を指定すると、その季節のコーデだけで数える。
  // 表記の違うだけの同じタグは 1 つにまとめ、いちばん先に付けた表記を出す（rowid が最小の行）。件数の多い順
  async tagCounts(season: Season | null = null): Promise<TagCount[]> {
    const { results } = await this.db
      .prepare(
        `SELECT t.label AS tag, COUNT(*) AS n, MIN(t.rowid) AS first_row FROM look_tags t
         WHERE ?1 IS NULL OR EXISTS (SELECT 1 FROM look_seasons s WHERE s.look_id = t.look_id AND s.season = ?1)
         GROUP BY t.tag_key
         ORDER BY n DESC, first_row`,
      )
      .bind(season)
      .all<{ tag: string; n: number }>();
    return results.map((row) => ({ tag: row.tag, count: row.n }));
  }

  // あるアイテムをお手本か代用として使っているコーデの一覧を取る文（コーデと絵の材料の 2 つ）。
  // ほかの問い合わせと batch でまとめて流し、結果は usingItemResults で組み立てる
  usingItemStatements(itemId: string): [D1PreparedStatement, D1PreparedStatement, D1PreparedStatement] {
    const using = "SELECT look_id FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1";
    return [
      this.db.prepare(`${LOOK_SELECT} WHERE l.id IN (${using}) GROUP BY l.id ${LOOK_ORDER}`).bind(itemId),
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id IN (${using}) ORDER BY sl.look_id, sl.position`).bind(itemId),
      this.db.prepare(`${TAG_SELECT} WHERE look_id IN (${using}) ${TAG_ORDER}`).bind(itemId),
    ];
  }

  static usingItemResults(lookResult: D1Result | undefined, pieceResult: D1Result | undefined, tagResult: D1Result | undefined): LookSummary[] {
    const looks = ((lookResult?.results ?? []) as LookRow[]).map(toSummary);
    return withPieces(
      looks,
      groupPieces((pieceResult?.results ?? []) as Record<string, unknown>[]),
      groupTags((tagResult?.results ?? []) as TagRow[]),
    );
  }

  async seasonCounts(): Promise<Record<Season, number>> {
    const { results } = await this.db
      .prepare("SELECT season, COUNT(*) AS n FROM look_seasons GROUP BY season")
      .all<{ season: Season; n: number }>();
    const counts: Record<Season, number> = { spring: 0, summer: 0, autumn: 0, winter: 0 };
    for (const row of results) counts[row.season] = row.n;
    return counts;
  }

  // 季節をまたいだコーデの数（四季すべての一覧の見出しに出す）
  async totalCount(): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS n FROM looks").first<{ n: number }>();
    return row?.n ?? 0;
  }

  async find(id: string): Promise<LookDetail | null> {
    const [lookResult, slotResult, wornResult, tagResult] = await this.db.batch([
      this.db.prepare(`${LOOK_SELECT} WHERE l.id = ?1 GROUP BY l.id`).bind(id),
      this.db.prepare(`${SLOT_SELECT} WHERE sl.look_id = ?1 ORDER BY sl.position`).bind(id),
      this.wornStatement(id),
      this.db.prepare(`${TAG_SELECT} WHERE look_id = ?1 ${TAG_ORDER}`).bind(id),
    ]);
    const look = (lookResult?.results as LookRow[] | undefined)?.[0];
    if (!look) return null;
    const slots: Slot[] = ((slotResult?.results ?? []) as Record<string, unknown>[]).flatMap((row) => {
      const item = pickItem(row, "i_");
      if (!item) return [];
      return [toSlot(row, item)];
    });
    return {
      ...toSummary(look),
      pieces: slots.map(toPiece),
      tags: ((tagResult?.results ?? []) as TagRow[]).map((row) => row.label),
      sourceAccount: look.source_account,
      sourceUrl: look.source_url,
      note: look.note,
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
