import { type ImagePrefix, LIMITS, UPLOAD_TYPES } from "../../shared/domain";
import { AppError } from "../errors";

// 画像の保存と削除。アップロードの検証（種類・大きさ・空）をここにまとめる
export class ImageStore {
  constructor(private readonly images: R2Bucket) {}

  // 送られたファイルを検証する。通らなければ利用者に出せる文で失敗する
  static validate(file: unknown): File {
    if (!(file instanceof File)) throw new AppError(400, "画像を選ぶ");
    if (!(UPLOAD_TYPES as readonly string[]).includes(file.type)) {
      throw new AppError(415, "JPEG・PNG・WebP の画像だけアップロードできる");
    }
    if (file.size === 0) throw new AppError(400, "画像が空になっている");
    if (file.size > LIMITS.uploadBytes) throw new AppError(413, "画像が大きすぎる（8MB まで）");
    return file;
  }

  // 検証してから <接頭辞>/<uuid> に保存し、キーを返す。種類（PNG の透明を含む）はそのまま保つ
  async save(prefix: ImagePrefix, file: unknown): Promise<string> {
    const valid = ImageStore.validate(file);
    const key = `${prefix}/${crypto.randomUUID()}`;
    await this.images.put(key, await valid.arrayBuffer(), { httpMetadata: { contentType: valid.type } });
    return key;
  }

  // 行の作成・更新に失敗したときに、保存した画像を残さない
  async saveWith<T>(prefix: ImagePrefix, file: unknown, write: (key: string) => Promise<T>): Promise<T> {
    const key = await this.save(prefix, file);
    try {
      return await write(key);
    } catch (e) {
      await this.removeQuietly([key]);
      throw e;
    }
  }

  // 指定した接頭辞の画像だけを消す。ほかの行が持ち主の画像（未整理のスクショなど）は消さない。
  // 行の削除は済んでいるので、画像の削除に失敗しても利用者への応答は失敗にしない（ログに残す）
  async removeOwned(prefix: ImagePrefix, keys: (string | null | undefined)[]): Promise<void> {
    await this.removeQuietly(keys.filter((key): key is string => typeof key === "string" && key.startsWith(`${prefix}/`)));
  }

  private async removeQuietly(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      await this.images.delete(keys);
    } catch (e) {
      console.error("画像を消せなかった", keys, e);
    }
  }
}
