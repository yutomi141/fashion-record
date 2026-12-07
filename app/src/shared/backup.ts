// 書き出しと復元で、画面とサーバーの両方が使う定義。
// ファイルは tar で、中身は次のとおり:
// - data.json: BackupData（形式の名前・版・書き出した日時・各テーブルの行・画像の一覧）
// - images/<キー>: 画像そのもの（例: images/items/<uuid>）。種類と大きさは data.json の images に持つ

export const BACKUP_FORMAT = "fukulog-backup";
// 形式の版。テーブルの列や中身の構成を変えたら上げる。違う版のファイルは復元しない
export const BACKUP_VERSION = 1;

export const BACKUP_DATA_ENTRY = "data.json";
export const BACKUP_IMAGE_DIR = "images/";
export const backupImageEntry = (key: string): string => `${BACKUP_IMAGE_DIR}${key}`;

// 書き出すテーブル。参照される側が先になる順（この順に入れると外部キーの制約に当たらない）。
// API キー（api_keys）は含めない。OAuth の登録と認可は KV にあり、これも含めない
// 操作の記録（activity）はログなので含めない（復元したら消す）
export const BACKUP_TABLES = [
  "items", "inbox", "drafts", "looks", "look_seasons", "look_tags", "slots", "worn_photos", "product_images", "wears", "wear_items",
] as const;
export type BackupTable = (typeof BACKUP_TABLES)[number];

export type BackupRow = Record<string, unknown>;
export type BackupImage = { key: string; contentType: string; bytes: number };

export type BackupData = {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  tables: Record<BackupTable, BackupRow[]>;
  // 行が指す画像のうち、書き出したもの
  images: BackupImage[];
  // 行が指しているのに、書き出す時点で保存先に無かった画像のキー（復元しても戻らない）
  missingImages: string[];
};

// 置き換えての復元で、利用者に入力してもらう言葉
export const RESTORE_CONFIRM_WORD = "置き換える";

// 画面に出す件数
export type BackupCounts = { looks: number; items: number; inbox: number; drafts: number; wornPhotos: number; tags: number; images: number };
export const BACKUP_COUNT_LABEL: Record<keyof BackupCounts, string> = {
  looks: "コーデ",
  items: "アイテム",
  inbox: "未整理",
  drafts: "登録案",
  wornPhotos: "着た写真",
  tags: "タグ",
  images: "画像",
};

// 今のデータの件数と、空かどうか（API キーは数えない）
export type BackupStatus = { empty: boolean; counts: BackupCounts };
// 復元の前の確認の結果。present は、同じ大きさで保存先にすでにある画像（送り直さなくてよい）
export type RestoreCheckResponse = BackupStatus & { incoming: BackupCounts; present: string[] };
export type RestoreResponse = { ok: true; counts: BackupCounts; removedImages: number };
// 毎日の自動バックアップの状態。dates は残っている控えの日付（日本時間、新しい順）
export type AutoBackupStatus = { dates: string[]; keepDays: number };

// 書き出したファイルの名前（例: fukulog-2026-12-07.tar）。日付は端末の時刻
export function backupFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `fukulog-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.tar`;
}

// 書き出した中身の件数
export function countBackup(data: Pick<BackupData, "tables" | "images">): BackupCounts {
  const tagKeys = new Set(data.tables.look_tags.map((row) => String(row.tag_key)));
  return {
    looks: data.tables.looks.length,
    items: data.tables.items.length,
    inbox: data.tables.inbox.filter((row) => row.status !== "discarded").length,
    drafts: data.tables.drafts.length,
    wornPhotos: data.tables.worn_photos.length,
    tags: tagKeys.size,
    images: data.images.length,
  };
}
