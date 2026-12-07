import { type FormEvent, useState } from "react";
import {
  CATEGORIES,
  CATEGORY_LABEL,
  type Category,
  DRAFT_KINDS,
  DRAFT_KIND_LABEL,
  type DraftItem,
  type DraftKind,
  type DraftPayload,
  FULL_RECT,
  LIMITS,
  type NewItemInput,
  type Rect,
  SEASONS,
  SEASON_LABEL,
  type Season,
  imageUrl,
} from "../../shared/domain";
import { findSameItem, isIdentified, similarItems } from "../../shared/itemMatch";
import { CropEditor } from "../components/CropEditor";
import { CoverImage } from "../components/CroppedImage";
import { TagEditor } from "../components/TagEditor";
import { ItemThumb, RestoredNote, itemPlain, itemSpec } from "../components/parts";
import type { ItemsById, KnownItem } from "../lib/draftItems";
import { usePersistentForm } from "../lib/hooks";

// 新しいアイテムの入力欄（文字のまま持つ）。範囲と商品画像は AI が付けたものを保つ
type NewFields = {
  category: Category;
  subcategory: string;
  brand: string;
  name: string;
  color: string;
  size: string;
  price: string;
  productUrl: string;
  crop: Rect | null;
  imageKey: string | null;
  // AI の代用の候補（コーデの登録案だけ）。行の種類を変えたら外す
  suggestedSubstituteId: string | null;
};
// 登録案の 1 行。登録済みのアイテムを選んだ行は、選ぶ前の入力（previous）を覚えておき、選び直せるようにする。
// 登録済みのアイテムを選んでも代用の候補は残す（「これと同じ」は同じ服を指すため）
type Row =
  | { key: number; kind: "new"; fields: NewFields }
  | { key: number; kind: "existing"; itemId: string; previous: NewFields | null; suggestedSubstituteId: string | null };

let nextKey = 0;
const blankFields = (category: Category = "tops"): NewFields => ({
  category, subcategory: "", brand: "", name: "", color: "", size: "", price: "", productUrl: "", crop: null, imageKey: null, suggestedSubstituteId: null,
});
const newRow = (fields: NewFields): Row => ({ key: nextKey++, kind: "new", fields });

function rowFromDraft(item: DraftItem): Row {
  if ("existingItemId" in item) {
    return { key: nextKey++, kind: "existing", itemId: item.existingItemId, previous: null, suggestedSubstituteId: item.suggestedSubstituteId ?? null };
  }
  return newRow({
    category: item.category,
    subcategory: item.subcategory ?? "",
    brand: item.brand ?? "",
    name: item.name,
    color: item.color ?? "",
    size: item.size ?? "",
    price: item.price === null || item.price === undefined ? "" : String(item.price),
    productUrl: item.productUrl ?? "",
    crop: item.crop ?? null,
    imageKey: item.imageKey ?? null,
    suggestedSubstituteId: item.suggestedSubstituteId ?? null,
  });
}

// 代用の候補があれば、登録案の行に付ける（無ければ項目ごと省く）
const withSuggestion = (id: string | null) => (id ? { suggestedSubstituteId: id } : {});

const isUrl = (v: string) => v === "" || /^https?:\/\//.test(v);
const trimmed = (v: string) => v.trim() || null;

// 入力欄の文字列を、サーバーへ送る形にする。誤りがあれば、その文を返す
function toItem(fields: NewFields, index: number): NewItemInput | string {
  const name = fields.name.trim();
  if (!name) return `${index + 1} 点目のアイテムの名前を入れる`;
  let price: number | null = null;
  if (fields.price.trim() !== "") {
    price = Number(fields.price);
    if (!Number.isInteger(price) || price < 0 || price > LIMITS.price) return `${index + 1} 点目の価格は 0 以上の整数で入れる`;
  }
  const productUrl = fields.productUrl.trim();
  if (!isUrl(productUrl)) return `${index + 1} 点目の商品ページの URL は http:// か https:// で始める`;
  return {
    category: fields.category,
    subcategory: fields.category === "acc" ? trimmed(fields.subcategory) : null,
    name,
    brand: trimmed(fields.brand),
    color: trimmed(fields.color),
    size: trimmed(fields.size),
    price,
    productUrl: productUrl || null,
    crop: fields.crop,
    imageKey: fields.imageKey,
  };
}

const fieldsIdentity = (fields: NewFields) => ({ brand: fields.brand, name: fields.name, color: fields.color });

// 新しいアイテムの小さい画像: 取り込んだ商品画像 → スクショの中の範囲 → 無し。
// アイテムだけの登録案（wholeShot）では、範囲が無ければ写真の全体を出す（確定のときに写真の全体が絵になるため）
function NewItemThumb({ fields, shotUrl, wholeShot }: { fields: NewFields; shotUrl: string | null; wholeShot: boolean }) {
  if (fields.imageKey) return <ItemThumb item={{ imageUrl: imageUrl(fields.imageKey), crop: null }} />;
  if ((fields.crop || wholeShot) && shotUrl) return <ItemThumb item={{ imageUrl: shotUrl, crop: fields.crop }} />;
  return null;
}

const isBlank = (row: Row) =>
  row.kind === "new" &&
  [row.fields.brand, row.fields.name, row.fields.color, row.fields.size, row.fields.price, row.fields.productUrl, row.fields.subcategory].every((v) => v.trim() === "") &&
  row.fields.crop === null &&
  row.fields.imageKey === null;
// 種類ごとの、空の登録案のアイテムの並び
const defaultRows = (kind: DraftKind): Row[] => (kind === "items" ? [newRow(blankFields("tops"))] : [newRow(blankFields("tops")), newRow(blankFields("pants"))]);

// フォーム全体の入力。書きかけとして端末に残す（画像は持たず、切り抜き範囲と商品画像のキーだけ）
type DraftFields = {
  kind: DraftKind;
  title: string;
  seasons: Season[];
  account: string;
  sourceUrl: string;
  crop: Rect;
  tags: string[];
  rows: Row[];
};

function initialDraftFields(initial: DraftPayload | null, defaultSeason: Season): DraftFields {
  const kind: DraftKind = initial?.kind === "items" ? "items" : "look";
  const lookInitial = initial && initial.kind !== "items" ? initial : null;
  return {
    kind,
    title: lookInitial?.title ?? "",
    seasons: lookInitial?.seasons ?? [defaultSeason],
    account: lookInitial?.sourceAccount ?? "",
    sourceUrl: lookInitial?.sourceUrl ?? "",
    crop: lookInitial?.crop ?? FULL_RECT,
    tags: lookInitial?.tags ?? [],
    rows: initial ? initial.items.map(rowFromDraft) : defaultRows(kind),
  };
}

// ── 残っていた書きかけを確かめる（形の合わないものは捨てる） ──
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isRect = (value: unknown): value is Rect =>
  isObject(value) && (["x", "y", "w", "h"] as const).every((name) => typeof value[name] === "number" && Number.isFinite(value[name]));
const stringList = (value: unknown): string[] | null => (Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null);

function restoreFields(value: unknown): NewFields | null {
  if (!isObject(value)) return null;
  const category = CATEGORIES.find((c) => c === value.category);
  if (!category) return null;
  const text = (name: keyof NewFields) => (typeof value[name] === "string" ? (value[name] as string) : "");
  return {
    category,
    subcategory: text("subcategory"),
    brand: text("brand"),
    name: text("name"),
    color: text("color"),
    size: text("size"),
    price: text("price"),
    productUrl: text("productUrl"),
    crop: isRect(value.crop) ? value.crop : null,
    imageKey: typeof value.imageKey === "string" ? value.imageKey : null,
    suggestedSubstituteId: typeof value.suggestedSubstituteId === "string" ? value.suggestedSubstituteId : null,
  };
}

function restoreRow(value: unknown): Row | null {
  if (!isObject(value)) return null;
  if (value.kind === "existing" && typeof value.itemId === "string") {
    return {
      key: nextKey++,
      kind: "existing",
      itemId: value.itemId,
      previous: value.previous === null ? null : restoreFields(value.previous),
      suggestedSubstituteId: typeof value.suggestedSubstituteId === "string" ? value.suggestedSubstituteId : null,
    };
  }
  if (value.kind !== "new") return null;
  const fields = restoreFields(value.fields);
  return fields ? newRow(fields) : null;
}

function sanitizeDraftFields(raw: unknown, initial: DraftFields, editing: boolean): DraftFields | null {
  if (!isObject(raw)) return null;
  // 直すときは種類を変えられないので、種類が違う書きかけは使わない
  const kind = DRAFT_KINDS.find((k) => k === raw.kind);
  if (!kind || (editing && initial.kind !== kind)) return null;
  if (!Array.isArray(raw.rows)) return null;
  const rows = raw.rows.map(restoreRow);
  if (rows.some((row) => row === null)) return null;
  const seasons = stringList(raw.seasons);
  return {
    kind,
    title: typeof raw.title === "string" ? raw.title : initial.title,
    seasons: seasons ? SEASONS.filter((s) => seasons.includes(s)) : initial.seasons,
    account: typeof raw.account === "string" ? raw.account : initial.account,
    sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : initial.sourceUrl,
    crop: isRect(raw.crop) ? raw.crop : initial.crop,
    tags: stringList(raw.tags) ?? initial.tags,
    rows: rows as Row[],
  };
}

// 書きかけを比べるときは、行の番号（画面の中だけで使う key）を見ない
const withoutKeys = (fields: DraftFields) => ({ ...fields, rows: fields.rows.map(({ key: _key, ...row }) => row) });

// 同じアイテムの判定の、入力中の行への表示。
// 3 つが一致すれば同じアイテムにする。一致しなくても似たものがあれば候補を出す（書き方の違いで重複を作らないように）。
// onPick が無い場合（アイテムだけの登録案）は選べないので、いちばん近いものの名前と、そろえ方だけを出す
function MatchHint({ fields, items, onPick }: { fields: NewFields; items: KnownItem[]; onPick?: (item: KnownItem) => void }) {
  if (!fields.name.trim() && !fields.brand.trim()) return null;
  const identified = isIdentified(fieldsIdentity(fields));
  if (identified) {
    const same = findSameItem(fieldsIdentity(fields), items);
    if (same) return <p className="field-note">登録済みの「{itemPlain(same)}」と同じアイテムとして登録する（サイズは登録済みのまま）。</p>;
  }
  const similar = similarItems({ ...fieldsIdentity(fields), category: fields.category }, items);
  if (similar.length === 0) return null;
  if (!onPick) {
    const closest = similar[0] as KnownItem;
    return (
      <p className="field-note">
        似た登録済みのアイテム「{itemPlain(closest)}」がある。
        {isIdentified(closest) ? "同じものなら、ブランド・名前・色をそろえると登録済みのものを使う。" : "同じものなら、この行を外して登録済みのものを使う。"}
      </p>
    );
  }
  return (
    <div className="candidates">
      <p className="field-note">
        {identified
          ? "ブランド・名前・色の書き方が登録済みと違うと、別のアイテムとして登録する。同じものがあれば選ぶ。"
          : "ブランド・名前・色のどれかが空なので、自動では同じアイテムにしない。同じものがあれば選ぶ。"}
      </p>
      {similar.map((item) => (
        <div className="pick with-action" key={item.id}>
          <ItemThumb item={item} />
          <div className="item-info">
            <div className="item-name">{itemPlain(item)}</div>
            <span className="item-spec">{[CATEGORY_LABEL[item.category], itemSpec(item), item.owned ? "所有" : "気になる"].filter(Boolean).join("・")}</span>
          </div>
          <button type="button" className="link" onClick={() => onPick(item)}>
            これと同じ
          </button>
        </div>
      ))}
    </div>
  );
}

// 登録案の作成と修正。切り抜き範囲は CropEditor で直す。
// storageKey は書きかけを端末に残す場所（未整理・登録案と、その版ごと）。版が変わった（AI が直した）ら、古い書きかけは使わない
export function DraftForm({
  shotUrl,
  initial,
  items,
  defaultSeason,
  storageKey,
  onSubmit,
  onCancel,
}: {
  shotUrl: string | null;
  initial: DraftPayload | null;
  items: ItemsById;
  defaultSeason: Season;
  storageKey: string;
  onSubmit: (payload: DraftPayload) => Promise<void>;
  onCancel: () => void;
}) {
  // 初めの値は開いたときに 1 回だけ作る（行の番号を描くたびに増やさない）
  const [initialFields] = useState(() => initialDraftFields(initial, defaultSeason));
  const form = usePersistentForm(storageKey, initialFields, (raw, base) => sanitizeDraftFields(raw, base, initial !== null), withoutKeys);
  // 種類は、作るときだけ選べる。直すときは元の登録案の種類のまま
  const { kind, title, seasons, account, sourceUrl, crop, tags, rows } = form.value;
  const itemsOnly = kind === "items";
  const setTitle = (value: string) => form.patch({ title: value });
  const setAccount = (value: string) => form.patch({ account: value });
  const setSourceUrl = (value: string) => form.patch({ sourceUrl: value });
  const setCrop = (value: Rect) => form.patch({ crop: value });
  const setTags = (value: string[]) => form.patch({ tags: value });
  const setRows = (update: Row[] | ((list: Row[]) => Row[])) =>
    form.setValue((prev) => ({ ...prev, rows: typeof update === "function" ? update(prev.rows) : update }));
  const [editingCrop, setEditingCrop] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const known = [...items.values()];

  // 種類を変えた行は別の服になるので、代用の候補（お手本と同じ種類のもの）を外す
  const patchFields = (key: number, patch: Partial<NewFields>) =>
    setRows((list) =>
      list.map((row) => {
        if (row.key !== key || row.kind !== "new") return row;
        const changedKind = patch.category !== undefined && patch.category !== row.fields.category;
        return { ...row, fields: { ...row.fields, ...patch, ...(changedKind ? { suggestedSubstituteId: null } : {}) } };
      }),
    );
  const replaceRow = (key: number, next: Row) => setRows((list) => list.map((row) => (row.key === key ? next : row)));
  const removeRow = (key: number) => setRows((list) => list.filter((row) => row.key !== key));
  const toggleSeason = (season: Season) =>
    form.setValue((prev) => ({ ...prev, seasons: prev.seasons.includes(season) ? prev.seasons.filter((s) => s !== season) : [...prev.seasons, season] }));

  // 種類を切り替える。まだ何も入れていなければ、その種類の空の並びにする
  const switchKind = (next: DraftKind) => {
    if (next === kind) return;
    setError("");
    form.setValue((prev) => ({ ...prev, kind: next, rows: prev.rows.every(isBlank) ? defaultRows(next) : prev.rows }));
  };

  async function submitItems() {
    const converted: NewItemInput[] = [];
    for (const [index, row] of rows.entries()) {
      if (row.kind === "existing") return setError(`${index + 1} 点目は登録済みのアイテムを指している。アイテムだけの登録案には入れられないので、外すか入力に戻す`);
      const item = toItem(row.fields, index);
      if (typeof item === "string") return setError(item);
      converted.push(item);
    }
    setError("");
    setSending(true);
    try {
      await onSubmit({ kind: "items", items: converted });
      form.clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : "登録案を保存できなかった");
      setSending(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    if (rows.length === 0) return setError("アイテムを 1 つ以上入れる");
    if (itemsOnly) return submitItems();
    if (!title.trim()) return setError("名前を入れる");
    if (seasons.length === 0) return setError("季節を 1 つ以上選ぶ");
    if (rows.length === 0) return setError("アイテムを 1 つ以上入れる");
    if (!isUrl(sourceUrl.trim())) return setError("元の投稿の URL は http:// か https:// で始める");
    const converted: DraftItem[] = [];
    for (const [index, row] of rows.entries()) {
      if (row.kind === "existing") {
        converted.push({ existingItemId: row.itemId, ...withSuggestion(row.suggestedSubstituteId) });
        continue;
      }
      const item = toItem(row.fields, index);
      if (typeof item === "string") return setError(item);
      converted.push({ ...item, ...withSuggestion(row.fields.suggestedSubstituteId) });
    }
    const chosen = converted.flatMap((item) => ("existingItemId" in item ? [item.existingItemId] : []));
    if (new Set(chosen).size !== chosen.length) return setError("同じ登録済みのアイテムを 2 回選んでいる");
    setError("");
    setSending(true);
    try {
      await onSubmit({
        kind: "look",
        title: title.trim(),
        seasons,
        sourceAccount: account.trim().replace(/^@/, "") || null,
        sourceUrl: sourceUrl.trim() || null,
        crop,
        items: converted,
        tags,
      });
      form.clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : "登録案を保存できなかった");
      setSending(false);
    }
  }

  if (editingCrop && shotUrl) {
    return (
      <CropEditor
        src={shotUrl}
        initial={crop}
        saveLabel="この範囲にする"
        onCancel={() => setEditingCrop(false)}
        onSave={async (next) => {
          setCrop(next);
          setEditingCrop(false);
        }}
      />
    );
  }

  return (
    <form onSubmit={submit} noValidate>
      <h2>{initial ? `${itemsOnly ? "アイテムだけの" : ""}登録案を直す` : "登録案を作る"}</h2>
      {form.restored ? <RestoredNote onReset={form.reset} disabled={sending} /> : null}
      {initial ? null : (
        <div className="field">
          <span>種類</span>
          <div className="filters">
            {DRAFT_KINDS.map((option) => (
              <button key={option} type="button" aria-pressed={kind === option} onClick={() => switchKind(option)} disabled={sending}>
                {DRAFT_KIND_LABEL[option]}
              </button>
            ))}
          </div>
          <p className="field-note">
            {itemsOnly ? "服や商品が単体で写っている写真。アイテムだけを登録し、コーデは作らない。" : "人が着ている組み合わせの写真。コーデと、その構成アイテムを登録する。"}
          </p>
        </div>
      )}
      {itemsOnly ? null : (
        <LookFields
          shotUrl={shotUrl}
          crop={crop}
          title={title}
          seasons={seasons}
          tags={tags}
          account={account}
          sourceUrl={sourceUrl}
          sending={sending}
          onEditCrop={() => setEditingCrop(true)}
          onTitle={setTitle}
          onToggleSeason={toggleSeason}
          onTags={setTags}
          onAccount={setAccount}
          onSourceUrl={setSourceUrl}
        />
      )}
      {itemsOnly && shotUrl ? (
        <p className="field-note">各アイテムの絵は、取り込んだ商品画像があればそれ、無ければ写真（範囲が無ければ写真の全体）を使う。</p>
      ) : null}
      {rows.map((row, index) => (
        <fieldset className="item-fields" key={row.key}>
          <legend>
            アイテム {index + 1}
            {rows.length > 1 ? (
              <button type="button" className="link quiet" onClick={() => removeRow(row.key)}>
                登録案から外す
              </button>
            ) : null}
          </legend>
          {row.kind === "existing" ? (
            <>
              <ExistingRow
                item={items.get(row.itemId) ?? null}
                canRevert={row.previous !== null}
                onRevert={() =>
                  row.previous && replaceRow(row.key, { key: row.key, kind: "new", fields: { ...row.previous, suggestedSubstituteId: row.suggestedSubstituteId } })
                }
              />
              {itemsOnly ? null : <SuggestionNote itemId={row.suggestedSubstituteId} items={items} />}
            </>
          ) : (
            <>
              <NewItemThumb fields={row.fields} shotUrl={shotUrl} wholeShot={itemsOnly} />
              <div className="field-pair">
                <label className="field">
                  <span>種類</span>
                  <select value={row.fields.category} onChange={(e) => patchFields(row.key, { category: e.target.value as Category })}>
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {CATEGORY_LABEL[c]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>ブランド</span>
                  <input type="text" value={row.fields.brand} maxLength={LIMITS.brand} onChange={(e) => patchFields(row.key, { brand: e.target.value })} />
                </label>
              </div>
              {row.fields.category === "acc" ? (
                <label className="field">
                  <span>細目（ネックレス・指輪・帽子など）</span>
                  <input type="text" value={row.fields.subcategory} maxLength={LIMITS.subcategory} onChange={(e) => patchFields(row.key, { subcategory: e.target.value })} />
                </label>
              ) : null}
              <label className="field">
                <span>名前（必須）</span>
                <input type="text" value={row.fields.name} maxLength={LIMITS.name} onChange={(e) => patchFields(row.key, { name: e.target.value })} />
              </label>
              <div className="field-trio">
                <label className="field">
                  <span>色</span>
                  <input type="text" value={row.fields.color} maxLength={LIMITS.color} onChange={(e) => patchFields(row.key, { color: e.target.value })} />
                </label>
                <label className="field">
                  <span>サイズ</span>
                  <input type="text" value={row.fields.size} maxLength={LIMITS.size} onChange={(e) => patchFields(row.key, { size: e.target.value })} />
                </label>
                <label className="field">
                  <span>価格（円）</span>
                  <input type="number" inputMode="numeric" min={0} max={LIMITS.price} value={row.fields.price} onChange={(e) => patchFields(row.key, { price: e.target.value })} />
                </label>
              </div>
              <label className="field">
                <span>商品ページの URL</span>
                <input type="url" inputMode="url" autoCapitalize="none" value={row.fields.productUrl} maxLength={LIMITS.url} onChange={(e) => patchFields(row.key, { productUrl: e.target.value })} />
              </label>
              {row.fields.imageKey ? (
                <div className="tool-links">
                  <span className="field-note">取り込んだ商品画像を、登録のときにアイテムの画像にする。</span>
                  <button type="button" className="link quiet" onClick={() => patchFields(row.key, { imageKey: null })}>
                    商品画像を外す
                  </button>
                </div>
              ) : null}
              <MatchHint
                fields={row.fields}
                items={known}
                onPick={
                  itemsOnly
                    ? undefined
                    : (item) =>
                        replaceRow(row.key, { key: row.key, kind: "existing", itemId: item.id, previous: row.fields, suggestedSubstituteId: row.fields.suggestedSubstituteId })
                }
              />
              {itemsOnly ? null : <SuggestionNote itemId={row.fields.suggestedSubstituteId} items={items} />}
            </>
          )}
        </fieldset>
      ))}
      {rows.length < LIMITS.itemsPerLook ? (
        <button type="button" className="link" onClick={() => setRows((list) => [...list, newRow(blankFields())])}>
          ＋ アイテムを追加
        </button>
      ) : null}

      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            form.clear();
            onCancel();
          }}
          disabled={sending}
        >
          やめる
        </button>
        <button type="submit" className="btn primary" disabled={sending}>
          {sending ? "保存中" : "登録案を保存"}
        </button>
      </div>
    </form>
  );
}

// コーデの登録案だけが持つ欄（切り抜き・名前・季節・タグ・出どころ）
function LookFields({
  shotUrl,
  crop,
  title,
  seasons,
  tags,
  account,
  sourceUrl,
  sending,
  onEditCrop,
  onTitle,
  onToggleSeason,
  onTags,
  onAccount,
  onSourceUrl,
}: {
  shotUrl: string | null;
  crop: Rect;
  title: string;
  seasons: Season[];
  tags: string[];
  account: string;
  sourceUrl: string;
  sending: boolean;
  onEditCrop: () => void;
  onTitle: (value: string) => void;
  onToggleSeason: (season: Season) => void;
  onTags: (tags: string[]) => void;
  onAccount: (value: string) => void;
  onSourceUrl: (value: string) => void;
}) {
  return (
    <>
      {shotUrl ? (
        <div className="crop-pick">
          <div className="look-photo">
            <CoverImage src={shotUrl} crop={crop} alt="切り抜き後" />
          </div>
          <div>
            <p className="lead">一覧に出す範囲。範囲の全体が表紙に出るので、頭から靴まで入れる。インスタのボタンや黒帯を除く。1 枚に複数のコーデがあれば、登録案ごとに範囲を分ける。</p>
            <button type="button" className="link" onClick={onEditCrop} disabled={sending}>
              切り抜きを直す
            </button>
          </div>
        </div>
      ) : null}
      <label className="field">
        <span>名前（必須）</span>
        <input type="text" value={title} maxLength={LIMITS.title} placeholder="例：ニット × グレーデニム" onChange={(e) => onTitle(e.target.value)} />
      </label>
      <div className="field">
        <span>季節（1 つ以上）</span>
        <div className="checks">
          {SEASONS.map((s) => (
            <label key={s}>
              <input type="checkbox" checked={seasons.includes(s)} onChange={() => onToggleSeason(s)} /> {SEASON_LABEL[s]}
            </label>
          ))}
        </div>
      </div>
      <TagEditor tags={tags} onChange={onTags} disabled={sending} />
      <label className="field">
        <span>インスタのアカウント名</span>
        <input type="text" value={account} maxLength={LIMITS.account} autoCapitalize="none" onChange={(e) => onAccount(e.target.value)} />
      </label>
      <label className="field">
        <span>元の投稿の URL</span>
        <input type="url" inputMode="url" autoCapitalize="none" value={sourceUrl} maxLength={LIMITS.url} onChange={(e) => onSourceUrl(e.target.value)} />
      </label>
    </>
  );
}

// AI の代用の候補の知らせ。使うかは登録案の画面で選ぶ
function SuggestionNote({ itemId, items }: { itemId: string | null; items: ItemsById }) {
  if (!itemId) return null;
  const item = items.get(itemId);
  return <p className="field-note">代用の候補：{item ? itemPlain(item) : "見つからないアイテム"}（使うかは登録の前に選ぶ）</p>;
}

// 登録済みのアイテムを指す行
function ExistingRow({ item, canRevert, onRevert }: { item: KnownItem | null; canRevert: boolean; onRevert: () => void }) {
  return (
    <div className="pick">
      {item ? <ItemThumb item={item} /> : <div className="thumb">画像なし</div>}
      <div className="item-info">
        <div className="item-cat">登録済みのアイテムを使う</div>
        <div className="item-name">{item ? itemPlain(item) : "見つからないアイテム（外して入れ直す）"}</div>
        {item ? <span className="item-spec">{[CATEGORY_LABEL[item.category], itemSpec(item)].filter(Boolean).join("・")}</span> : null}
        {canRevert ? (
          <button type="button" className="link quiet" onClick={onRevert}>
            選び直す（入力に戻す）
          </button>
        ) : null}
      </div>
    </div>
  );
}
