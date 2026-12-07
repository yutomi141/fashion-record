import { IMAGE_PREFIX } from "../../shared/domain";
import { notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { ImageStore } from "./imageStore";

// 着た写真の追加と削除。画像は worn/<uuid> に保存し、行を消したら画像も消す
export class WornPhotoService {
  private readonly store: ImageStore;

  constructor(
    private readonly db: D1Database,
    images: R2Bucket,
  ) {
    this.store = new ImageStore(images);
  }

  async add(lookId: string, file: unknown, wornOn: string | null): Promise<{ id: string }> {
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
    return { id };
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
