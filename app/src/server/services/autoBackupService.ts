import type { AutoBackupStatus, BackupData, RestoreResponse } from "../../shared/backup";
import { AppError, notFound } from "../errors";
import { BackupService } from "./backupService";

// 毎日の自動バックアップ（Cron で動かす。wrangler.jsonc の triggers）。
// 書き出しと同じ内容の JSON を R2 の backups/data/<日付>.json に置き、指している画像を backups/images/<キー> に写す。
// 画像のキーは中身が変わらない（置き換えると新しいキーになる）ので、まだ写していない画像だけを写す。
// 画像の保存先（inbox/ looks/ items/ worn/）とは接頭辞が違うので、ふだんの削除や復元の片付けでは消えない
export const AUTO_BACKUP_DATA_PREFIX = "backups/data/";
export const AUTO_BACKUP_IMAGE_PREFIX = "backups/images/";
// 残す日数（古いものから消す）
export const AUTO_BACKUP_KEEP = 30;
// 日付は日本時間で付ける
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export const autoBackupDate = (now: Date): string => new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);

export class AutoBackupService {
  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
  ) {}

  // 今のデータを控える。同じ日にもう一度動いたら、その日の分を置き換える
  async run(now: Date = new Date()): Promise<{ date: string; copiedImages: number; removedBackups: number }> {
    const data = await new BackupService(this.db, this.images).exportData(now);
    const date = autoBackupDate(now);
    // 画像を先に写してから、データを置く（データがあるのに画像が無い控えを作らない）
    const copied = await this.copyImages(data);
    await this.images.put(`${AUTO_BACKUP_DATA_PREFIX}${date}.json`, JSON.stringify(data), { httpMetadata: { contentType: "application/json" } });
    const removed = await this.prune();
    return { date, copiedImages: copied, removedBackups: removed };
  }

  // 残っている控えの日付（新しい順）
  async status(): Promise<AutoBackupStatus> {
    const dates = (await this.listDates()).sort().reverse();
    return { dates, keepDays: AUTO_BACKUP_KEEP };
  }

  // 控えの日の状態に戻す。画像の保存先に無い画像を控えから戻してから、ふだんの復元と同じ処理で行を入れ替える
  async restore(date: string, confirm: unknown): Promise<RestoreResponse> {
    if (!DATE_KEY.test(date)) throw new AppError(400, "日付の形が正しくない");
    const object = await this.images.get(`${AUTO_BACKUP_DATA_PREFIX}${date}.json`);
    if (!object) throw notFound("その日の自動バックアップ");
    const data = (await object.json()) as BackupData;
    for (const image of data.images ?? []) {
      const current = await this.images.head(image.key);
      if (current?.size === image.bytes) continue;
      const saved = await this.images.get(`${AUTO_BACKUP_IMAGE_PREFIX}${image.key}`);
      if (!saved) throw new AppError(400, `控えに画像が無いため戻さなかった（${image.key}）`);
      await this.images.put(image.key, saved.body, { httpMetadata: { contentType: image.contentType } });
    }
    return new BackupService(this.db, this.images).restore({ backup: data, confirm });
  }

  private async copyImages(data: BackupData): Promise<number> {
    const saved = await this.listKeys(AUTO_BACKUP_IMAGE_PREFIX);
    let copied = 0;
    for (const image of data.images) {
      if (saved.has(`${AUTO_BACKUP_IMAGE_PREFIX}${image.key}`)) continue;
      const source = await this.images.get(image.key);
      // 書き出しの一覧を作った後に消えた画像は写せない（その日の控えでは欠ける）
      if (!source) continue;
      await this.images.put(`${AUTO_BACKUP_IMAGE_PREFIX}${image.key}`, source.body, { httpMetadata: { contentType: image.contentType } });
      copied += 1;
    }
    return copied;
  }

  // 残す日数を超えた古い控え（データ）を消す。画像の控えは、ほかの日の控えが指していることがあるので残す
  private async prune(): Promise<number> {
    const dates = (await this.listDates()).sort();
    const old = dates.slice(0, Math.max(0, dates.length - AUTO_BACKUP_KEEP));
    if (old.length > 0) await this.images.delete(old.map((date) => `${AUTO_BACKUP_DATA_PREFIX}${date}.json`));
    return old.length;
  }

  private async listDates(): Promise<string[]> {
    const keys = await this.listKeys(AUTO_BACKUP_DATA_PREFIX);
    return [...keys].map((key) => key.slice(AUTO_BACKUP_DATA_PREFIX.length, -".json".length)).filter((date) => DATE_KEY.test(date));
  }

  private async listKeys(prefix: string): Promise<Set<string>> {
    const keys = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.images.list({ prefix, cursor });
      for (const object of page.objects) keys.add(object.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return keys;
  }
}
