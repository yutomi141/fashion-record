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
  // 1 枚の未整理に、AI が一度に保存できる登録案の数
  draftsPerSave: 6,
  // タグ 1 つの文字数と、1 つのコーデに付けられるタグの数
  tag: 20,
  tagsPerLook: 10,
  // メモ（コーデの着方・アイテムのサイズ感など）と、破棄の提案の補足の文字数
  note: 200,
  // 着た記録 1 回分のアイテムの数
  itemsPerWear: 20,
  uploadBytes: 8 * 1024 * 1024,
  imageSide: 10_000,
} as const;

export const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
// アップロード前に端末の側で縮小するときの、長辺の上限
export const UPLOAD_MAX_SIDE = 1600;

// 切り抜き範囲。元の画像の幅と高さに対する割合（0〜1）
export type Rect = { x: number; y: number; w: number; h: number };
export const FULL_RECT: Rect = { x: 0, y: 0, w: 1, h: 1 };

// 登録案の中の新しいアイテム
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
  // 商品画像の取り込み（AI のツール）で保存した画像のキー（items/<uuid>）。確定のときにアイテムの画像になる
  imageKey?: string | null;
};
// AI が付ける代用の候補（手持ちのアイテムの ID）。お手本を持っていないときに、手持ちで合わせる候補。
// 使うかは確定の前に本人が選ぶ（コーデの登録案だけが持つ）
export type SubstituteSuggestion = { suggestedSubstituteId?: string | null };
// 登録案の中のアイテム。登録済みのアイテムを指すか、新しいアイテムの内容を持つ
export type DraftItem = ({ existingItemId: string } | NewItemInput) & SubstituteSuggestion;

// 登録案の種類
// - look: コーデ 1 件と、その構成アイテム（種類を持たない保存済みの登録案も、これとして扱う）
// - items: アイテムだけ。新しいアイテムの配列だけを持ち、確定してもコーデは作らない
export const DRAFT_KINDS = ["look", "items"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];
export const DRAFT_KIND_LABEL: Record<DraftKind, string> = { look: "コーデ", items: "アイテムだけ" };

// コーデの登録案。kind を省いたものもコーデとして扱う
export type LookDraftPayload = {
  kind?: "look";
  title: string;
  seasons: Season[];
  sourceAccount?: string | null;
  sourceUrl?: string | null;
  crop: Rect;
  items: DraftItem[];
  // タグ（任意）。省いた登録案と、タグを持つ前に保存した登録案は、サーバーが読み出すときに空の配列にそろえる
  tags?: string[];
};

// アイテムだけの登録案。名前・季節・タグ・コーデの切り抜き範囲・登録済みのアイテムの ID は持たない。
// 所有かどうかも持たない（確定の前に本人が選び、確定の要求で渡す）
export type ItemsDraftPayload = {
  kind: "items";
  items: NewItemInput[];
};

export type DraftPayload = LookDraftPayload | ItemsDraftPayload;

export const isItemsDraft = (payload: DraftPayload): payload is ItemsDraftPayload => payload.kind === "items";

// 登録案の確定の要求。並びはどちらも登録案の items と同じ。
// - owned: アイテムごとの所有（コーデもアイテムだけも）。省くと、すべて「気になる」。登録済みのアイテムは所有にはするが、false でも所有を外さない
// - substitutes: コーデの登録案で、本人が使うと決めた代用（使わない枠は null）。省くと、AI の代用の候補をすべて使う。
//   確定のときに、代用が手持ちのままで、お手本を所有していない枠にだけ付ける
export type ConfirmDraftInput = { owned?: boolean[]; substitutes?: (string | null)[] };
// 登録案の確定の結果。
// - look: 作成した（2 回目以降は、前に作成した）コーデ
// - items: created は新しく作成したアイテムの数、reused は登録済みと同じ商品のため既存のものを使った数。
//   alreadyConfirmed は、すでに確定してあり、今回は何も作成しなかったこと
export type ConfirmDraftResponse =
  | { kind: "look"; lookId: string }
  | { kind: "items"; created: number; reused: number; alreadyConfirmed: boolean };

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
  // サイズ感などのメモ（本人が書く）
  note: string | null;
  // 「枠だけ」のアイテム（種類だけを選んで足した、写真の無い気になる）。アイテムの一覧や選ぶ画面には出ない
  frame: boolean;
};

// 「服を並べた絵」を組み立てるのに使う、アイテムの一部の項目。brand は、あと1点のコーデで足りない服の名前に使う
export type PieceItem = Pick<Item, "id" | "category" | "brand" | "name" | "imageUrl" | "crop" | "owned">;
// 枠 1 つ分の絵の材料。代用があれば代用の画像を使う（「手持ちのどれか」の枠は、お手本の画像のまま）。
// anyOwned は「手持ちのどれか」の印。あと1点のコーデで、どの枠が足りないかを見分けるのに使う
export type SlotPiece = { item: PieceItem; substitute: PieceItem | null; anyOwned: boolean };

// 着た回数（着た日の数）と、最後に着た日（YYYY-MM-DD）
export type WearStats = { wearCount: number; lastWornOn: string | null };

export type LookSummary = {
  id: string;
  title: string;
  imageUrl: string | null;
  crop: Rect;
  seasons: Season[];
  total: number;
  filled: number;
  // 枠の並び順
  pieces: SlotPiece[];
  // タグ（付けた順）
  tags: string[];
} & WearStats;

// anyOwned は「手持ちのどれか」の印（特定の代用のアイテムを決めずに、手持ちのどれかで合わせる）。
// 立っているときは substitute は null。代用か「手持ちのどれか」のどちらかがあれば、枠は揃っている
// suggestion は AI の代用の候補（無ければ null）。使うかは本人が決める
export type SubstituteSuggestionView = { item: Item; note: string | null; suggestedAt: string };
export type Slot = { id: string; position: number; item: Item; substitute: Item | null; anyOwned: boolean; suggestion: SubstituteSuggestionView | null };

// 着た写真。wornOn は YYYY-MM-DD
export type WornPhoto = { id: string; imageUrl: string; wornOn: string | null; createdAt: string };

export type LookDetail = LookSummary & {
  sourceAccount: string | null;
  sourceUrl: string | null;
  // 着方のメモ（本人が書く）
  note: string | null;
  slots: Slot[];
  wornPhotos: WornPhoto[];
};

export type Draft = {
  id: string;
  status: DraftStatus;
  editedByOwner: boolean;
  payload: DraftPayload;
  lookId: string | null;
};

// 未整理の破棄の提案の理由（AI が付ける。破棄するかは本人が決める）
export const DISCARD_REASONS = ["duplicate", "mistake", "other"] as const;
export type DiscardReason = (typeof DISCARD_REASONS)[number];
export const DISCARD_REASON_LABEL: Record<DiscardReason, string> = { duplicate: "重複", mistake: "誤アップロード", other: "その他" };
export type DiscardSuggestion = { reason: DiscardReason; reasonLabel: string; note: string | null; suggestedAt: string };

// 破棄の提案の列（inbox.discard_*）から、提案を組み立てる。提案が無ければ null
export function toDiscardSuggestion(row: {
  discard_reason: DiscardReason | null;
  discard_note: string | null;
  discard_suggested_at: string | null;
}): DiscardSuggestion | null {
  if (row.discard_reason === null || row.discard_suggested_at === null) return null;
  return { reason: row.discard_reason, reasonLabel: DISCARD_REASON_LABEL[row.discard_reason], note: row.discard_note, suggestedAt: row.discard_suggested_at };
}

export type InboxEntry = {
  id: string;
  imageUrl: string | null;
  width: number;
  height: number;
  status: InboxStatus;
  version: number;
  createdAt: string;
  drafts: Draft[];
  // 同じ投稿の、アカウント名などが写ったもう 1 枚（AI がまとめたもの）。写真と登録案は、この未整理のものを使う
  infoShots: { id: string; imageUrl: string | null }[];
  // AI の破棄の提案（無ければ null）
  discardSuggestion: DiscardSuggestion | null;
};

// タグと、そのタグが付いているコーデの件数。tag は最初に入力された表記
export type TagCount = { tag: string; count: number };
// tags は、その季節のコーデに付いているタグ（揃い具合・タグの絞り込みには左右されない）
// total は、季節をまたいだコーデの数（いくつの季節に入っていても 1 つと数える）
export type LooksResponse = { looks: LookSummary[]; counts: Record<Season, number>; total: number; tags: TagCount[] };
// すでに使っているタグ（入力の候補）。件数の多い順
export type TagsResponse = { tags: TagCount[] };
export type ApiError = { error: string };
export type OkResponse = { ok: true };
export type CreatedResponse = { id: string };

// コーデの一覧の絞り込み（フルセット／あと1点／すべて）。並びは画面に出す順。「フルセット」は、すべての枠が所有か代用のコーデ
export const LOOK_FILTERS = ["complete", "oneLeft", "all"] as const;
export type LookFilter = (typeof LOOK_FILTERS)[number];
export const LOOK_FILTER_LABEL: Record<LookFilter, string> = { all: "すべて", complete: "フルセット", oneLeft: "あと1点" };
// 画面を開いたときに選ばれている絞り込み（今すぐ着られるコーデを先に見せる）。API は指定が無ければ「すべて」を返す
export const DEFAULT_LOOK_FILTER: LookFilter = "complete";

// アイテムの一覧の絞り込み（所有／気になる／すべて）。並びは画面に出す順
export const OWNERSHIP_FILTERS = ["owned", "wanted", "all"] as const;
export type OwnershipFilter = (typeof OWNERSHIP_FILTERS)[number];
export const OWNERSHIP_FILTER_LABEL: Record<OwnershipFilter, string> = { all: "すべて", owned: "所有", wanted: "気になる" };
// 画面を開いたときに選ばれている絞り込み（持っている服を先に見せる）。API は指定が無ければ「すべて」を返す
export const DEFAULT_OWNERSHIP_FILTER: OwnershipFilter = "owned";

// 「自分で組む」コーデの作成。写真と出どころは持たない
// tags を省くと、作成ではタグ無し、更新では今のタグのまま
export type NewLookInput = { title: string; seasons: Season[]; itemIds: string[]; tags?: string[] };
// コーデの更新。itemIds の並びがそのまま枠の並びになる。残るアイテムの枠は代用を保つ。
// note（着方のメモ）を省くと今のメモのまま、null か空で消す
export type LookUpdateInput = NewLookInput & { sourceAccount?: string | null; sourceUrl?: string | null; note?: string | null };

// アイテムの作成・更新。所有は作成のときだけ受け付け、更新では所有の切り替えの API を使う
export type ItemInput = {
  category: Category;
  subcategory?: string | null;
  brand?: string | null;
  name: string;
  color?: string | null;
  size?: string | null;
  price?: number | null;
  productUrl?: string | null;
  owned?: boolean;
  // 「枠だけ」として作る（作成のときだけ。コーデの「枠だけ足す」で使う）
  frame?: boolean;
  // サイズ感などのメモ。更新で省くと今のメモのまま、null か空で消す
  note?: string | null;
};

// 一覧のアイテム。lookCount は、お手本か代用として使っているコーデの件数（同じコーデは 1 回）
export type ItemSummary = Item & { lookCount: number } & WearStats;
export type ItemsResponse = { items: ItemSummary[] };
// 詳細のアイテム。お手本・代用として使われている枠の数は、削除できるかの判断に使う
// sourcePosts は、このアイテムをお手本か代用として使っていて、元の投稿の URL があるコーデ（同じコーデは 1 回、新しい順）。
// 画面の「元の投稿を開く」に使う
export type SourcePost = { lookId: string; title: string; sourceUrl: string };
export type ItemDetail = Item & { looks: LookSummary[]; modelSlotCount: number; substituteSlotCount: number; sourcePosts: SourcePost[] } & WearStats;

// アイテムの画像の出どころ。
// - product: 取り込んだ商品画像（product_images に記録がある）
// - post: 投稿のスクショ（inbox/）の切り抜き。商品画像に置き換える候補
// - owner: 本人がアップロードした写真（items/ で、商品画像の記録に無い）
// - none: 画像が無い
export const IMAGE_SOURCES = ["product", "post", "owner", "none"] as const;
export type ImageSource = (typeof IMAGE_SOURCES)[number];
// 所有の切り替え・削除で、解除した代用の数
export type OwnedResponse = { item: Item; clearedSubstitutes: number };
// promotedSubstitutes は、お手本として入っていた枠のうち、代用をお手本に繰り上げて残した枠の数。
// removedFromLooks は、お手本として入っていて（代用が無いため）外した枠の数
export type DeleteItemResponse = { ok: true; clearedSubstitutes: number; promotedSubstitutes: number; removedFromLooks: number };
// アイテムをまとめた結果。itemId は残したアイテム。
// movedSlots: お手本か代用をまとめ先に付け替えた枠の数。removedDuplicateSlots: 同じコーデにまとめ先もあったので外した枠の数
export type MergeItemResponse = { ok: true; itemId: string; movedSlots: number; removedDuplicateSlots: number };

// 枠を「コーデから外す」前の確認。
// deletesItem: 外すとアイテムも一緒に削除する（所有しておらず、ほかの枠でお手本にも代用にも使われていない）
// lastSlot: コーデの最後の 1 点なので外せない
export type SlotRemovalPreview = { deletesItem: boolean; lastSlot: boolean };
// 枠を外した結果。itemDeleted は、お手本のアイテムも一緒に削除したか
export type RemoveSlotResponse = { ok: true; itemDeleted: boolean };
// 枠のお手本の入れ替え。itemDeleted は、前のお手本を削除したか
export type ReplaceSlotItemResponse = { ok: true; itemDeleted: boolean };

// コーデの検索（季節をまたぐ）の結果。新しい順
export type LookSearchResponse = { looks: LookSummary[] };

// 着た記録の追加の結果。alreadyLogged は、同じ日の同じ記録がすでにあり、そこに足したこと
export type WearItem = { id: string; category: Category; brand: string | null; name: string };
export type LogWearResponse = { wearId: string; alreadyLogged: boolean; items: WearItem[] };
// 着た記録の追加（本人）。wornOn を省くと日本時間の今日
export type LogWearInput = { wornOn?: string };
// コーデの着た記録 1 回分。actor は記録した側（本人か AI）、itemIds は着たアイテム
export type LookWear = { id: string; wornOn: string; actor: "owner" | "agent"; note: string | null; itemIds: string[] };
// コーデの着た記録の一覧。新しい日から順
export type LookWearsResponse = { wears: LookWear[] };

export type ApiKeySummary = { id: string; name: string; createdAt: string; revokedAt: string | null };
export type GrantSummary = { id: string; name: string; redirectUri: string | null; createdAt: string };
export type ConnectionsResponse = { mcpUrl: string; keys: ApiKeySummary[]; grants: GrantSummary[] };

// 画像の保存先（R2 のキーの接頭辞）。行が自分の接頭辞の画像だけを消す
// - inbox/: 未整理のスクショ。未整理の行が持ち主で、登録案から作ったコーデ・アイテムは参照するだけ
//   （アイテムだけの登録案から作ったアイテムも、絵として未整理のスクショを指す。アイテムの削除では消さず、
//    指しているアイテムがある間は未整理の破棄もしない）
// - looks/: 「自分で組む」コーデの写真。items/: アイテムの写真。worn/: 着た写真
export const IMAGE_PREFIX = { inbox: "inbox", look: "looks", item: "items", worn: "worn" } as const;
export type ImagePrefix = (typeof IMAGE_PREFIX)[keyof typeof IMAGE_PREFIX];

// このサーバーが付ける画像のキーの形（<接頭辞>/<uuid>）。配信と復元は、この形のキーだけを通す
export const IMAGE_KEY = /^(inbox|looks|items|worn)\/[0-9a-f-]{36}$/;

export const imageUrl = (key: string | null | undefined): string | null => (key ? `/img/${key}` : null);

// 取り込んだ商品画像のキーの形（items/<uuid>）
export const PRODUCT_IMAGE_KEY = /^items\/[0-9a-f-]{36}$/;
