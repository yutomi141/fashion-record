import { jstDate, isCalendarDate } from "../../shared/dates";
import { LIMITS, type LogWearResponse, type WearItem } from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { type Actor, activityStatement } from "./activityLog";

// 着た記録の追加と削除。
// コーデを着た日は、枠ごとに「代用があれば代用、無ければお手本を所有しているときだけお手本」を着たアイテムにする
// （「手持ちのどれか」の枠と、お手本を持っていない枠は、どれを着たか分からないので入れない）。
// 同じ日の同じコーデ（コーデが無ければ、同じアイテムの組）の記録がすでにあれば、新しく作らずにそこへ足す

// アイテムにもコーデにも付かなくなった着た記録を消す文。アイテムやコーデを消した batch の最後に流す
export const DELETE_EMPTY_WEARS_SQL =
  "DELETE FROM wears WHERE look_id IS NULL AND NOT EXISTS (SELECT 1 FROM wear_items wi WHERE wi.wear_id = wears.id)";

// コーデの枠から、着たアイテムを決める
const LOOK_WORN_ITEMS_SQL = `
  SELECT CASE WHEN s.substitute_item_id IS NOT NULL THEN s.substitute_item_id WHEN i.owned = 1 THEN s.item_id END AS item_id
  FROM slots s JOIN items i ON i.id = s.item_id WHERE s.look_id = ?1 ORDER BY s.position, s.id`;

export type LogWearArgs = {
  wornOn: string;
  lookId?: string | null;
  itemIds?: readonly string[];
  // 省くと今のメモのまま（新しい記録ではメモ無し）。空の文字はメモ無し
  note?: string | null;
  actor: Actor;
};

type ExistingWear = { id: string; item_ids: string };

// 着た日を確かめる。実在する日付で、日本時間の今日より後ではないこと
export function assertWearDate(wornOn: string, now: Date = new Date()): void {
  if (!isCalendarDate(wornOn)) throw new AppError(400, "日付は YYYY-MM-DD の形で入れる");
  const today = jstDate(now);
  if (wornOn > today) throw new AppError(400, `未来の日付（${wornOn}）は記録できない。今日（${today}）までの日付にする`);
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id));

export class WearService {
  constructor(private readonly db: D1Database) {}

  async log(args: LogWearArgs, now: Date = new Date()): Promise<LogWearResponse> {
    assertWearDate(args.wornOn, now);
    const lookId = args.lookId ?? null;
    const explicit = [...new Set(args.itemIds ?? [])];
    if (lookId === null && explicit.length === 0) throw new AppError(400, "着たコーデかアイテムを 1 つ以上指定する");
    if (explicit.length > LIMITS.itemsPerWear) throw new AppError(400, `アイテムは ${LIMITS.itemsPerWear} 点までにする`);

    const [lookResult, lookItemsResult, itemResult, existingResult] = await this.db.batch([
      this.db.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(lookId),
      this.db.prepare(LOOK_WORN_ITEMS_SQL).bind(lookId),
      this.db.prepare("SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(explicit)),
      this.db
        .prepare(
          `SELECT w.id, (SELECT json_group_array(wi.item_id) FROM wear_items wi WHERE wi.wear_id = w.id) AS item_ids
           FROM wears w WHERE w.worn_on = ?1 AND w.look_id IS ?2 ORDER BY w.created_at, w.id`,
        )
        .bind(args.wornOn, lookId),
    ]);
    if (lookId !== null && !(lookResult?.results ?? []).length) throw notFound("コーデ");
    const found = new Set(((itemResult?.results ?? []) as { id: string }[]).map((row) => row.id));
    const missing = explicit.find((id) => !found.has(id));
    if (missing) throw new AppError(404, `アイテム「${missing}」が見つからない`);

    const lookItems = ((lookItemsResult?.results ?? []) as { item_id: string | null }[]).flatMap((row) => (row.item_id ? [row.item_id] : []));
    const itemIds = [...new Set([...lookItems, ...explicit])];
    const candidates = (existingResult?.results ?? []) as ExistingWear[];
    // コーデのある記録は同じ日に 1 つだけ。コーデの無い記録は、アイテムの組が同じものだけを同じ記録とみなす
    const existing = lookId !== null ? candidates[0] : candidates.find((row) => sameSet(JSON.parse(row.item_ids) as string[], itemIds));
    const note = args.note === undefined ? undefined : args.note?.trim() || null;

    try {
      return await this.write(existing?.id ?? null, { ...args, lookId, note }, itemIds);
    } catch (e) {
      // ほぼ同時に同じ日の同じコーデが記録された（一意の索引に当たった）。先に作られた記録に足す
      if (existing === undefined && lookId !== null && e instanceof Error && e.message.includes("UNIQUE")) {
        const again = await this.db
          .prepare("SELECT id FROM wears WHERE worn_on = ?1 AND look_id = ?2")
          .bind(args.wornOn, lookId)
          .first<{ id: string }>();
        if (again) return this.write(again.id, { ...args, lookId, note }, itemIds);
      }
      if (isForeignKeyError(e)) throw new AppError(409, "コーデかアイテムがほかの操作で消されたため、記録しなかった。もう一度試す");
      throw e;
    }
  }

  // 記録を作るか（wearId が null）、すでにある記録にアイテムを足す。記録の追加と操作の記録は 1 回の batch で行う
  private async write(
    wearId: string | null,
    args: LogWearArgs & { lookId: string | null; note: string | null | undefined },
    itemIds: string[],
  ): Promise<LogWearResponse> {
    const alreadyLogged = wearId !== null;
    const id = wearId ?? crypto.randomUUID();
    const statements: D1PreparedStatement[] = [];
    if (alreadyLogged) {
      if (args.note !== undefined) statements.push(this.db.prepare("UPDATE wears SET note = ?2 WHERE id = ?1").bind(id, args.note));
    } else {
      statements.push(
        this.db
          .prepare("INSERT INTO wears (id, worn_on, look_id, note, actor) VALUES (?1, ?2, ?3, ?4, ?5)")
          .bind(id, args.wornOn, args.lookId, args.note ?? null, args.actor),
      );
    }
    statements.push(
      this.db.prepare("INSERT OR IGNORE INTO wear_items (wear_id, item_id) SELECT ?1, value FROM json_each(?2)").bind(id, JSON.stringify(itemIds)),
      activityStatement(this.db, {
        type: "wear_logged",
        actor: args.actor,
        itemIds,
        lookIds: args.lookId ? [args.lookId] : [],
        detail: { wearId: id, wornOn: args.wornOn, alreadyLogged },
      }),
      this.db
        .prepare(
          `SELECT i.id, i.category, i.brand, i.name FROM wear_items wi JOIN items i ON i.id = wi.item_id
           WHERE wi.wear_id = ?1 ORDER BY i.category, i.name, i.id`,
        )
        .bind(id),
    );
    const results = await this.db.batch(statements);
    const items = (results.at(-1)?.results ?? []) as WearItem[];
    return { wearId: id, alreadyLogged, items };
  }

  async delete(wearId: string): Promise<void> {
    const [, deleted] = await this.db.batch([
      this.db.prepare("DELETE FROM wear_items WHERE wear_id = ?1").bind(wearId),
      this.db.prepare("DELETE FROM wears WHERE id = ?1").bind(wearId),
    ]);
    if (!deleted?.meta.changes) throw notFound("着た記録");
  }
}
