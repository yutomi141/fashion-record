import { z } from "zod";
import {
  CATEGORIES,
  CATEGORY_LABEL,
  DRAFT_KIND_LABEL,
  INBOX_STATUS_LABEL,
  type Item,
  LIMITS,
  LOOK_FILTERS,
  LOOK_FILTER_LABEL,
  SEASONS,
  SEASON_LABEL,
} from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { InboxQueries } from "../queries/inboxQueries";
import { ItemQueries } from "../queries/itemQueries";
import { LookQueries } from "../queries/lookQueries";
import { InboxService } from "../services/inboxService";
import { type Fetcher, ProductImageImporter } from "../services/productImageImporter";
import { buildSharedImageUrl, usableSecret } from "../services/sharedImageUrl";
import { itemsDraftPayloadSchema, lookDraftPayloadSchema, parseTagQuery, parseWith } from "../validation";

// AI に公開するツール（要件定義書 4.7 の 6 つ）。
// 削除・所有の変更・登録案の確定は公開しない。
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

// タグの説明（save_drafts と search_looks で共通）
const TAG_NOTE = "タグは、本人がコーデを分類する自由な言葉（写真アプリのアルバム分けのようなもの。例: セットアップ、デート）。";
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
  run: (args: z.output<S>, context: ToolContext) => Promise<unknown>;
}): Tool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: toInputSchema(definition.schema),
    readOnly: definition.readOnly,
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
});

// ── 1. 未整理の一覧 ──
const listInbox = defineTool({
  name: "list_inbox",
  description:
    "未整理（アップロード済みで、まだコーデとして登録していないスクショ）の一覧を返す。対象は「読み取り待ち」と「登録案あり」だけで、古い順。" +
    "各行は ID・状態・更新番号（version）・画像の大きさ・未確定の登録案の件数・本人が修正した登録案があるか（あれば save_drafts はできない）・" +
    "まとめた情報用の 1 枚の ID（infoInboxIds。save_drafts の infoInboxId でまとめたもの）を持つ。" +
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
    "結果には、save_drafts に渡す更新番号（version）、画像の幅と高さ（px）、今ある未確定の登録案（種類 kind: look はコーデ、items はアイテムだけ）を含める。",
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

// コーデか、アイテムだけかの判断の基準（save_drafts の説明と各項目の説明で共通。要件定義書 4.5）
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
    "アイテムだけの登録案には、名前・季節・タグ・コーデの切り抜き範囲・登録済みのアイテムの ID を入れない。所有かどうか（owned）は渡せない（確定の前に本人が選ぶ）。" +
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
    const result = await new InboxService(env.DB, env.IMAGES).saveAiDrafts(inboxId, version, [...(looks ?? []), ...(itemDrafts ?? [])], infoInboxId ?? null);
    return {
      ...result,
      message: result.unchanged
        ? `前に保存した登録案と同じ内容のため、何も変えなかった（登録案 ${result.draftIds.length} 件、更新番号 ${result.version}）。`
        : `登録案を ${result.draftIds.length} 件保存した（更新番号 ${result.version}）。確定は本人がアプリで行う。`,
    };
  },
});

// ── 4. 商品画像の取り込み ──
const ITEM_IMAGE_MESSAGE = { attached: "アイテムに画像を付けた。", already: "このアイテムには、すでにこの画像が付いている。", kept: "アイテムにはすでに別の画像があるため、変えなかった。" } as const;

const importProductImage = defineTool({
  name: "import_product_image",
  description:
    "商品ページか画像の URL を渡すと、サーバーが画像を取得して保存し、キー（imageKey）を返す。商品ページ（HTML）なら og:image の画像を取得する。" +
    "ユニクロ・GU の商品ページは、URL に色の番号（colorDisplayCode）があれば、その色の商品画像を取る。" +
    "ZOZOTOWN の商品ページはサーバーから読めないので、ページで見えている商品画像の URL（https://c.imgz.jp/…）をそのまま渡す。" +
    "ほかのサイトでも商品ページで失敗したら、商品画像そのものの URL を渡す。" +
    "取得先は https だけ。画像は JPEG・PNG・WebP の 8MB まで。同じ URL は再取得せず、前の結果を返す。" +
    "返された imageKey を save_drafts の新しいアイテムの imageKey に入れると、確定のときにアイテムの画像になる。" +
    "itemId を付けると、そのアイテムに画像が無いときに限り、取り込んだ画像を付ける。",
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
    "save_drafts で登録済みのアイテムを指すときの ID（existingItemId）を探すのに使う。",
  schema: z.strictObject(
    {
      brand: optionalQuery(LIMITS.brand, "brand").describe("ブランドの一部（大文字と小文字は区別しない）"),
      name: optionalQuery(LIMITS.name, "name").describe("商品名の一部"),
      category: z.enum(CATEGORIES, { error: "category は outer・tops・inner・pants・shoes・bag・acc のどれか" }).optional().describe("種類"),
      owned: z.boolean({ error: "owned は true か false で渡す" }).optional().describe("true なら所有、false なら気になる（未所有）だけ"),
      limit: limitArg(ITEM_SEARCH_DEFAULT, ITEM_SEARCH_MAX).describe(`返す件数の上限（既定 ${ITEM_SEARCH_DEFAULT}、最大 ${ITEM_SEARCH_MAX}）`),
    },
    { error: unknownKeys },
  ),
  readOnly: true,
  run: async ({ brand, name, category, owned, limit }, { env }) => {
    const { total, items } = await new ItemQueries(env.DB).search({ brand, name, category: category ?? null, owned: owned ?? null, limit });
    const truncated = total > items.length;
    return {
      summary: `条件に合うアイテムは ${total} 件。${truncated ? `上限の ${items.length} 件だけを返した。条件を絞るか limit を増やす。` : ""}`,
      total,
      truncated,
      items: items.map(itemForAi),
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
    "各コーデのタグと、枠ごとのお手本のアイテム（所有かどうか）と代用のアイテムを返す。" +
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
      limit: limitArg(LOOK_SEARCH_DEFAULT, LOOK_SEARCH_MAX).describe(`返す件数の上限（既定 ${LOOK_SEARCH_DEFAULT}、最大 ${LOOK_SEARCH_MAX}）`),
    },
    { error: unknownKeys },
  ),
  readOnly: true,
  run: async ({ season, filter, title, tag, limit }, { env }) => {
    const { total, looks } = await new LookQueries(env.DB).search({ season: season ?? null, filter, title, tag: parseTagQuery(tag ?? undefined), limit });
    const truncated = total > looks.length;
    const conditions = [
      season ? SEASON_LABEL[season] : null,
      filter === "all" ? null : LOOK_FILTER_LABEL[filter],
      title ? `名前に「${title}」` : null,
      tag ? `タグ「${tag}」` : null,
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
        sourceAccount: look.sourceAccount,
        sourceUrl: look.sourceUrl,
        totalSlots: look.total,
        filledSlots: look.filled,
        remainingSlots: look.total - look.filled,
        items: look.slots.map((slot) => ({
          category: slot.item.category,
          categoryLabel: CATEGORY_LABEL[slot.item.category],
          model: { id: slot.item.id, brand: slot.item.brand, name: slot.item.name, color: slot.item.color, owned: slot.item.owned },
          substitute: slot.substitute ? { id: slot.substitute.id, brand: slot.substitute.brand, name: slot.substitute.name, color: slot.substitute.color } : null,
          // 代用のアイテムを決めずに、手持ちのどれかで合わせる枠
          anyOwned: slot.anyOwned,
          filled: slot.item.owned || slot.substitute !== null || slot.anyOwned,
        })),
      })),
    };
  },
});

export const TOOLS: Tool[] = [listInbox, getInboxImage, saveDrafts, importProductImage, searchItems, searchLooks];
