import { IMAGE_PREFIX } from "../../shared/domain";
import { notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { ImageStore } from "./imageStore";
import { WearService, assertWearDate } from "./wearService";

// 着た写真の追加と削除。画像は worn/<uuid> に保存し、行を消したら画像も消す。
// 日付のある写真を足すと、その日にそのコーデを着た記録も付ける（同じ日の記録があれば、そこへ足す）。
// 写真を消しても、日付を変えても、着た記録は消さない
export class WornPhotoService {
  private readonly store: ImageStore;

  constructor(
    private readonly db: D1Database,
    images: R2Bucket,
  ) {
    this.store = new ImageStore(images);
  }

  async add(lookId: string, file: unknown, wornOn: string | null): Promise<{ id: string }> {
    if (wornOn !== null) assertWearDate(wornOn);
    const look = await this.db.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(lookId).first();
    if (!look) throw notFound("コーデ");
    const id = crypto.randomUUID();
    // 行を作れなかったときは、保存した画像を残さない
    await this.store.saveWith(IMAGE_PREFIX.worn, file, async (key) => {
      try {
        await this.db
          .prepare("INSERT INTO worn_photos (id, look_id, image_key, worn_on) VALUES (?1, ?2, ?3, ?4)")
          .bind(id, lookId, key, wornOn)
          .run();
      } catch (e) {
        // 確かめた後にコーデが消された場合
        if (isForeignKeyError(e)) throw notFound("コーデ");
        throw e;
      }
    });
    if (wornOn !== null) await new WearService(this.db).log({ wornOn, lookId, actor: "owner" });
    return { id };
  }

  // 写真の日付を直す。null で日付を外す。新しい日付があれば、その日の着た記録を付ける（前の日付の記録は消さない）
  async setDate(lookId: string, photoId: string, wornOn: string | null): Promise<void> {
    if (wornOn !== null) assertWearDate(wornOn);
    const result = await this.db.prepare("UPDATE worn_photos SET worn_on = ?3 WHERE id = ?1 AND look_id = ?2").bind(photoId, lookId, wornOn).run();
    if (!result.meta.changes) throw notFound("着た写真");
    if (wornOn !== null) await new WearService(this.db).log({ wornOn, lookId, actor: "owner" });
  }

  async delete(lookId: string, photoId: string): Promise<void> {
    const row = await this.db
      .prepare("DELETE FROM worn_photos WHERE id = ?1 AND look_id = ?2 RETURNING image_key")
      .bind(photoId, lookId)
      .first<{ image_key: string }>();
    if (!row) throw notFound("着た写真");
    await this.store.removeOwned(IMAGE_PREFIX.worn, [row.image_key]);
  }
}
