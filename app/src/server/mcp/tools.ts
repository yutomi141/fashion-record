import { z } from "zod";
import { daysBetween, isCalendarDate } from "../../shared/dates";
import {
  CATEGORIES,
  CATEGORY_LABEL,
  DISCARD_REASONS,
  DISCARD_REASON_LABEL,
  DRAFT_KIND_LABEL,
  IMAGE_SOURCES,
  INBOX_STATUS_LABEL,
  type Item,
  LIMITS,
  LOOK_FILTERS,
  LOOK_FILTER_LABEL,
  PRODUCT_IMAGE_KEY,
  SEASONS,
  SEASON_LABEL,
} from "../../shared/domain";
import { findSameItem, similarItems } from "../../shared/itemMatch";
import { AppError, notFound } from "../errors";
import { ActivityQueries } from "../queries/activityQueries";
import { InboxQueries } from "../queries/inboxQueries";
import { ItemQueries } from "../queries/itemQueries";
import { LookQueries } from "../queries/lookQueries";
import { WearQueries } from "../queries/wearQueries";
import { InboxService } from "../services/inboxService";
import { ItemService } from "../services/itemService";
import { LookService } from "../services/lookService";
import { type Fetcher, ProductImageImporter } from "../services/productImageImporter";
import { buildSharedImageUrl, usableSecret } from "../services/sharedImageUrl";
import { SubstituteService } from "../services/substituteService";
import { WearService } from "../services/wearService";
import {
  LOOK_CROP_RULE,
  type ParsedDraftPayload,
  itemsDraftPayloadSchema,
  lookDraftPayloadSchema,
  parseTagQuery,
  parseWith,
  rectSchema,
} from "../validation";

// AI に公開するツール。
// 削除・所有の変更・登録案の確定・代用の割り当て・メモの書き込みは公開しない。破棄と代用は提案（suggest_discard_inbox・suggest_substitute・
// 登録案の suggestedSubstituteId）だけで、決めるのは本人。
// 引数は zod で検証し、誤りは日本語の文で isError として返す（handler.ts の callTool）

export type ToolContext = {
  env: Env;
  // 公開しているアドレス（短時間 URL に使う）
  origin: string;
  // 外への取得（商品画像の取り込み）。テストで差し替える
  fetcher?: Fetcher;
};

type JsonSchema = { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };

export type Tool = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  // 元に戻せない変更をする（前の画像を置き換えるなど）。省くと false
  destructive?: boolean;
  // サーバーの外（ほかのサイト）にアクセスする。省くと false
  openWorld?: boolean;
  run: (args: Record<string, unknown>, context: ToolContext) => Promise<unknown>;
};

// 画像を添えて返す結果。data は JSON の文字列にして text で返し、images は image content にする
export class ToolOutput {
  constructor(
    public readonly data: unknown,
    public readonly images: { data: string; mimeType: string }[] = [],
  ) {}
}

// 一覧の上限
const INBOX_LIST_LIMIT = 50;
const ITEM_SEARCH_DEFAULT = 20;
const ITEM_SEARCH_MAX = 50;
const LOOK_SEARCH_DEFAULT = 10;
const LOOK_SEARCH_MAX = 30;
// 操作の記録を一度に返す数（同じ時刻の記録の途中では切らないので、少し超えることがある）と、since を省いたときに遡る時間
const ACTIVITY_LIMIT = 200;
const ACTIVITY_DEFAULT_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
// 着た記録の検索の期間の上限（日）と、一度に返す数
const WEAR_SEARCH_MAX_DAYS = 366;
const WEAR_SEARCH_LIMIT = 400;

// タグの説明（save_drafts と search_looks で共通）
const TAG_NOTE = "タグは、本人がコーデを分類する自由な言葉（写真アプリのアルバム分けのようなもの。例: セットアップ、デート）。";
// アイテムの画像の決め方（save_drafts・get_inbox_image・replace_item_image の説明で共通）。
// アイテムの画像は商品の写真にする。投稿の切り抜きは、その投稿の別の服・黒帯・文字を、そのアイテムを使うほかのコーデにも持ち込むため
const ITEM_IMAGE_RULE =
  "アイテムの画像は商品の写真にする。次の順で決める。" +
  "1. まず商品を特定する（投稿からブランドと商品名を読み、Web で探す）。見つかったら、商品ページか商品画像の URL を import_product_image に渡し、返された imageKey をそのアイテムの imageKey に入れる。" +
  "2. 商品が見つからないときだけ、投稿の切り抜き（imageKey を付けずに crop を付ける）を使う。その crop には、その服だけが写るようにする（ほかの服・黒帯・文字を入れない）。" +
  "コーデそのものは、投稿の写真を表紙として使う（コーデの crop）。アイテムと投稿は、コーデの枠でつながっている。";

// image content として添える画像の大きさの上限（これを超えると URL だけを返す）
export const INLINE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const unknownKeys = (issue: { code?: string; keys?: string[] }) =>
  issue.code === "unrecognized_keys" ? `知らない引数がある: ${(issue.keys ?? []).join(", ")}` : undefined;

const idArg = (label: string) =>
  z.string({ error: `${label}を文字で渡す` }).trim().min(1, `${label}を渡す`).max(64, `${label}が正しくない`);

// 空の文字は「指定なし」として扱う
const optionalQuery = (max: number, label: string) =>
  z
    .string({ error: `${label}は文字で渡す` })
    .trim()
    .max(max, `${label}は ${max} 文字までにする`)
    .optional()
    .transform((v) => (v ? v : null));

const limitArg = (fallback: number, max: number) =>
  z
    .number({ error: "limit は整数で渡す" })
    .int("limit は整数で渡す")
    .min(1, "limit は 1 以上にする")
    .max(max, `limit は ${max} までにする`)
    .optional()
    .transform((v) => v ?? fallback);

// zod の定義から、ツールの入力の JSON Schema を作る（検証と説明がずれないようにする）
function toInputSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { io: "input" }) as JsonSchema & { $schema?: string };
  return { ...json, type: "object", properties: json.properties ?? {} };
}

function defineTool<S extends z.ZodType>(definition: {
  name: string;
  description: string;
  schema: S;
  readOnly: boolean;
  destructive?: boolean;
  openWorld?: boolean;
  run: (args: z.output<S>, context: ToolContext) => Promise<unknown>;
}): Tool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: toInputSchema(definition.schema),
    readOnly: definition.readOnly,
    destructive: definition.destructive ?? false,
    openWorld: definition.openWorld ?? false,
    run: (args, context) => definition.run(parseWith(definition.schema, args), context),
  };
}

function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

// AI に返すアイテムの形
const itemForAi = (item: Item) => ({
  id: item.id,
  category: item.category,
  categoryLabel: CATEGORY_LABEL[item.category],
  subcategory: item.subcategory,
  brand: item.brand,
  name: item.name,
  color: item.color,
  size: item.size,
  price: item.price,
  productUrl: item.productUrl,
  owned: item.owned,
  hasImage: item.imageUrl !== null,
  // 本人が書いたサイズ感などのメモ（AI は読むだけ）
  note: item.note,
});

// 日付（YYYY-MM-DD）の引数
const dateArg = (label: string) =>
  z
    .string({ error: `${label}は YYYY-MM-DD の文字で渡す` })
    .trim()
    .refine((v) => isCalendarDate(v), `${label}は YYYY-MM-DD の実在する日付で渡す`);

const tagListArg = (label: string) =>
  z
    .array(
      z
        .string({ error: `${label}のタグは文字で渡す` })
        .trim()
        .min(1, `${label}に空のタグは入れられない`)
        .max(LIMITS.tag, `タグは 1 つ ${LIMITS.tag} 文字までにする`),
      { error: `${label}はタグの文字の配列で渡す` },
    )
    .max(LIMITS.tagsPerLook, `${label}のタグは ${LIMITS.tagsPerLook} 個までにする`)
    .optional()
    .transform((v) => v ?? []);

// ── 1. 未整理の一覧 ──
const listInbox = defineTool({
  name: "list_inbox",
  description:
    "未整理（アップロード済みで、まだコーデとして登録していないスクショ）の一覧を返す。対象は「読み取り待ち」と「登録案あり」だけで、古い順。" +
    "各行は ID・状態・更新番号（version）・画像の大きさ・未確定の登録案の件数・本人が修正した登録案があるか（あれば save_drafts はできない）・" +
    "まとめた情報用の 1 枚の ID（infoInboxIds。save_drafts の infoInboxId でまとめたもの）・破棄の提案（discardSuggestion。suggest_discard_inbox で付けたもの。無ければ null）を持つ。" +
    "summary に状態ごとの件数を書いてある。登録済みと破棄したものは一覧に含めない。",
  schema: z.strictObject({}, { error: unknownKeys }),
  readOnly: true,
  run: async (_args, { env }) => {
    const { counts, entries } = await new InboxQueries(env.DB).overview(INBOX_LIST_LIMIT);
    const pending = counts.waiting + counts.drafted;
    const parts = [
      pending === 0
        ? "未整理（読み取り待ち・登録案あり）は 0 件。"
        : `未整理（読み取り待ち・登録案あり）は ${pending} 件（読み取り待ち ${counts.waiting} 件、登録案あり ${counts.drafted} 件）。`,
      `登録済みは ${counts.registered} 件（一覧には含めない）。`,
    ];
    const truncated = pending > entries.length;
    if (truncated) parts.push(`一覧は古い順に ${entries.length} 件だけを返した。`);
    return {
      summary: parts.join(""),
      counts: { waiting: counts.waiting, drafted: counts.drafted, registered: counts.registered },
      truncated,
      inbox: entries.map((entry) => ({
        id: entry.id,
        status: entry.status,
        statusLabel: INBOX_STATUS_LABEL[entry.status],
        version: entry.version,
        width: entry.width,
        height: entry.height,
        createdAt: entry.createdAt,
        openDrafts: entry.openDrafts,
        editedByOwner: entry.editedByOwner,
        infoInboxIds: entry.infoInboxIds,
        discardSuggestion: entry.discardSuggestion,
      })),
    };
  },
});

// ── 2. 未整理の画像の取得 ──
const getInboxImage = defineTool({
  name: "get_inbox_image",
  description:
    "未整理の画像 1 枚を返す。画像そのもの（image content）と、5 分間だけ有効な URL（imageUrl）の両方を返す。" +
    "画像が 2MB を超える場合は image content を付けず、URL だけを返す。" +
    "結果には、save_drafts に渡す更新番号（version）、画像の幅と高さ（px）、今ある未確定の登録案（種類 kind: look はコーデ、items はアイテムだけ）を含める。" +
    `この画像から登録案を作るときの、アイテムの画像の決め方: ${ITEM_IMAGE_RULE}`,
  schema: z.strictObject({ inboxId: idArg("inboxId").describe("未整理の ID（list_inbox の id）") }, { error: unknownKeys }),
  readOnly: true,
  run: async ({ inboxId }, { env, origin }) => {
    const found = await new InboxQueries(env.DB).withOpenDrafts(inboxId);
    if (!found) throw notFound("未整理の画像");
    const { inbox, drafts } = found;
    if (inbox.status === "discarded" || !inbox.image_key) throw new AppError(409, "この未整理は破棄してあり、画像は無い");
    const object = await env.IMAGES.get(inbox.image_key);
    if (!object) throw notFound("画像");

    const secret = usableSecret(env);
    const shared = secret ? await buildSharedImageUrl(origin, secret, inbox.id) : null;
    const mimeType = object.httpMetadata?.contentType ?? "image/jpeg";
    const inline = object.size <= INLINE_IMAGE_MAX_BYTES;
    if (!inline && !shared) {
      await object.body.cancel();
      throw new AppError(413, "画像が 2MB を超えるため添付できず、サーバーに署名の鍵が無いため URL も発行できない");
    }
    const images = inline ? [{ data: toBase64(new Uint8Array(await object.arrayBuffer())), mimeType }] : [];
    if (!inline) await object.body.cancel();

    const notes = [
      inline ? "画像を添付した。" : "画像が 2MB を超えるため添付していない。imageUrl から取得する。",
      shared ? "imageUrl は 5 分間だけ有効。" : "短時間 URL は、サーバーに署名の鍵が設定されていないため発行していない（imageUrl は null）。",
      "切り抜き範囲は、この画像の幅と高さに対する割合（0〜1）で表す。",
    ];
    return new ToolOutput(
      {
        inboxId: inbox.id,
        status: inbox.status,
        statusLabel: INBOX_STATUS_LABEL[inbox.status],
        version: inbox.version,
        width: inbox.width,
        height: inbox.height,
        contentType: mimeType,
        bytes: object.size,
        imageIncluded: inline,
        imageUrl: shared?.url ?? null,
        imageUrlExpiresAt: shared?.expiresAt ?? null,
        note: notes.join(""),
        // 登録案の種類（kind: look はコーデ、items はアイテムだけ）を、payload の外にも出す
        openDrafts: drafts.map((draft) => ({ ...draft, kind: draft.payload.kind ?? "look", kindLabel: DRAFT_KIND_LABEL[draft.payload.kind ?? "look"] })),
      },
      images,
    );
  },
});

// 代用の候補の決め方（save_drafts の suggestedSubstituteId と suggest_substitute で共通）。
// 代用の割り当て（SubstituteService.assign）と同じ条件にする（本人が「使う」を押すと、その割り当てを呼ぶため）
const SUBSTITUTE_RULE =
  "代用の候補は、お手本のアイテムを本人が持っていない（気になる）ときに、本人の手持ちで代わりに合わせられるもの。" +
  "候補にできるのは、本人が所有しているアイテム（search_items の owned: true）で、お手本と同じ種類（category）のものだけ（トップスとインナーのような別の種類は不可）。" +
  "色・形・素材・雰囲気が近いものを選ぶ。合うものが無ければ付けない。";

// コーデか、アイテムだけかの判断の基準（save_drafts の説明と各項目の説明で共通）
const DRAFT_KIND_RULE =
  "コーデか、アイテムだけかは画像を見て決める。人が着ている組み合わせの写真（インスタのコーデの投稿など）はコーデ（looks）にする。" +
  "服や商品が単体で写っている写真（買った服を撮った写真、商品ページや購入履歴のスクショ）はアイテムだけ（itemDrafts）にする。" +
  "本人が依頼の文でどちらかを指定したら、それに従う。";

// ── 3. 登録案の保存 ──
const saveDrafts = defineTool({
  name: "save_drafts",
  description:
    "未整理 1 枚に対する登録案の一式を保存する。登録案には「コーデ」（looks）と「アイテムだけ」（itemDrafts）の 2 種類がある。" +
    DRAFT_KIND_RULE +
    "アイテムだけの登録案は、確定してもアイテムだけを作成し、コーデは作成しない。1 枚に複数の商品が写っていれば、1 件の登録案（itemDrafts の要素 1 つ）に複数のアイテムを入れ、" +
    "アイテムごとに crop（その商品が写っている範囲）を付ける。アイテムの絵は、imageKey（取り込んだ商品画像）があればそれ、無ければ crop の範囲、crop も無ければ写真の全体になる。" +
    ITEM_IMAGE_RULE +
    "アイテムだけの登録案には、名前・季節・タグ・コーデの切り抜き範囲・登録済みのアイテムの ID を入れない。所有かどうか（owned）は、どちらの登録案にも渡せない（確定の前に本人が選ぶ）。" +
    "保存の前に、各アイテムを search_items（brand・name）で探す。同じ商品がもう登録してあれば、書き直さずに existingItemId でそれを指す" +
    "（アイテムだけの登録案は existingItemId を持てないので、そのアイテムを入れない）。" +
    "ブランド・商品名・色の書き方が少しでも違うと（例: 色の「黒」と「ブラック」）、確定のときに別のアイテムが作られ、重複になる。" +
    "結果の similarExisting に、似た登録済みのアイテムがある新しいアイテム（登録案ごとの items の位置 index と、似たアイテム）を返すので、同じ商品でないか確かめる。" +
    `コーデの crop は表紙にする範囲。${LOOK_CROP_RULE}` +
    `コーデの登録案のアイテム（新しいものも existingItemId のものも）には、任意で suggestedSubstituteId（代用の候補）を付けられる。${SUBSTITUTE_RULE}` +
    "本人は確定の前に、候補を使うかを選ぶ。" +
    "1 枚に複数のコーデが写っていれば、コーデごとに looks の要素を分け、それぞれ別の切り抜き範囲を付ける。" +
    "同じ未整理に保存し直すと、AI が前に保存した未確定の登録案（コーデもアイテムだけも）を、渡した一式で置き換える（増えない）。同じ内容で 2 回呼んでも結果は変わらない。" +
    "更新番号（version）が古い場合、本人が修正した登録案がある場合、確定済みの登録案がある場合は拒否する。" +
    "登録案の確定は本人がアプリで行う（このツールでは確定しない）。" +
    "同じ投稿のスクショが 2 枚あることがある（インスタの画面のままでアカウント名が写った 1 枚と、全画面にしてアカウント名の無い 1 枚。写真は同じ）。" +
    "そのときは、全画面の 1 枚の inboxId に保存し、アカウント名の写った 1 枚の ID を infoInboxId に渡す。アカウント名（sourceAccount）はその 1 枚から読み、" +
    "商品名などの文字と切り抜き範囲は全画面の 1 枚から読む。まとめた 1 枚は一覧から消え、AI がそれに作った未確定の登録案は破棄される。" +
    "写真が違う（別の投稿の）2 枚はまとめない。" +
    "新しいアイテムのブランド・商品名・色がすべて登録済みのアイテムと一致すると、確定のときに既存のアイテムが使われる。" +
    `各コーデに任意で tags を付けられ、確定したコーデに引き継がれる。${TAG_NOTE}` +
    `1 つ ${LIMITS.tag} 文字まで、1 コーデに ${LIMITS.tagsPerLook} 個まで。全角半角・大文字小文字の違いだけのタグは 1 つにまとめる。`,
  schema: z.strictObject(
    {
      inboxId: idArg("inboxId").describe("未整理の ID"),
      infoInboxId: idArg("infoInboxId")
        .optional()
        .describe("同じ投稿の、アカウント名などが写ったもう 1 枚の未整理の ID（任意）。渡すと、inboxId の未整理にまとめる"),
      version: z
        .number({ error: "version は整数で渡す" })
        .int("version は整数で渡す")
        .min(0, "version は 0 以上にする")
        .describe("get_inbox_image か list_inbox で取得したときの更新番号"),
      looks: z
        .array(lookDraftPayloadSchema, { error: "looks はコーデの配列で渡す" })
        .max(LIMITS.draftsPerSave, `looks は ${LIMITS.draftsPerSave} 件までにする`)
        .optional()
        .describe(`コーデの登録案の配列。人が着ている組み合わせの写真のときに使う。1 枚に 1 コーデなら要素は 1 つ。${DRAFT_KIND_RULE}`),
      itemDrafts: z
        .array(itemsDraftPayloadSchema, { error: "itemDrafts はアイテムだけの登録案の配列で渡す" })
        .max(LIMITS.draftsPerSave, `itemDrafts は ${LIMITS.draftsPerSave} 件までにする`)
        .optional()
        .describe(
          "アイテムだけの登録案の配列。服や商品が単体で写っている写真（買った服を撮った写真、商品ページや購入履歴のスクショ）のときに使う。" +
            "ふつうは要素 1 つで、1 枚に写っている商品をすべてその items に入れる。各要素は { items: [新しいアイテムの内容] } で、owned（所有）は渡せない。" +
            DRAFT_KIND_RULE,
        ),
    },
    { error: unknownKeys },
  )
    .refine((args) => (args.looks?.length ?? 0) + (args.itemDrafts?.length ?? 0) >= 1, "looks か itemDrafts に、登録案を 1 つ以上入れる")
    .refine(
      (args) => (args.looks?.length ?? 0) + (args.itemDrafts?.length ?? 0) <= LIMITS.draftsPerSave,
      `登録案は looks と itemDrafts を合わせて ${LIMITS.draftsPerSave} 件までにする`,
    ),
  readOnly: false,
  run: async ({ inboxId, version, looks, itemDrafts, infoInboxId }, { env }) => {
    // 登録案は、コーデ → アイテムだけの順に並べて保存する
    const payloads = [...(looks ?? []), ...(itemDrafts ?? [])];
    const result = await new InboxService(env.DB, env.IMAGES).saveAiDrafts(inboxId, version, payloads, infoInboxId ?? null);
    const similar = await similarExistingOf(env.DB, payloads);
    const similarCount = similar.reduce((sum, list) => sum + list.length, 0);
    const messages = [
      result.unchanged
        ? `前に保存した登録案と同じ内容のため、何も変えなかった（登録案 ${result.draftIds.length} 件、更新番号 ${result.version}）。`
        : `登録案を ${result.draftIds.length} 件保存した（更新番号 ${result.version}）。確定は本人がアプリで行う。`,
    ];
    if (similarCount > 0) {
      messages.push(
        `似た登録済みのアイテムがある新しいアイテムが ${similarCount} 点ある（similarExisting）。同じ商品でないか確かめる。` +
          "同じ商品なら、コーデの登録案は existingItemId で指し、アイテムだけの登録案はそのアイテムを外して、保存し直す。",
      );
    }
    return {
      ...result,
      // 登録案ごと（draftIds と同じ並び）の、似た登録済みのアイテムがある新しいアイテム
      similarExisting: result.draftIds.map((draftId, i) => ({ draftId, kind: payloads[i]?.kind ?? "look", items: similar[i] ?? [] })),
      message: messages.join(""),
    };
  },
});

// 似た登録済みのアイテム 1 つ。index は登録案の items の中の位置
type SimilarExisting = { index: number; itemId: string; brand: string | null; name: string; color: string | null };

// 登録案ごとに、新しいアイテムのうち、登録済みと同じ（ブランド・商品名・色が一致）ではないが似たアイテムがあるものを返す。
// 似たものは画面の候補と同じ判定（similarItems）で、いちばん近い 1 つ。照合の相手は 1 回の問い合わせで読む
async function similarExistingOf(db: D1Database, payloads: ParsedDraftPayload[]): Promise<SimilarExisting[][]> {
  const hasNew = payloads.some((payload) => payload.items.some((item) => !("existingItemId" in item)));
  if (!hasNew) return payloads.map(() => []);
  const targets = await new ItemQueries(db).matchTargets();
  return payloads.map((payload) =>
    payload.items.flatMap((item, index): SimilarExisting[] => {
      if ("existingItemId" in item || findSameItem(item, targets)) return [];
      const closest = similarItems(item, targets, 1)[0];
      if (!closest) return [];
      return [{ index, itemId: closest.id, brand: closest.brand ?? null, name: closest.name, color: closest.color ?? null }];
    }),
  );
}

// ── 4. 商品画像の取り込み ──
const ITEM_IMAGE_MESSAGE = { attached: "アイテムに画像を付けた。", already: "このアイテムには、すでにこの画像が付いている。", kept: "アイテムにはすでに別の画像があるため、変えなかった。" } as const;

const importProductImage = defineTool({
  name: "import_product_image",
  description:
    "商品ページか画像の URL を渡すと、サーバーが画像を取得して保存し、キー（imageKey）を返す。商品ページ（HTML）なら og:image の画像を取得し、og:image が無ければ twitter:image の画像を取得する。" +
    "ユニクロ・GU の商品ページは、URL に色の番号（colorDisplayCode）があれば、その色の商品画像を取る。" +
    "ZOZOTOWN の商品ページはサーバーから読めないので、ページで見えている商品画像の URL（https://c.imgz.jp/…）をそのまま渡す。" +
    "ほかのサイトでも商品ページで失敗したら、商品画像そのものの URL を渡す。" +
    "取得先は https だけ。画像は JPEG・PNG・WebP の 8MB まで。同じ URL は再取得せず、前の結果を返す。" +
    "返された imageKey を save_drafts の新しいアイテムの imageKey に入れると、確定のときにアイテムの画像になる。" +
    "itemId を付けると、そのアイテムに画像が無いときに限り、取り込んだ画像を付ける。" +
    "すでに画像のあるアイテムの画像を取り込んだ画像に変えるときは、返された imageKey を replace_item_image に渡す。",
  schema: z.strictObject(
    {
      url: z
        .string({ error: "url を文字で渡す" })
        .trim()
        .min(1, "url を渡す")
        .max(LIMITS.url, `url は ${LIMITS.url} 文字までにする`)
        .describe("商品ページか画像の URL（https）"),
      itemId: idArg("itemId").optional().describe("画像を付ける登録済みのアイテムの ID（任意）"),
    },
    { error: unknownKeys },
  ),
  readOnly: false,
  openWorld: true,
  run: async ({ url, itemId }, { env, fetcher }) => {
    const result = await new ProductImageImporter(env.DB, env.IMAGES, fetcher).import(url, itemId ?? null);
    const messages = [result.reused ? "前に取り込んだ画像を返した（再取得していない）。" : "画像を取り込んだ。"];
    if (result.itemImage) messages.push(ITEM_IMAGE_MESSAGE[result.itemImage]);
    return { ...result, message: messages.join("") };
  },
});

// ── 5. アイテムの検索 ──
const searchItems = defineTool({
  name: "search_items",
  description:
    "登録済みのアイテムを、ブランド・名前の一部・種類・所有で探す。条件はすべて任意で、組み合わせると全部に合うものだけを返す。" +
    `新しい順に、既定で ${ITEM_SEARCH_DEFAULT} 件、最大 ${ITEM_SEARCH_MAX} 件まで返し、超えた場合は truncated が true になる。` +
    "save_drafts で登録済みのアイテムを指すときの ID（existingItemId）を探すのに使う。" +
    "各アイテムに、本人のメモ（note。サイズ感など）・着た回数（wearCount。着た日の数）・最後に着た日（lastWornOn）・画像の出どころ（imageSource）を付ける。" +
    "imageSource は product（取り込んだ商品画像）・post（投稿のスクショの切り抜き）・owner（本人がアップロードした写真）・none（画像なし）。" +
    "imageSource: post で絞り込むと、まだ投稿の切り抜きを使っているアイテムが分かる。商品を特定して import_product_image で取り込み、replace_item_image で商品画像に置き換える。",
  schema: z.strictObject(
    {
      brand: optionalQuery(LIMITS.brand, "brand").describe("ブランドの一部（大文字と小文字は区別しない）"),
      name: optionalQuery(LIMITS.name, "name").describe("商品名の一部"),
      category: z.enum(CATEGORIES, { error: "category は outer・tops・inner・pants・shoes・bag・acc のどれか" }).optional().describe("種類"),
      owned: z.boolean({ error: "owned は true か false で渡す" }).optional().describe("true なら所有、false なら気になる（未所有）だけ"),
      imageSource: z
        .enum(IMAGE_SOURCES, { error: "imageSource は product・post・owner・none のどれか" })
        .optional()
        .describe("画像の出どころ: product（商品画像）・post（投稿の切り抜き）・owner（本人の写真）・none（画像なし）"),
      limit: limitArg(ITEM_SEARCH_DEFAULT, ITEM_SEARCH_MAX).describe(`返す件数の上限（既定 ${ITEM_SEARCH_DEFAULT}、最大 ${ITEM_SEARCH_MAX}）`),
    },
    { error: unknownKeys },
  ),
  readOnly: true,
  run: async ({ brand, name, category, owned, imageSource, limit }, { env }) => {
    const { total, items } = await new ItemQueries(env.DB).search({
      brand,
      name,
      category: category ?? null,
      owned: owned ?? null,
      imageSource: imageSource ?? null,
      limit,
    });
    const truncated = total > items.length;
    return {
      summary: `条件に合うアイテムは ${total} 件。${truncated ? `上限の ${items.length} 件だけを返した。条件を絞るか limit を増やす。` : ""}`,
      total,
      truncated,
      items: items.map((item) => ({ ...itemForAi(item), imageSource: item.imageSource, wearCount: item.wearCount, lastWornOn: item.lastWornOn })),
    };
  },
});

// ── 6. コーデの検索 ──
const searchLooks = defineTool({
  name: "search_looks",
  description:
    "コーデを、季節・揃い具合・名前の一部・タグで探す（例:「冬であと 1 点のコーデは？」）。条件はすべて任意。" +
    "揃い具合は all（すべて）・complete（フルセット: すべての枠が所有か代用。代用には、アイテムを決めずに手持ちのどれかで合わせる枠（anyOwned）も含む）・oneLeft（あと 1 点）。" +
    `${TAG_NOTE}tag は 1 つだけ指定でき、全角半角・大文字小文字の違いは区別しない。` +
    "untagged を true にすると、タグの無いコーデだけを返す（本人が手で作ったタグ無しのコーデに、set_look_tags でタグを付けるときに使う）。" +
    "各コーデのタグ・本人の着方のメモ（note）・着た回数（wearCount。着た日の数）・最後に着た日（lastWornOn）と、" +
    "枠ごとの ID（slotId。suggest_substitute に渡す）・お手本のアイテム（所有かどうか）・代用のアイテム・代用の候補（suggestedSubstitute）を返す。" +
    `新しい順に、既定で ${LOOK_SEARCH_DEFAULT} 件、最大 ${LOOK_SEARCH_MAX} 件まで返す。`,
  schema: z.strictObject(
    {
      season: z.enum(SEASONS, { error: "season は spring・summer・autumn・winter のどれか" }).optional().describe("季節"),
      filter: z
        .enum(LOOK_FILTERS, { error: "filter は all・complete・oneLeft のどれか" })
        .optional()
        .transform((v) => v ?? "all")
        .describe("揃い具合（既定は all）"),
      title: optionalQuery(LIMITS.title, "title").describe("コーデの名前の一部"),
      tag: optionalQuery(LIMITS.tag, "tag").describe("タグ（完全一致。例: セットアップ）"),
      untagged: z.boolean({ error: "untagged は true か false で渡す" }).optional().describe("true なら、タグの無いコーデだけ"),
      limit: limitArg(LOOK_SEARCH_DEFAULT, LOOK_SEARCH_MAX).describe(`返す件数の上限（既定 ${LOOK_SEARCH_DEFAULT}、最大 ${LOOK_SEARCH_MAX}）`),
    },
    { error: unknownKeys },
  ),
  readOnly: true,
  run: async ({ season, filter, title, tag, untagged, limit }, { env }) => {
    if (untagged && tag) throw new AppError(400, "tag と untagged: true は一緒に指定できない");
    const { total, looks } = await new LookQueries(env.DB).search({
      season: season ?? null,
      filter,
      title,
      tag: parseTagQuery(tag ?? undefined),
      untagged: untagged ?? false,
      limit,
    });
    const truncated = total > looks.length;
    const conditions = [
      season ? SEASON_LABEL[season] : null,
      filter === "all" ? null : LOOK_FILTER_LABEL[filter],
      title ? `名前に「${title}」` : null,
      tag ? `タグ「${tag}」` : null,
      untagged ? "タグの無い" : null,
    ].filter(Boolean);
    return {
      summary: `${conditions.length ? `${conditions.join("・")}の` : ""}コーデは ${total} 件。${truncated ? `上限の ${looks.length} 件だけを返した。` : ""}`,
      total,
      truncated,
      looks: looks.map((look) => ({
        id: look.id,
        title: look.title,
        seasons: look.seasons,
        tags: look.tags,
        note: look.note,
        wearCount: look.wearCount,
        lastWornOn: look.lastWornOn,
        sourceAccount: look.sourceAccount,
        sourceUrl: look.sourceUrl,
        totalSlots: look.total,
        filledSlots: look.filled,
        remainingSlots: look.total - look.filled,
        items: look.slots.map((slot) => ({
          // suggest_substitute に渡す枠の ID
          slotId: slot.id,
          category: slot.item.category,
          categoryLabel: CATEGORY_LABEL[slot.item.category],
          model: { id: slot.item.id, brand: slot.item.brand, name: slot.item.name, color: slot.item.color, owned: slot.item.owned },
          substitute: slot.substitute ? { id: slot.substitute.id, brand: slot.substitute.brand, name: slot.substitute.name, color: slot.substitute.color } : null,
          // 代用のアイテムを決めずに、手持ちのどれかで合わせる枠
          anyOwned: slot.anyOwned,
          filled: slot.item.owned || slot.substitute !== null || slot.anyOwned,
          // AI が出した代用の候補（本人がまだ決めていないもの）
          suggestedSubstitute: slot.suggestion
            ? { id: slot.suggestion.item.id, brand: slot.suggestion.item.brand, name: slot.suggestion.item.name, color: slot.suggestion.item.color, note: slot.suggestion.note }
            : null,
        })),
      })),
    };
  },
});

// ── 7. 操作の記録 ──
const listActivity = defineTool({
  name: "list_activity",
  description:
    "本人と AI の操作の記録を、古い順に返す（前回から何が変わったかを知るのに使う）。since より後の記録だけを返す。since を省くと直近 24 時間。" +
    `一度に ${ACTIVITY_LIMIT} 件ほどまで返し（同じ時刻の記録の途中では切らない）、続きがあれば truncated が true になる。続きは、返された nextSince を since に渡して読む。` +
    "同じ since で呼べば同じ結果になる。記録は 90 日で消える。" +
    "type は inbox_added（未整理の追加）・inbox_merged（2 枚をまとめた）・inbox_separated（分けた）・draft_saved（登録案の保存）・draft_confirmed（登録案の確定。作ったアイテムとコーデの ID を持つ）・" +
    "draft_discarded（登録案の破棄）・inbox_discarded（未整理の破棄）・item_created（アイテムを手で作成）・look_created（コーデを手で作成）・item_image_replaced（アイテムの画像の置き換え）・" +
    "discard_suggested（破棄の提案）・look_tags_changed（タグの変更）・look_cover_changed（コーデの表紙の範囲の変更。detail に前後の範囲）・" +
    "substitute_suggested（代用の候補。detail に枠の ID）・wear_logged（着た記録）・item_merged（本人が同じ服の 2 件をまとめた。detail の from を消して into に付け替えた）。" +
    "actor は owner（本人）か agent（AI）。",
  schema: z.strictObject(
    {
      since: z
        .string({ error: "since は ISO 8601 の日時の文字で渡す" })
        .trim()
        .max(40, "since は ISO 8601 の日時で渡す")
        .optional()
        .describe("この日時より後の記録を返す（ISO 8601。例: 2026-12-07T09:00:00.000Z）。省くと直近 24 時間"),
    },
    { error: unknownKeys },
  ),
  readOnly: true,
  run: async ({ since }, { env }) => {
    const from = parseSince(since);
    const { events, truncated } = await new ActivityQueries(env.DB).since(from, ACTIVITY_LIMIT);
    const nextSince = events.at(-1)?.at ?? from;
    return {
      summary: `${from} より後の記録は ${events.length} 件${truncated ? "（続きがある。nextSince を since に渡して読む）" : ""}。`,
      since: from,
      nextSince,
      truncated,
      events,
    };
  },
});

// since を、記録の時刻と同じ形（UTC、ミリ秒つきの ISO 8601）にそろえる。日付だけ（YYYY-MM-DD）か、日時を受け付ける
function parseSince(raw: string | undefined): string {
  if (raw === undefined || raw === "") return new Date(Date.now() - ACTIVITY_DEFAULT_HOURS * HOUR_MS).toISOString();
  const looksIso = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(raw);
  const time = looksIso ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(time)) throw new AppError(400, `since「${raw}」を日時として読めない。ISO 8601（例: 2026-12-07T09:00:00.000Z）で渡す`);
  return new Date(time).toISOString();
}

// ── 8. 登録案の取得 ──
const getDrafts = defineTool({
  name: "get_drafts",
  description:
    "未整理 1 枚の、未確定の登録案（確定も破棄もしていないもの）を、保存したままの内容（payload）で返す。画像は返さない（画像は get_inbox_image）。" +
    "各登録案は ID・種類（kind: look はコーデ、items はアイテムだけ）・本人が修正したか（editedByOwner。true なら save_drafts で上書きできない）・作成と更新の日時を持つ。" +
    "未整理の状態（status）と、save_drafts に渡す更新番号（version）も返す。登録案が無ければ drafts は空の配列。",
  schema: z.strictObject({ inboxId: idArg("inboxId").describe("未整理の ID（list_inbox の id）") }, { error: unknownKeys }),
  readOnly: true,
  run: async ({ inboxId }, { env }) => {
    const found = await new InboxQueries(env.DB).openDrafts(inboxId);
    if (!found) throw notFound("未整理の画像");
    const { inbox, drafts } = found;
    return {
      inboxId: inbox.id,
      status: inbox.status,
      statusLabel: INBOX_STATUS_LABEL[inbox.status],
      version: inbox.version,
      mergedInto: inbox.mergedInto,
      drafts: drafts.map((draft) => {
        const kind = draft.payload.kind ?? "look";
        return {
          draftId: draft.id,
          kind,
          kindLabel: DRAFT_KIND_LABEL[kind],
          payload: draft.payload,
          editedByOwner: draft.editedByOwner,
          createdAt: draft.createdAt,
          updatedAt: draft.updatedAt,
        };
      }),
    };
  },
});

// ── 9. コーデのタグの付け外し ──
const setLookTags = defineTool({
  name: "set_look_tags",
  description:
    `登録済みのコーデにタグを足す・外す。${TAG_NOTE}本人が付けたタグは、remove に入れない限り残す。` +
    "全角半角・大文字小文字の違いだけのタグは同じタグとみなし、すでにあるタグを足しても、無いタグを外しても何もしない。" +
    `1 つ ${LIMITS.tag} 文字まで、1 コーデに ${LIMITS.tagsPerLook} 個まで。超える場合は何も変えずに断る。変更後のタグを返す。` +
    "タグの無いコーデは search_looks の untagged: true で探せる。",
  schema: z
    .strictObject(
      {
        lookId: idArg("lookId").describe("コーデの ID（search_looks の id）"),
        add: tagListArg("add").describe("足すタグ（任意）"),
        remove: tagListArg("remove").describe("外すタグ（任意）"),
      },
      { error: unknownKeys },
    )
    .refine((args) => args.add.length + args.remove.length > 0, "add か remove に、タグを 1 つ以上入れる"),
  readOnly: false,
  run: async ({ lookId, add, remove }, { env }) => {
    const result = await new LookService(env.DB, env.IMAGES).changeTags(lookId, { add, remove }, "agent");
    return { ...result, message: result.changed ? "タグを変えた。" : "タグは変わらなかった（すでにその状態だった）。" };
  },
});

// ── 9-2. コーデの表紙の範囲 ──
const updateLookCover = defineTool({
  name: "update_look_cover",
  description:
    "登録済みのコーデの表紙の範囲（コーデの写真の切り抜き範囲）を直す。本人がアプリの「切り抜きを直す」で行うのと同じ変更。" +
    `crop は、コーデの写真の幅と高さに対する割合（0〜1）。${LOOK_CROP_RULE}` +
    "前に枠（4:5）に合わせて上下や左右を削った範囲は、コーデ全体が入る範囲に取り直す。" +
    "写真の無いコーデ（本人が自分で組んだもの。表紙は服を並べた絵）には使えない。変更は操作の記録（look_cover_changed）に前後の範囲とともに残る。",
  schema: z.strictObject(
    {
      lookId: idArg("lookId").describe("コーデの ID（search_looks の id）"),
      crop: rectSchema.describe("表紙にする範囲（コーデの写真の幅と高さに対する割合 0〜1）"),
    },
    { error: unknownKeys },
  ),
  readOnly: false,
  run: async ({ lookId, crop }, { env }) => {
    const result = await new LookService(env.DB, env.IMAGES).setCrop(lookId, crop, "agent");
    return { ...result, message: "コーデの表紙の範囲を変えた。" };
  },
});

// ── 9-3. 代用の候補 ──
const suggestSubstitute = defineTool({
  name: "suggest_substitute",
  description:
    "登録済みのコーデの枠に、代用の候補（本人の手持ちのアイテム）を出す。代用にはしない。使うか外すかは本人がアプリで決める。" +
    SUBSTITUTE_RULE +
    "出せるのは、お手本を所有しておらず、代用も「手持ちのどれか」（anyOwned）も付いていない枠だけ。" +
    "枠の ID は search_looks の items[].slotId。同じ枠にもう一度出すと、前の候補を置き換える。" +
    "本人が代用を決めた・お手本を所有にした・候補のアイテムの所有を外したときは、候補は消える。出した候補は search_looks の suggestedSubstitute に出る。",
  schema: z.strictObject(
    {
      slotId: idArg("slotId").describe("枠の ID（search_looks の items[].slotId）"),
      itemId: idArg("itemId").describe("代用の候補にする、本人が所有しているアイテムの ID（search_items の owned: true で探す）"),
      note: z
        .string({ error: "note は文字で渡す" })
        .trim()
        .max(LIMITS.note, `note は ${LIMITS.note} 文字までにする`)
        .optional()
        .transform((v) => (v ? v : null))
        .describe(`なぜ合うかの短い補足（任意、${LIMITS.note} 文字まで）。本人の画面に候補と一緒に出る`),
    },
    { error: unknownKeys },
  ),
  readOnly: false,
  run: async ({ slotId, itemId, note }, { env }) => {
    const result = await new SubstituteService(env.DB).suggest(slotId, itemId, note, "agent");
    return { ...result, message: "代用の候補を出した。使うかは本人がアプリで決める。" };
  },
});

// ── 10. アイテムの画像の置き換え ──
const replaceItemImage = defineTool({
  name: "replace_item_image",
  description:
    "登録済みのアイテムの画像を、import_product_image で取り込んだ商品画像（imageKey）に置き換える。すでに画像のあるアイテムにも使える。切り抜き範囲は外す。" +
    "前の画像が本人がアップロードした写真なら、控え（自動バックアップの置き場所）に写してから消す。前の画像がスクショや取り込んだ商品画像なら消さない。" +
    "画像の無いアイテムに付けるだけなら、import_product_image の itemId でもよい。" +
    "まだ投稿の切り抜きを画像にしているアイテムは search_items の imageSource: post で探せる。商品を特定して import_product_image で取り込み、このツールで商品画像に置き換える（投稿のスクショそのものは消さない）。",
  schema: z.strictObject(
    {
      itemId: idArg("itemId").describe("画像を置き換えるアイテムの ID（search_items の id）"),
      imageKey: z
        .string({ error: "imageKey を文字で渡す" })
        .trim()
        .regex(PRODUCT_IMAGE_KEY, "imageKey は import_product_image が返したキー（items/…）を渡す")
        .describe("import_product_image が返した imageKey"),
    },
    { error: unknownKeys },
  ),
  readOnly: false,
  destructive: true,
  run: async ({ itemId, imageKey }, { env }) => {
    const result = await new ItemService(env.DB, env.IMAGES).replaceWithProductImage(itemId, imageKey, "agent");
    const message = result.unchanged
      ? "このアイテムには、すでにこの画像が付いている。"
      : `アイテムの画像を置き換えた。${result.previousImageRemoved ? "前の写真は控えに写してから消した。" : ""}`;
    return { ...result, message };
  },
});

// ── 11. 未整理の破棄の提案 ──
const suggestDiscardInbox = defineTool({
  name: "suggest_discard_inbox",
  description:
    "未整理 1 枚を破棄してよいと思ったときに、理由を付けて本人に提案する。破棄はしない（破棄するかは本人がアプリで決める）。" +
    "理由は duplicate（同じ写真が別の未整理にある）・mistake（服と関係のない画像を誤ってアップロードした）・other（その他。note に理由を書く）。" +
    "提案できるのは、読み取り待ちか登録案ありで、ほかの未整理にまとめていない未整理だけ。もう一度呼ぶと前の提案を置き換える。" +
    "提案は list_inbox の discardSuggestion に出る。",
  schema: z
    .strictObject(
      {
        inboxId: idArg("inboxId").describe("未整理の ID（list_inbox の id）"),
        reason: z.enum(DISCARD_REASONS, { error: "reason は duplicate・mistake・other のどれか" }).describe("理由: duplicate（重複）・mistake（誤アップロード）・other（その他）"),
        note: z
          .string({ error: "note は文字で渡す" })
          .trim()
          .max(LIMITS.note, `note は ${LIMITS.note} 文字までにする`)
          .optional()
          .transform((v) => (v ? v : null))
          .describe(`補足（任意、${LIMITS.note} 文字まで）。duplicate なら同じ写真の未整理の ID など`),
      },
      { error: unknownKeys },
    ),
  readOnly: false,
  run: async ({ inboxId, reason, note }, { env }) => {
    const suggestion = await new InboxService(env.DB, env.IMAGES).suggestDiscard(inboxId, reason, note);
    return {
      inboxId,
      discardSuggestion: suggestion,
      message: `破棄を提案した（理由: ${DISCARD_REASON_LABEL[reason]}）。破棄するかは本人がアプリで決める。`,
    };
  },
});

// ── 12. 着た記録の追加 ──
const logWear = defineTool({
  name: "log_wear",
  description:
    "本人がある日に着たものを記録する。lookId（コーデ）か itemIds（アイテム）の少なくとも一方を渡す。" +
    "コーデを渡すと、枠ごとに「代用があれば代用、無ければお手本を所有しているときだけお手本」を着たアイテムにする（「手持ちのどれか」の枠と、持っていないお手本は入れない）。" +
    "itemIds のアイテムも足す。同じ日に同じコーデ（コーデが無ければ、同じアイテムの組）の記録があれば、新しく作らずにそこへアイテムを足し、alreadyLogged が true になる。" +
    "date は日本時間の今日まで（未来の日付は断る）。着た回数は search_items・search_looks の wearCount に出る。",
  schema: z
    .strictObject(
      {
        date: dateArg("date").describe("着た日（YYYY-MM-DD、日本時間。今日まで）"),
        lookId: idArg("lookId").optional().describe("着たコーデの ID（任意）"),
        itemIds: z
          .array(idArg("itemIds のアイテムの ID"), { error: "itemIds はアイテムの ID の配列で渡す" })
          .max(LIMITS.itemsPerWear, `itemIds は ${LIMITS.itemsPerWear} 点までにする`)
          .optional()
          .describe("着たアイテムの ID（任意）"),
        note: z
          .string({ error: "note は文字で渡す" })
          .trim()
          .max(LIMITS.note, `note は ${LIMITS.note} 文字までにする`)
          .optional()
          .describe(`その日のメモ（任意、${LIMITS.note} 文字まで）。同じ日の記録があれば置き換える`),
      },
      { error: unknownKeys },
    )
    .refine((args) => args.lookId !== undefined || (args.itemIds?.length ?? 0) > 0, "lookId か itemIds の少なくとも一方を渡す"),
  readOnly: false,
  run: async ({ date, lookId, itemIds, note }, { env }) => {
    const result = await new WearService(env.DB).log({ wornOn: date, lookId: lookId ?? null, itemIds: itemIds ?? [], note, actor: "agent" });
    return {
      ...result,
      message: result.alreadyLogged
        ? `${date} の同じ記録がすでにあったので、そこへ足した（アイテム ${result.items.length} 点）。`
        : `${date} に着た記録を付けた（アイテム ${result.items.length} 点）。`,
    };
  },
});

// ── 13. 着た記録の検索 ──
const searchWears = defineTool({
  name: "search_wears",
  description:
    `期間（from〜to、両端を含む、最大 ${WEAR_SEARCH_MAX_DAYS} 日）の着た記録を、新しい日から順に返す。itemId・lookId で絞り込める。` +
    "各記録は日付・コーデの ID と名前（コーデの無い記録は null）・着たアイテム（ID・ブランド・名前）・メモ・記録した人（owner は本人、agent は AI）を持つ。" +
    `最大 ${WEAR_SEARCH_LIMIT} 件まで返し、超えた場合は truncated が true になる。`,
  schema: z
    .strictObject(
      {
        from: dateArg("from").describe("期間の始まり（YYYY-MM-DD）"),
        to: dateArg("to").describe("期間の終わり（YYYY-MM-DD）"),
        itemId: idArg("itemId").optional().describe("このアイテムを着た記録だけ（任意）"),
        lookId: idArg("lookId").optional().describe("このコーデを着た記録だけ（任意）"),
      },
      { error: unknownKeys },
    )
    .refine((args) => args.from <= args.to, "from は to より前の日付にする")
    .refine((args) => daysBetween(args.from, args.to) < WEAR_SEARCH_MAX_DAYS, `期間は ${WEAR_SEARCH_MAX_DAYS} 日までにする`),
  readOnly: true,
  run: async ({ from, to, itemId, lookId }, { env }) => {
    const { total, wears } = await new WearQueries(env.DB).search({ from, to, itemId: itemId ?? null, lookId: lookId ?? null, limit: WEAR_SEARCH_LIMIT });
    const truncated = total > wears.length;
    return {
      summary: `${from}〜${to} の着た記録は ${total} 件。${truncated ? `新しい ${wears.length} 件だけを返した。期間を狭める。` : ""}`,
      total,
      truncated,
      wears: wears.map((wear) => ({
        wearId: wear.id,
        date: wear.wornOn,
        lookId: wear.lookId,
        lookTitle: wear.lookTitle,
        items: wear.items,
        note: wear.note,
        actor: wear.actor,
      })),
    };
  },
});

export const TOOLS: Tool[] = [
  listInbox,
  getInboxImage,
  getDrafts,
  saveDrafts,
  importProductImage,
  replaceItemImage,
  searchItems,
  searchLooks,
  setLookTags,
  updateLookCover,
  suggestSubstitute,
  suggestDiscardInbox,
  logWear,
  searchWears,
  listActivity,
];
