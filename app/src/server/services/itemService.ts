import { IMAGE_PREFIX, type OwnedResponse, type Rect, imageUrl } from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { ItemQueries } from "../queries/itemQueries";
import type { ParsedItemUpdate, ParsedNewItemInput } from "../validation";
import { type Actor, activityStatement } from "./activityLog";
import { AUTO_BACKUP_IMAGE_PREFIX } from "./autoBackupService";
import { ImageStore } from "./imageStore";
import { NO_SUGGESTION } from "./substituteService";
import { DELETE_EMPTY_WEARS_SQL } from "./wearService";

// 取り込んだ商品画像への置き換えの結果。unchanged は、すでにその画像だったこと。
// previousImageRemoved は、前の画像を自動バックアップの置き場所に写してから消したこと
export type ReplaceImageResult = { itemId: string; imageKey: string; previousImageKey: string | null; unchanged: boolean; previousImageRemoved: boolean };

const STATE_CHANGED = "コーデの状態が変わったため削除できなかった。開き直してから、もう一度試す";

// アイテムの作成・更新・所有の切り替え・削除。
// 代用の解除が伴う操作は、アイテムの変更と同じ batch（1 つのトランザクション）で行い、途中で失敗したら何も変えない
export class ItemService {
  private readonly store: ImageStore;

  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
  ) {
    this.store = new ImageStore(images);
  }

  async create(input: ParsedNewItemInput): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, owned, note, frame)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
        )
        .bind(
          id, input.category, input.subcategory, input.brand, input.name, input.color, input.size, input.price, input.productUrl,
          input.owned ? 1 : 0, input.note ?? null,
          // 所有しているものは枠ではない
          input.frame && !input.owned ? 1 : 0,
        ),
      activityStatement(this.db, { type: "item_created", actor: "owner", itemIds: [id] }),
    ]);
    return { id };
  }

  // 商品情報を置き換える。所有と写真は変えない。メモは省いたら今のまま。
  // 種類を変えた場合、代用は「お手本と同じ種類」でなくなるので、このアイテムがお手本か代用になっている枠の代用を解除する。
  // 代用の候補も同じく外す
  async update(id: string, input: ParsedItemUpdate): Promise<void> {
    const [, , updated] = await this.db.batch([
      // 種類を比べるため、アイテムを書き換える前に流す
      this.db
        .prepare(
          `UPDATE slots SET substitute_item_id = NULL
           WHERE substitute_item_id IS NOT NULL AND (item_id = ?1 OR substitute_item_id = ?1)
             AND (SELECT category FROM items WHERE id = ?1) != ?2`,
        )
        .bind(id, input.category),
      this.db
        .prepare(
          `UPDATE slots SET ${NO_SUGGESTION}
           WHERE suggested_substitute_id IS NOT NULL AND (item_id = ?1 OR suggested_substitute_id = ?1)
             AND (SELECT category FROM items WHERE id = ?1) != ?2`,
        )
        .bind(id, input.category),
      this.db
        .prepare(
          `UPDATE items SET category = ?2, subcategory = ?3, brand = ?4, name = ?5, color = ?6, size = ?7, price = ?8, product_url = ?9,
             note = CASE WHEN ?11 = 1 THEN ?10 ELSE note END
           WHERE id = ?1`,
        )
        .bind(
          id, input.category, input.subcategory, input.brand, input.name, input.color, input.size, input.price, input.productUrl,
          input.note ?? null, input.note === undefined ? 0 : 1,
        ),
    ]);
    if (!updated?.meta.changes) throw notFound("アイテム");
  }

  // 所有を切り替える。所有はアイテムの属性なので、このアイテムを使うすべてのコーデに反映される。
  // - 所有にした: このアイテムをお手本にしている枠の代用と「手持ちのどれか」と代用の候補を解除する（お手本そのものが揃うため）
  // - 所有を外した: このアイテムを代用か代用の候補にしている枠から外す（手持ちでなくなったため）
  async setOwned(id: string, owned: boolean): Promise<OwnedResponse> {
    const clear = owned
      ? "UPDATE slots SET substitute_item_id = NULL, any_owned = 0 WHERE item_id = ?1 AND (substitute_item_id IS NOT NULL OR any_owned = 1)"
      : "UPDATE slots SET substitute_item_id = NULL WHERE substitute_item_id = ?1";
    const clearSuggestion = owned
      ? `UPDATE slots SET ${NO_SUGGESTION} WHERE item_id = ?1 AND suggested_substitute_id IS NOT NULL`
      : `UPDATE slots SET ${NO_SUGGESTION} WHERE suggested_substitute_id = ?1`;
    const [updated, cleared] = await this.db.batch([
      // 所有にした「枠だけ」のアイテムは、ふつうのアイテムに戻す
      this.db.prepare("UPDATE items SET owned = ?2, frame = CASE WHEN ?2 = 1 THEN 0 ELSE frame END WHERE id = ?1").bind(id, owned ? 1 : 0),
      this.db.prepare(clear).bind(id),
      this.db.prepare(clearSuggestion).bind(id),
    ]);
    if (!updated?.meta.changes) throw notFound("アイテム");
    const item = await new ItemQueries(this.db).find(id);
    if (!item) throw notFound("アイテム");
    return { item, clearedSubstitutes: cleared?.meta.changes ?? 0 };
  }

  // 写真を置き換える。写真全体を使うので、切り抜き範囲は外す。
  // 前の写真はアイテムが持ち主のもの（items/）だけを消す。登録案から作ったアイテムが指す未整理のスクショは消さない
  async setImage(id: string, file: unknown): Promise<{ imageUrl: string }> {
    const before = await this.imageKeyOf(id);
    const key = await this.store.saveWith(IMAGE_PREFIX.item, file, async (key) => {
      const result = await this.db
        // 写真を付けた「枠だけ」のアイテムは、ふつうのアイテムに戻す
        .prepare("UPDATE items SET image_key = ?2, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL, frame = 0 WHERE id = ?1")
        .bind(id, key)
        .run();
      if (!result.meta.changes) throw notFound("アイテム");
      return key;
    });
    await this.removeUnusedImage(before);
    return { imageUrl: imageUrl(key) ?? "" };
  }

  // 写真の切り抜き範囲を変える。写真の無いアイテムには付けられない
  async setCrop(id: string, crop: Rect): Promise<void> {
    const result = await this.db
      .prepare("UPDATE items SET crop_x = ?2, crop_y = ?3, crop_w = ?4, crop_h = ?5 WHERE id = ?1 AND image_key IS NOT NULL")
      .bind(id, crop.x, crop.y, crop.w, crop.h)
      .run();
    if (result.meta.changes) return;
    await this.imageKeyOf(id);
    throw new AppError(409, "写真の無いアイテムは切り抜けない。先に写真を付ける");
  }

  async removeImage(id: string): Promise<void> {
    const before = await this.imageKeyOf(id);
    await this.db
      .prepare("UPDATE items SET image_key = NULL, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL WHERE id = ?1")
      .bind(id)
      .run();
    await this.removeUnusedImage(before);
  }

  // 画像を、取り込んだ商品画像（import_product_image が保存したもの）に置き換える（AI の replace_item_image）。
  // 切り抜き範囲は外す。前の画像は、アイテムが持ち主の写真（items/ で、商品画像の記録に無く、ほかのアイテムも使っていない）だけを、
  // 自動バックアップの置き場所に写してから消す。未整理のスクショ（inbox/）と商品画像は消さない
  async replaceWithProductImage(id: string, imageKey: string, actor: Actor): Promise<ReplaceImageResult> {
    const [itemResult, productResult] = await this.db.batch([
      this.db.prepare("SELECT image_key FROM items WHERE id = ?1").bind(id),
      this.db.prepare("SELECT 1 AS found FROM product_images WHERE image_key = ?1").bind(imageKey),
    ]);
    const item = (itemResult?.results as { image_key: string | null }[] | undefined)?.[0];
    if (!item) throw notFound("アイテム");
    if (!(productResult?.results ?? []).length) {
      throw new AppError(409, `商品画像「${imageKey}」は取り込まれていない。import_product_image が返したキーを使う`);
    }
    const before = item.image_key;
    if (before === imageKey) return { itemId: id, imageKey, previousImageKey: before, unchanged: true, previousImageRemoved: false };

    const [updated] = await this.db.batch([
      // 確かめた後に画像が変わっていたら書き換えない（消す画像を取り違えないため）
      this.db
        .prepare("UPDATE items SET image_key = ?2, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL, frame = 0 WHERE id = ?1 AND image_key IS ?3")
        .bind(id, imageKey, before),
      activityStatement(
        this.db,
        { type: "item_image_replaced", actor, itemIds: [id], detail: { previousImageKey: before, imageKey } },
        "(SELECT image_key FROM items WHERE id = ?8) = ?9",
        id,
        imageKey,
      ),
    ]);
    if (!updated?.meta.changes) throw new AppError(409, "アイテムの画像がほかの操作で変わったため、置き換えなかった。もう一度試す");
    const previousImageRemoved = await this.removeUnusedImage(before, { backupFirst: true });
    return { itemId: id, imageKey, previousImageKey: before, unchanged: false, previousImageRemoved };
  }

  // アイテムが持ち主の写真（items/）を消す。ただし、取り込んだ商品画像（product_images が持ち主）と、
  // ほかのアイテムがまだ使っている画像は消さない（同じ商品画像を複数のアイテムで使うことがあるため）。
  // backupFirst のときは、消す前に自動バックアップの置き場所（backups/images/）に写す。写せなければ消さない。
  // 消したら true を返す
  private async removeUnusedImage(key: string | null, { backupFirst = false }: { backupFirst?: boolean } = {}): Promise<boolean> {
    if (!key || !key.startsWith(`${IMAGE_PREFIX.item}/`)) return false;
    const used = await this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM product_images WHERE image_key = ?1)
           OR EXISTS (SELECT 1 FROM items WHERE image_key = ?1) AS used`,
      )
      .bind(key)
      .first<{ used: number }>();
    if (used?.used) return false;
    if (backupFirst && !(await this.copyToBackup(key))) return false;
    await this.store.removeOwned(IMAGE_PREFIX.item, [key]);
    return true;
  }

  // 画像を自動バックアップの置き場所に写す（すでにあれば写さない）。元の画像が無い・写せないときは false
  private async copyToBackup(key: string): Promise<boolean> {
    const target = `${AUTO_BACKUP_IMAGE_PREFIX}${key}`;
    try {
      if (await this.images.head(target)) return true;
      const source = await this.images.get(key);
      if (!source) return false;
      await this.images.put(target, source.body, { httpMetadata: source.httpMetadata });
      return true;
    } catch (e) {
      console.error("前の画像を控えに写せなかったため、消さずに残す", key, e);
      return false;
    }
  }

  private async imageKeyOf(id: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT image_key FROM items WHERE id = ?1").bind(id).first<{ image_key: string | null }>();
    if (!row) throw notFound("アイテム");
    return row.image_key;
  }

  // アイテムを削除する。代用にしている枠は代用を解除する。お手本として入っている枠のうち、
  // 代用のある枠は代用をお手本に繰り上げて残し（実際に着ている服のほうが大事なため）、代用の無い枠はコーデから外す。
  // 削除すると 1 点も残らなくなるコーデがあれば、何も変えずに拒否する。
  // 代用の解除・繰り上げ・枠の削除・アイテムの削除は 1 回の batch で行う。行を消せたら、アイテムが持ち主の写真も消す
  async delete(id: string): Promise<{ clearedSubstitutes: number; promotedSubstitutes: number; removedFromLooks: number }> {
    const row = await this.db.prepare("SELECT image_key FROM items WHERE id = ?1").bind(id).first<{ image_key: string | null }>();
    if (!row) throw notFound("アイテム");
    await this.assertNoLookEmptied(id);
    try {
      const [cleared, promoted, removed] = await this.db.batch([
        this.db.prepare("UPDATE slots SET substitute_item_id = NULL WHERE substitute_item_id = ?1").bind(id),
        // 代用と「手持ちのどれか」は同時に付かないので、繰り上げた枠の any_owned は 0 のまま。
        // 代用の候補は、代用のある枠には付いていない（付けると消える）
        this.db.prepare("UPDATE slots SET item_id = substitute_item_id, substitute_item_id = NULL WHERE item_id = ?1 AND substitute_item_id IS NOT NULL").bind(id),
        // ほかのアイテムが残るコーデの枠だけを消す。確かめた後に、このアイテムだけのコーデになっていたら枠が残り、
        // 次のアイテムの削除が外部キーの違反になって batch 全体が取り消される
        this.db
          .prepare(
            `DELETE FROM slots WHERE item_id = ?1
               AND EXISTS (SELECT 1 FROM slots o WHERE o.look_id = slots.look_id AND o.item_id != ?1)`,
          )
          .bind(id),
        // 着た記録からも外す。アイテムもコーデも無くなった記録は消す
        this.db.prepare("DELETE FROM wear_items WHERE item_id = ?1").bind(id),
        // このアイテムを代用の候補にしている枠から、候補を外す（外部キーは候補の ID だけを消すので、日時と補足もここで消す）
        this.db.prepare(`UPDATE slots SET ${NO_SUGGESTION} WHERE suggested_substitute_id = ?1`).bind(id),
        this.db.prepare("DELETE FROM items WHERE id = ?1").bind(id),
        this.db.prepare(DELETE_EMPTY_WEARS_SQL),
      ]);
      await this.removeUnusedImage(row.image_key);
      return {
        clearedSubstitutes: cleared?.meta.changes ?? 0,
        promotedSubstitutes: promoted?.meta.changes ?? 0,
        removedFromLooks: removed?.meta.changes ?? 0,
      };
    } catch (e) {
      if (isForeignKeyError(e)) {
        await this.assertNoLookEmptied(id);
        throw new AppError(409, STATE_CHANGED);
      }
      throw e;
    }
  }

  // source を target にまとめる（同じ服を 2 件登録してしまったときに使う）。target の内容（名前・写真・所有など）はそのまま残す。
  // - お手本の枠は target に付け替える。同じコーデに target の枠もあれば、source の枠は外す（同じ服の枠が 2 つにならないように）
  // - 代用・代用の候補・着た記録・書きかけの登録案の source も target に付け替える
  // - 付け替えで崩れた決まり（お手本と代用が同じ、所有のお手本に代用、所有していない代用など）は、所有の切り替えと同じように直す
  // すべて 1 回の batch で行い、途中で失敗したら何も変えない。最後に source を消し、source が持ち主の写真も消す
  async merge(sourceId: string, targetId: string): Promise<{ itemId: string; movedSlots: number; removedDuplicateSlots: number }> {
    if (sourceId === targetId) throw new AppError(400, "同じアイテムどうしはまとめられない");
    const { results } = await this.db
      .prepare("SELECT id, category, image_key FROM items WHERE id IN (?1, ?2)")
      .bind(sourceId, targetId)
      .all<{ id: string; category: string; image_key: string | null }>();
    const source = results.find((row) => row.id === sourceId);
    const target = results.find((row) => row.id === targetId);
    if (!source || !target) throw notFound("アイテム");
    if (source.category !== target.category) throw new AppError(400, "種類の違うアイテムはまとめられない");

    const targetOwned = "(SELECT owned FROM items WHERE id = ?2) = 1";
    const statements = [
      // 書きかけの登録案は、AI が古い内容を上書きしないよう、付け替える前に未整理の更新番号を進める
      this.db
        .prepare("UPDATE inbox SET version = version + 1 WHERE id IN (SELECT inbox_id FROM drafts WHERE status = 'open' AND instr(payload, ?1) > 0)")
        .bind(sourceId),
      this.db
        .prepare(
          `UPDATE drafts SET payload = replace(payload, ?1, ?2), edited_by_owner = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE status = 'open' AND instr(payload, ?1) > 0`,
        )
        .bind(sourceId, targetId),
      this.db
        .prepare("DELETE FROM slots WHERE item_id = ?1 AND EXISTS (SELECT 1 FROM slots o WHERE o.look_id = slots.look_id AND o.item_id = ?2)")
        .bind(sourceId, targetId),
      this.db.prepare("UPDATE slots SET item_id = ?2 WHERE item_id = ?1").bind(sourceId, targetId),
      this.db.prepare("UPDATE slots SET substitute_item_id = ?2 WHERE substitute_item_id = ?1").bind(sourceId, targetId),
      this.db.prepare("UPDATE slots SET suggested_substitute_id = ?2 WHERE suggested_substitute_id = ?1").bind(sourceId, targetId),
      // お手本と代用が同じになった枠は、代用を外す
      this.db.prepare("UPDATE slots SET substitute_item_id = NULL WHERE item_id = ?1 AND substitute_item_id = ?1").bind(targetId),
      // お手本が所有なら、代用と「手持ちのどれか」は要らない。代用は所有しているものだけ
      this.db
        .prepare(`UPDATE slots SET substitute_item_id = NULL, any_owned = 0 WHERE item_id = ?2 AND ${targetOwned} AND (substitute_item_id IS NOT NULL OR any_owned = 1)`)
        .bind(sourceId, targetId),
      this.db.prepare(`UPDATE slots SET substitute_item_id = NULL WHERE substitute_item_id = ?2 AND NOT ${targetOwned}`).bind(sourceId, targetId),
      // 代用の候補は、所有していないお手本の枠に、代用の無いときだけ、お手本とは別の所有のアイテムで付く
      this.db
        .prepare(
          `UPDATE slots SET ${NO_SUGGESTION}
           WHERE suggested_substitute_id IS NOT NULL AND (item_id = ?2 OR suggested_substitute_id = ?2)
             AND (suggested_substitute_id = item_id OR substitute_item_id IS NOT NULL
                  OR (SELECT owned FROM items WHERE id = slots.item_id) = 1
                  OR (SELECT owned FROM items WHERE id = slots.suggested_substitute_id) = 0)`,
        )
        .bind(sourceId, targetId),
      this.db.prepare("INSERT OR IGNORE INTO wear_items (wear_id, item_id) SELECT wear_id, ?2 FROM wear_items WHERE item_id = ?1").bind(sourceId, targetId),
      this.db.prepare("DELETE FROM wear_items WHERE item_id = ?1").bind(sourceId),
      activityStatement(this.db, { type: "item_merged", actor: "owner", itemIds: [targetId, sourceId], detail: { from: sourceId, into: targetId } }),
      this.db.prepare("DELETE FROM items WHERE id = ?1").bind(sourceId),
    ];
    try {
      const done = await this.db.batch(statements);
      await this.removeUnusedImage(source.image_key);
      return {
        itemId: targetId,
        movedSlots: (done[3]?.meta.changes ?? 0) + (done[4]?.meta.changes ?? 0),
        removedDuplicateSlots: done[2]?.meta.changes ?? 0,
      };
    } catch (e) {
      // 確かめた後に、ほかの操作で source が新しく使われた（外部キーの違反）
      if (isForeignKeyError(e)) throw new AppError(409, "アイテムの状態が変わったため、まとめられなかった。開き直してから、もう一度試す");
      throw e;
    }
  }

  // このアイテムだけでできているコーデがあれば、その名前を出して拒否する。代用を繰り上げて残る枠があれば空にはならない
  private async assertNoLookEmptied(id: string): Promise<void> {
    const { results } = await this.db
      .prepare(
        `SELECT l.title FROM looks l
         WHERE EXISTS (SELECT 1 FROM slots WHERE look_id = l.id AND item_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM slots WHERE look_id = l.id AND (item_id != ?1 OR substitute_item_id IS NOT NULL))
         ORDER BY l.created_at, l.id`,
      )
      .bind(id)
      .all<{ title: string }>();
    if (results.length === 0) return;
    const titles = results.map((look) => `「${look.title}」`).join("");
    throw new AppError(409, `${titles}は、このアイテムを外すと 1 点も残らないため削除できない。先にそのコーデを削除するか、別のアイテムを足す`);
  }

  // アイテムが持ち主の写真を、ほかで使われていなければ消す（枠を外してアイテムも消したときに使う）
  async removeImageIfUnused(key: string | null): Promise<void> {
    await this.removeUnusedImage(key);
  }
}
