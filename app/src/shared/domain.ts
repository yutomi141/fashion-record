// 画面とサーバーの両方で使う、値の定義と型

export const SEASONS = ["spring", "summer", "autumn", "winter"] as const;
export type Season = (typeof SEASONS)[number];
export const SEASON_LABEL: Record<Season, string> = { spring: "春", summer: "夏", autumn: "秋", winter: "冬" };

export const CATEGORIES = ["outer", "tops", "inner", "pants", "shoes", "bag", "acc"] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Record<Category, string> = {
  outer: "アウター",
  tops: "トップス",
  inner: "インナー",
  pants: "パンツ",
  shoes: "シューズ",
  bag: "バッグ",
  acc: "アクセサリー",
};

export const INBOX_STATUSES = ["waiting", "drafted", "registered", "discarded"] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];
export const INBOX_STATUS_LABEL: Record<InboxStatus, string> = {
  waiting: "読み取り待ち",
  drafted: "登録案あり",
  registered: "登録済み",
  discarded: "破棄",
};

export type DraftStatus = "open" | "confirmed" | "discarded";

// 入力の上限
export const LIMITS = {
  title: 40,
  name: 60,
  brand: 30,
  color: 20,
  size: 10,
  subcategory: 20,
  account: 40,
  url: 500,
  price: 9_999_999,
  itemsPerLook: 12,
  uploadBytes: 8 * 1024 * 1024,
  imageSide: 10_000,
} as const;

export const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
// アップロード前に端末の側で縮小するときの、長辺の上限
export const UPLOAD_MAX_SIDE = 1600;

// 切り抜き範囲。元の画像の幅と高さに対する割合（0〜1）
export type Rect = { x: number; y: number; w: number; h: number };
export const FULL_RECT: Rect = { x: 0, y: 0, w: 1, h: 1 };

export type NewItemInput = {
  category: Category;
  subcategory?: string | null;
  brand?: string | null;
  name: string;
  color?: string | null;
  size?: string | null;
  price?: number | null;
  productUrl?: string | null;
  crop?: Rect | null;
};
// 登録案の中のアイテム。登録済みのアイテムを指すか、新しいアイテムの内容を持つ
export type DraftItem = { existingItemId: string } | NewItemInput;

export type DraftPayload = {
  title: string;
  seasons: Season[];
  sourceAccount?: string | null;
  sourceUrl?: string | null;
  crop: Rect;
  items: DraftItem[];
};

export type Item = {
  id: string;
  category: Category;
  subcategory: string | null;
  brand: string | null;
  name: string;
  color: string | null;
  size: string | null;
  price: number | null;
  productUrl: string | null;
  imageUrl: string | null;
  crop: Rect | null;
  owned: boolean;
};

export type LookSummary = {
  id: string;
  title: string;
  imageUrl: string | null;
  crop: Rect;
  seasons: Season[];
  total: number;
  filled: number;
};

export type Slot = { id: string; position: number; item: Item; substitute: Item | null };

export type LookDetail = LookSummary & {
  sourceAccount: string | null;
  sourceUrl: string | null;
  slots: Slot[];
};

export type Draft = {
  id: string;
  status: DraftStatus;
  editedByOwner: boolean;
  payload: DraftPayload;
  lookId: string | null;
};

export type InboxEntry = {
  id: string;
  imageUrl: string | null;
  width: number;
  height: number;
  status: InboxStatus;
  version: number;
  createdAt: string;
  drafts: Draft[];
};

export type LooksResponse = { looks: LookSummary[]; counts: Record<Season, number> };
export type ApiError = { error: string };

export type ApiKeySummary = { id: string; name: string; createdAt: string; revokedAt: string | null };
export type GrantSummary = { id: string; name: string; redirectUri: string | null; createdAt: string };
export type ConnectionsResponse = { mcpUrl: string; keys: ApiKeySummary[]; grants: GrantSummary[] };

export const imageUrl = (key: string | null): string | null => (key ? `/img/${key}` : null);
