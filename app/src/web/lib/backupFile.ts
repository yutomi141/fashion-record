import { BACKUP_DATA_ENTRY, BACKUP_FORMAT, BACKUP_VERSION, type BackupData, backupImageEntry } from "../../shared/backup";
import { LIMITS, UPLOAD_TYPES } from "../../shared/domain";
import { TarError, TarWriter, readTar } from "./tar";

// 書き出しのファイル（tar）の組み立てと読み取り。通信は呼び出す側が渡す関数で行い、ここは純粋に保つ

export type Progress = { done: number; total: number };
export class CancelledError extends Error {
  constructor() {
    super("途中でやめた");
    this.name = "CancelledError";
  }
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

// data.json を先頭に、画像を images/<キー> として 1 枚ずつ足す。
// 画像は fetchImage で 1 枚ずつ取り、取ったものは Blob のまま部品にする（全体を 1 つの配列にまとめない）
export async function buildBackupTar(
  data: BackupData,
  fetchImage: (key: string) => Promise<Blob>,
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => void; now?: Date } = {},
): Promise<Blob> {
  const writer = new TarWriter((options.now ?? new Date()).getTime() / 1000);
  writer.add(BACKUP_DATA_ENTRY, new Blob([JSON.stringify(data)], { type: "application/json" }));
  const total = data.images.length;
  options.onProgress?.({ done: 0, total });
  for (const [index, image] of data.images.entries()) {
    throwIfCancelled(options.signal);
    const blob = await fetchImage(image.key);
    if (blob.size !== image.bytes) throw new Error(`画像（${image.key}）の大きさが一覧と合わない。もう一度書き出す`);
    writer.add(backupImageEntry(image.key), blob);
    options.onProgress?.({ done: index + 1, total });
  }
  throwIfCancelled(options.signal);
  return writer.finish();
}

export type ParsedBackup = { data: BackupData; images: Map<string, Blob> };

// ファイルを読み、形式の名前と版・画像がそろっていることを確かめる。通らなければ、理由の文で失敗する。
// 行の中身の細かい検証はサーバーが行う
export async function parseBackupFile(file: Blob): Promise<ParsedBackup> {
  let entries;
  try {
    entries = await readTar(file);
  } catch (e) {
    if (e instanceof TarError) throw new Error(`ファイルを読み取れない: ${e.message}`);
    throw e;
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
  const dataEntry = byName.get(BACKUP_DATA_ENTRY);
  if (!dataEntry) throw new Error("ふくログの書き出しのファイルではない（data.json が無い）");

  let data: BackupData;
  try {
    data = JSON.parse(await dataEntry.text()) as BackupData;
  } catch {
    throw new Error("ファイルが壊れている（data.json を読み取れない）");
  }
  if (!data || typeof data !== "object" || data.format !== BACKUP_FORMAT) throw new Error("ふくログの書き出しのファイルではない");
  if (data.version !== BACKUP_VERSION) {
    throw new Error(`ファイルの形式の版（${String(data.version)}）が、このアプリの版（${BACKUP_VERSION}）と違うため復元できない`);
  }
  if (!Array.isArray(data.images) || !data.tables || typeof data.tables !== "object") throw new Error("ファイルが壊れている（data.json の中身が足りない）");

  const images = new Map<string, Blob>();
  let lacking = 0;
  for (const image of data.images) {
    const blob = byName.get(backupImageEntry(String(image?.key)));
    if (!blob || blob.size !== image.bytes) {
      lacking++;
      continue;
    }
    if (!(UPLOAD_TYPES as readonly string[]).includes(image.contentType) || image.bytes > LIMITS.uploadBytes) {
      throw new Error(`画像（${image.key}）の種類か大きさが、受け付けられる範囲に無い`);
    }
    images.set(image.key, new Blob([blob], { type: image.contentType }));
  }
  if (lacking > 0) throw new Error(`画像が ${lacking} 枚足りない、または大きさが合わないため復元できない`);
  return { data, images };
}
