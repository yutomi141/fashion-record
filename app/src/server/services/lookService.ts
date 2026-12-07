import { CATEGORIES, type Category, FULL_RECT, IMAGE_PREFIX, LIMITS, type Rect, type Season, imageUrl } from "../../shared/domain";
import { mergeTags, tagKey } from "../../shared/tags";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import type { ParsedLookUpdate, ParsedNewLook } from "../validation";
import { type Actor, activityStatement } from "./activityLog";
import { ImageStore } from "./imageStore";
import { insertTagStatements, replaceTagStatements } from "./lookTags";
import { DELETE_EMPTY_WEARS_SQL } from "./wearService";

// タグの付け外しの結果。changed は、タグが実際に変わったか
export type TagChangeResult = { lookId: string; tags: string[]; changed: boolean };

const MISSING_ITEMS = "選んだアイテムの中に、見つからないものがある。選び直してから保存する";
const ALREADY_IN_LOOK = "このアイテムは、もうこのコーデに入っている（お手本か代用として）";

// コーデの作成・更新・削除。どれも 1 回の batch（1 つのトランザクション）で行い、途中で失敗したら何も変えない
export class LookService {
  private readonly store: ImageStore;

  constructor(
    private readonly db: D1Database,
    images: R2Bucket,
  ) {
    this.store = new ImageStore(images);
  }

  // 「自分で組む」コーデを作る。写真と出どころは持たない。タグを省いたらタグ無しで作る
  async create(input: ParsedNewLook): Promise<{ id: string }> {
    await this.assertItemsExist(input.itemIds);
    const id = crypto.randomUUID();
    const statements = [
      this.db.prepare("INSERT INTO looks (id, title) VALUES (?1, ?2)").bind(id, input.title),
      ...this.seasonStatements(id, input.seasons),
      ...insertTagStatements(this.db, id, input.tags ?? []),
      ...input.itemIds.map((itemId, position) =>
        this.db
          .prepare("INSERT INTO slots (id, look_id, item_id, position) VALUES (?1, ?2, ?3, ?4)")
          .bind(crypto.randomUUID(), id, itemId, position),
      ),
      activityStatement(this.db, { type: "look_created", actor: "owner", lookIds: [id], itemIds: input.itemIds }),
    ];
    await this.runBatch(statements);
    return { id };
  }

  // 名前・季節・出どころ・枠の並び・タグ・メモを置き換える。タグとメモは、省いたら今のまま。
  // 枠はアイテムで対応づけ、残るアイテムの枠はそのまま使う（代用を保つ）。外したアイテムの枠は消し、足したアイテムの枠を作る
  async update(id: string, input: ParsedLookUpdate): Promise<void> {
    await this.assertLookExists(id);
    await this.assertItemsExist(input.itemIds);
    const itemIdsJson = JSON.stringify(input.itemIds);
    const statements = [
      this.db
        .prepare("UPDATE looks SET title = ?2, source_account = ?3, source_url = ?4, note = CASE WHEN ?6 = 1 THEN ?5 ELSE note END WHERE id = ?1")
        .bind(id, input.title, input.sourceAccount, input.sourceUrl, input.note ?? null, input.note === undefined ? 0 : 1),
      this.db.prepare("DELETE FROM look_seasons WHERE look_id = ?1").bind(id),
      ...this.seasonStatements(id, input.seasons),
      ...(input.tags === undefined ? [] : replaceTagStatements(this.db, id, input.tags)),
      this.db
        .prepare("DELETE FROM slots WHERE look_id = ?1 AND item_id NOT IN (SELECT value FROM json_each(?2))")
        .bind(id, itemIdsJson),
    ];
    input.itemIds.forEach((itemId, position) => {
      statements.push(
        this.db.prepare("UPDATE slots SET position = ?3 WHERE look_id = ?1 AND item_id = ?2").bind(id, itemId, position),
        this.db
          .prepare(
            `INSERT INTO slots (id, look_id, item_id, position)
             SELECT ?4, ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM slots WHERE look_id = ?1 AND item_id = ?2)`,
          )
          .bind(id, itemId, position, crypto.randomUUID()),
      );
    });
    await this.runBatch(statements);
  }

  // 登録済みのアイテムを 1 点、お手本としてコーデに足す（コーデの詳細の「アイテムを足す」）。
  // 枠は種類の順（アウター → トップス → …）の位置に差し込み、同じ種類の枠があればその後ろに置く。
  // すでにお手本か代用として入っているアイテム、上限を超える数は断る
  async addItem(id: string, itemId: string): Promise<{ slotId: string }> {
    await this.assertLookExists(id);
    const item = await this.db.prepare("SELECT category FROM items WHERE id = ?1").bind(itemId).first<{ category: Category }>();
    if (!item) throw notFound("アイテム");
    const { results: slots } = await this.db
      .prepare(
        `SELECT s.id, s.item_id, s.substitute_item_id, i.category FROM slots s JOIN items i ON i.id = s.item_id
         WHERE s.look_id = ?1 ORDER BY s.position, s.id`,
      )
      .bind(id)
      .all<{ id: string; item_id: string; substitute_item_id: string | null; category: Category }>();
    if (slots.some((slot) => slot.item_id === itemId || slot.substitute_item_id === itemId)) throw new AppError(409, ALREADY_IN_LOOK);
    if (slots.length >= LIMITS.itemsPerLook) throw new AppError(409, `アイテムは ${LIMITS.itemsPerLook} 点までにする`);

    const rank = (category: Category) => CATEGORIES.indexOf(category);
    const following = slots.findIndex((slot) => rank(slot.category) > rank(item.category));
    const insertAt = following === -1 ? slots.length : following;
    const slotId = crypto.randomUUID();
    const order = [...slots.map((slot) => slot.id)];
    order.splice(insertAt, 0, slotId);
    await this.runBatch([
      // 同じアイテムが同時に足されても 2 枠にならないよう、入っていないときだけ入れる
      this.db
        .prepare(
          `INSERT INTO slots (id, look_id, item_id, position)
           SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM slots WHERE look_id = ?2 AND (item_id = ?3 OR substitute_item_id = ?3))`,
        )
        .bind(slotId, id, itemId, insertAt),
      ...order.map((slot, position) => this.db.prepare("UPDATE slots SET position = ?2 WHERE id = ?1").bind(slot, position)),
    ]);
    return { slotId };
  }

  // コーデと、その枠・季節・タグ・着た写真の行を消す。アイテムは消さない。
  // 着た記録は残し、コーデとのつながりだけを外す（アイテムの無い記録は消す）。
  // 登録案から作ったコーデは、元の登録案を「破棄」にする（「この内容で登録」が再び出ないように）。
  // 未整理の状態は、残りの登録案から決め直す。どれも同じ batch で行う。
  // 行を消せたら、着た写真と、コーデが持ち主の写真（looks/）を消す。未整理のスクショ（inbox/）は未整理の行が持ち主なので消さない
  async delete(id: string): Promise<void> {
    const [lookResult, wornResult] = await this.db.batch([
      this.db.prepare("SELECT image_key FROM looks WHERE id = ?1").bind(id),
      this.db.prepare("SELECT image_key FROM worn_photos WHERE look_id = ?1").bind(id),
    ]);
    const look = (lookResult?.results as { image_key: string | null }[] | undefined)?.[0];
    if (!look) throw notFound("コーデ");
    const wornKeys = ((wornResult?.results ?? []) as { image_key: string }[]).map((row) => row.image_key);

    const draftOfLook = "(SELECT draft_id FROM looks WHERE id = ?1)";
    await this.db.batch([
      this.db
        .prepare(`UPDATE drafts SET status = 'discarded', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ${draftOfLook}`)
        .bind(id),
      // 登録案の状態を変えた後に流す。未確定が残れば「登録案あり」、確定が残れば「登録済み」、どちらも無ければ「読み取り待ち」
      this.db
        .prepare(
          `UPDATE inbox SET version = version + 1,
             status = CASE
               WHEN EXISTS (SELECT 1 FROM drafts WHERE inbox_id = inbox.id AND status = 'open') THEN 'drafted'
               WHEN EXISTS (SELECT 1 FROM drafts WHERE inbox_id = inbox.id AND status = 'confirmed') THEN 'registered'
               ELSE 'waiting' END
           WHERE id = (SELECT inbox_id FROM drafts WHERE id = ${draftOfLook}) AND status != 'discarded'`,
        )
        .bind(id),
      this.db.prepare("DELETE FROM worn_photos WHERE look_id = ?1").bind(id),
      this.db.prepare("UPDATE wears SET look_id = NULL WHERE look_id = ?1").bind(id),
      this.db.prepare(DELETE_EMPTY_WEARS_SQL),
      this.db.prepare("DELETE FROM slots WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM look_seasons WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM look_tags WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM looks WHERE id = ?1").bind(id),
    ]);
    await this.store.removeOwned(IMAGE_PREFIX.worn, wornKeys);
    await this.store.removeOwned(IMAGE_PREFIX.look, [look.image_key]);
  }

  // タグを足し外しする（AI の set_look_tags）。今のタグは、外すと指定したもの以外は残す。
  // 表記の違うだけの同じタグは同じものとみなし、すでにあるタグを足しても、無いタグを外しても何もしない。
  // 上限を超えるなら何も変えずに断る。変わったときだけ、変更と同じ batch で記録を残す
  async changeTags(id: string, change: { add: readonly string[]; remove: readonly string[] }, actor: Actor): Promise<TagChangeResult> {
    await this.assertLookExists(id);
    const { results } = await this.db
      .prepare("SELECT label FROM look_tags WHERE look_id = ?1 ORDER BY position")
      .bind(id)
      .all<{ label: string }>();
    const current = results.map((row) => row.label);
    const removeKeys = new Set(change.remove.map(tagKey));
    const both = change.add.find((label) => removeKeys.has(tagKey(label)));
    if (both !== undefined) throw new AppError(400, `同じタグ「${both}」を、足すと外すの両方に入れている。どちらか一方にする`);
    const next = mergeTags([...current.filter((label) => !removeKeys.has(tagKey(label))), ...change.add]);
    if (next.length > LIMITS.tagsPerLook) {
      throw new AppError(409, `タグは 1 つのコーデに ${LIMITS.tagsPerLook} 個までにする（変えると ${next.length} 個になる）。先にほかのタグを外す`);
    }
    const changed = next.length !== current.length || next.some((label, i) => label !== current[i]);
    if (!changed) return { lookId: id, tags: current, changed: false };
    const added = next.filter((label) => !current.some((c) => tagKey(c) === tagKey(label)));
    const removed = current.filter((label) => !next.some((n) => tagKey(n) === tagKey(label)));
    await this.runBatch([
      ...replaceTagStatements(this.db, id, next),
      activityStatement(this.db, { type: "look_tags_changed", actor, lookIds: [id], detail: { added, removed, tags: next } }),
    ]);
    return { lookId: id, tags: next, changed: true };
  }

  // 写真を置き換える（「自分で組む」コーデの写真など）。写真全体を使うので、切り抜き範囲は全体に戻す
  async setImage(id: string, file: unknown): Promise<{ imageUrl: string }> {
    const before = await this.imageKeyOf(id);
    const key = await this.store.saveWith(IMAGE_PREFIX.look, file, async (key) => {
      const result = await this.db
        .prepare("UPDATE looks SET image_key = ?2, crop_x = ?3, crop_y = ?4, crop_w = ?5, crop_h = ?6 WHERE id = ?1")
        .bind(id, key, FULL_RECT.x, FULL_RECT.y, FULL_RECT.w, FULL_RECT.h)
        .run();
      if (!result.meta.changes) throw notFound("コーデ");
      return key;
    });
    await this.store.removeOwned(IMAGE_PREFIX.look, [before]);
    return { imageUrl: imageUrl(key) ?? "" };
  }

  // 写真を外す。写真が無いコーデの表紙は「服を並べた絵」になる
  async removeImage(id: string): Promise<void> {
    const before = await this.imageKeyOf(id);
    await this.db
      .prepare("UPDATE looks SET image_key = NULL, crop_x = ?2, crop_y = ?3, crop_w = ?4, crop_h = ?5 WHERE id = ?1")
      .bind(id, FULL_RECT.x, FULL_RECT.y, FULL_RECT.w, FULL_RECT.h)
      .run();
    await this.store.removeOwned(IMAGE_PREFIX.look, [before]);
  }

  // 切り抜き範囲（表紙に出す範囲）を直す。写真の無いコーデには設定できない。
  // 本人の「切り抜きを直す」と AI の update_look_cover で共通。変更と同じ batch で、前後の範囲を記録に残す
  async setCrop(id: string, crop: Rect, actor: Actor): Promise<{ lookId: string; crop: Rect }> {
    const row = await this.db
      .prepare("SELECT image_key, crop_x, crop_y, crop_w, crop_h FROM looks WHERE id = ?1")
      .bind(id)
      .first<{ image_key: string | null; crop_x: number; crop_y: number; crop_w: number; crop_h: number }>();
    if (!row) throw notFound("コーデ");
    if (!row.image_key) throw new AppError(409, "写真の無いコーデには切り抜き範囲を設定できない");
    const before: Rect = { x: row.crop_x, y: row.crop_y, w: row.crop_w, h: row.crop_h };
    const after: Rect = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
    await this.db.batch([
      this.db.prepare("UPDATE looks SET crop_x = ?2, crop_y = ?3, crop_w = ?4, crop_h = ?5 WHERE id = ?1").bind(id, after.x, after.y, after.w, after.h),
      activityStatement(this.db, { type: "look_cover_changed", actor, lookIds: [id], detail: { before, after } }),
    ]);
    return { lookId: id, crop: after };
  }

  private async imageKeyOf(id: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT image_key FROM looks WHERE id = ?1").bind(id).first<{ image_key: string | null }>();
    if (!row) throw notFound("コーデ");
    return row.image_key;
  }

  private seasonStatements(lookId: string, seasons: Season[]): D1PreparedStatement[] {
    return seasons.map((season) =>
      this.db.prepare("INSERT INTO look_seasons (look_id, season) VALUES (?1, ?2)").bind(lookId, season),
    );
  }

  private async assertLookExists(id: string): Promise<void> {
    const look = await this.db.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(id).first();
    if (!look) throw notFound("コーデ");
  }

  // 選んだアイテムがすべて登録済みであることを、1 回の問い合わせで確かめる
  private async assertItemsExist(itemIds: string[]): Promise<void> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM items WHERE id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(itemIds))
      .first<{ n: number }>();
    if ((row?.n ?? 0) !== itemIds.length) throw new AppError(400, MISSING_ITEMS);
  }

  // 確かめた後にアイテムが消された場合は、外部キーの違反として batch 全体が取り消される
  private async runBatch(statements: D1PreparedStatement[]): Promise<void> {
    try {
      await this.db.batch(statements);
    } catch (e) {
      if (isForeignKeyError(e)) throw new AppError(409, MISSING_ITEMS);
      throw e;
    }
  }
}
