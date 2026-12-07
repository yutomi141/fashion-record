import { IMAGE_PREFIX, type OwnedResponse, imageUrl } from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { ItemQueries } from "../queries/itemQueries";
import type { ParsedItemUpdate, ParsedNewItemInput } from "../validation";
import { ImageStore } from "./imageStore";

const USED_AS_MODEL = "コーデの枠でお手本として使われているアイテムは削除できない。先にコーデから外す";

// アイテムの作成・更新・所有の切り替え・削除。
// 代用の解除が伴う操作は、アイテムの変更と同じ batch（1 つのトランザクション）で行い、途中で失敗したら何も変えない
export class ItemService {
  private readonly store: ImageStore;

  constructor(
    private readonly db: D1Database,
    images: R2Bucket,
  ) {
    this.store = new ImageStore(images);
  }

  async create(input: ParsedNewItemInput): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    await this.db
      .prepare(
        `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, owned)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      )
      .bind(
        id, input.category, input.subcategory, input.brand, input.name, input.color, input.size, input.price, input.productUrl,
        input.owned ? 1 : 0,
      )
      .run();
    return { id };
  }

  // 商品情報を置き換える。所有と写真は変えない。
  // 種類を変えた場合、代用は「お手本と同じ種類」でなくなるので、このアイテムがお手本か代用になっている枠の代用を解除する
  async update(id: string, input: ParsedItemUpdate): Promise<void> {
    const [, updated] = await this.db.batch([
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
          `UPDATE items SET category = ?2, subcategory = ?3, brand = ?4, name = ?5, color = ?6, size = ?7, price = ?8, product_url = ?9
           WHERE id = ?1`,
        )
        .bind(id, input.category, input.subcategory, input.brand, input.name, input.color, input.size, input.price, input.productUrl),
    ]);
    if (!updated?.meta.changes) throw notFound("アイテム");
  }

  // 所有を切り替える。所有はアイテムの属性なので、このアイテムを使うすべてのコーデに反映される。
  // - 所有にした: このアイテムをお手本にしている枠の代用を解除する（お手本そのものが揃うため）
  // - 所有を外した: このアイテムを代用にしている枠の代用を解除する（手持ちでなくなったため）
  async setOwned(id: string, owned: boolean): Promise<OwnedResponse> {
    const clearColumn = owned ? "item_id" : "substitute_item_id";
    const [updated, cleared] = await this.db.batch([
      this.db.prepare("UPDATE items SET owned = ?2 WHERE id = ?1").bind(id, owned ? 1 : 0),
      this.db
        .prepare(`UPDATE slots SET substitute_item_id = NULL WHERE ${clearColumn} = ?1 AND substitute_item_id IS NOT NULL`)
        .bind(id),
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
        .prepare("UPDATE items SET image_key = ?2, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL WHERE id = ?1")
        .bind(id, key)
        .run();
      if (!result.meta.changes) throw notFound("アイテム");
      return key;
    });
    await this.removeUnusedImage(before);
    return { imageUrl: imageUrl(key) ?? "" };
  }

  async removeImage(id: string): Promise<void> {
    const before = await this.imageKeyOf(id);
    await this.db
      .prepare("UPDATE items SET image_key = NULL, crop_x = NULL, crop_y = NULL, crop_w = NULL, crop_h = NULL WHERE id = ?1")
      .bind(id)
      .run();
    await this.removeUnusedImage(before);
  }

  // アイテムが持ち主の写真（items/）を消す。ただし、取り込んだ商品画像（product_images が持ち主）と、
  // ほかのアイテムがまだ使っている画像は消さない（同じ商品画像を複数のアイテムで使うことがあるため）
  private async removeUnusedImage(key: string | null): Promise<void> {
    if (!key) return;
    const used = await this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM product_images WHERE image_key = ?1)
           OR EXISTS (SELECT 1 FROM items WHERE image_key = ?1) AS used`,
      )
      .bind(key)
      .first<{ used: number }>();
    if (used?.used) return;
    await this.store.removeOwned(IMAGE_PREFIX.item, [key]);
  }

  private async imageKeyOf(id: string): Promise<string | null> {
    const row = await this.db.prepare("SELECT image_key FROM items WHERE id = ?1").bind(id).first<{ image_key: string | null }>();
    if (!row) throw notFound("アイテム");
    return row.image_key;
  }

  // お手本として使われているアイテムは削除できない。代用としてだけ使われているアイテムは、代用を解除してから削除する。
  // 行を消せたら、アイテムが持ち主の写真も消す
  async delete(id: string): Promise<{ clearedSubstitutes: number }> {
    const row = await this.db
      .prepare("SELECT image_key, EXISTS (SELECT 1 FROM slots WHERE item_id = ?1) AS used_as_model FROM items WHERE id = ?1")
      .bind(id)
      .first<{ image_key: string | null; used_as_model: number }>();
    if (!row) throw notFound("アイテム");
    if (row.used_as_model) throw new AppError(409, USED_AS_MODEL);
    try {
      const [cleared] = await this.db.batch([
        this.db.prepare("UPDATE slots SET substitute_item_id = NULL WHERE substitute_item_id = ?1").bind(id),
        this.db.prepare("DELETE FROM items WHERE id = ?1").bind(id),
      ]);
      await this.removeUnusedImage(row.image_key);
      return { clearedSubstitutes: cleared?.meta.changes ?? 0 };
    } catch (e) {
      // 確かめた後にお手本として使われた場合は、外部キーの違反として batch 全体が取り消される
      if (isForeignKeyError(e)) throw new AppError(409, USED_AS_MODEL);
      throw e;
    }
  }
}
