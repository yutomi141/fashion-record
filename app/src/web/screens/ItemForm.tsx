import { type FormEvent, useState } from "react";
import { CATEGORIES, CATEGORY_LABEL, type Category, type Item, type ItemInput, LIMITS } from "../../shared/domain";
import { PhotoToInbox } from "../components/PhotoToInbox";
import { FilePick, RestoredNote } from "../components/parts";
import { api, errorText } from "../lib/api";
import { mergeSameShape, notifyDataChanged, showToast, useBusy, usePersistentForm } from "../lib/hooks";
import { resizeImage } from "../lib/resizeImage";

// アクセサリーの細目の候補（任意の文字も入れられる）
const SUBCATEGORY_HINTS = ["ネックレス", "指輪", "ブレスレット", "ピアス", "ベルト", "帽子", "時計", "メガネ", "マフラー", "ストール", "手袋"];

export type ItemFormMode = { kind: "create"; category?: Category; owned?: boolean } | { kind: "edit"; item: Item };

// 入力欄の値（文字のまま持つ）。作るときは書きかけとして端末に残す
type ItemFields = {
  name: string;
  category: Category;
  subcategory: string;
  brand: string;
  color: string;
  size: string;
  price: string;
  productUrl: string;
  note: string;
  owned: boolean;
};

function initialFields(mode: ItemFormMode): ItemFields {
  const editing = mode.kind === "edit" ? mode.item : null;
  return {
    name: editing?.name ?? "",
    category: editing?.category ?? (mode.kind === "create" ? mode.category : undefined) ?? "tops",
    subcategory: editing?.subcategory ?? "",
    brand: editing?.brand ?? "",
    color: editing?.color ?? "",
    size: editing?.size ?? "",
    price: editing?.price === null || editing?.price === undefined ? "" : String(editing.price),
    productUrl: editing?.productUrl ?? "",
    note: editing?.note ?? "",
    owned: mode.kind === "create" ? (mode.owned ?? true) : false,
  };
}

// 残っていた書きかけの種類が、今の種類の一覧に無ければ使わない
function sanitizeFields(raw: unknown, initial: ItemFields): ItemFields | null {
  const merged = mergeSameShape(raw, initial);
  if (!merged) return null;
  return CATEGORIES.includes(merged.category) ? merged : { ...merged, category: initial.category };
}

// 入力欄の文字列を、サーバーへ送る形にする。誤りがあれば、その文を返す
function toInput(fields: ItemFields): Omit<ItemInput, "owned"> | string {
  const name = fields.name.trim();
  if (!name) return "名前を入れる";
  let price: number | null = null;
  if (fields.price.trim() !== "") {
    price = Number(fields.price);
    if (!Number.isInteger(price) || price < 0 || price > LIMITS.price) return "価格は 0 以上の整数で入れる";
  }
  const url = fields.productUrl.trim();
  if (url && !/^https?:\/\//.test(url)) return "URL は http:// か https:// で始める";
  const note = fields.note.trim();
  if (note.length > LIMITS.note) return `メモは ${LIMITS.note} 文字までにする`;
  return {
    category: fields.category,
    subcategory: fields.subcategory.trim() || null,
    brand: fields.brand.trim() || null,
    name,
    color: fields.color.trim() || null,
    size: fields.size.trim() || null,
    price,
    productUrl: url || null,
    note: note || null,
  };
}

// アイテムを 1 点登録する・直すフォーム。写真は任意。透明の背景の PNG は透明のまま送る。
// onDone が続きの処理（登録した服を代用にする、など）を返すときは、終わるまで送信中のままにする（二重に登録させない）。
// quietDone は、続きの結果を呼び出し側が知らせるときに、登録できた知らせを出さない（写真だけ失敗したときは出す）。
// focusField を渡すと、その欄に入力の印を置いて開く（詳細の「商品ページを登録する」から開いたとき）
export function ItemForm({
  mode,
  onDone,
  onCancel,
  quietDone = false,
  focusField,
}: {
  mode: ItemFormMode;
  onDone: (id: string) => void | Promise<void>;
  onCancel: () => void;
  quietDone?: boolean;
  focusField?: "productUrl";
}) {
  const editing = mode.kind === "edit" ? mode.item : null;
  // 作るときだけ書きかけを残す。種類を決めて開いたとき（代用の服の追加など）は、その種類ごとに分ける
  const form = usePersistentForm(mode.kind === "create" ? `item:create:${mode.category ?? "any"}` : null, initialFields(mode), sanitizeFields);
  const { name, category, subcategory, brand, color, size, price, productUrl, note, owned } = form.value;
  const patch = form.patch;
  const [photo, setPhoto] = useState<File | null>(null);
  const { busy, error, setError, run } = useBusy();
  // 細目はアクセサリーで使う。ほかの種類でも、すでに入っていれば消さずに見せる
  const showSubcategory = category === "acc" || subcategory.trim() !== "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = toInput(form.value);
    if (typeof input === "string") return setError(input);
    await run(async () => {
      // 写真は先に縮小しておく（読めない画像なら、何も登録しないうちに止める）
      const image = photo ? await resizeImage(photo, { keepTransparency: true }) : null;
      let id: string;
      if (editing) {
        await api.updateItem(editing.id, input);
        id = editing.id;
      } else {
        id = (await api.createItem({ ...input, owned })).id;
      }
      let message = editing ? "アイテムを直した" : "アイテムを登録した";
      let imageFailed = false;
      if (image) {
        try {
          await api.setItemImage(id, image.blob);
        } catch (e) {
          imageFailed = true;
          message = `${message}。写真は保存できなかった（${errorText(e, "通信に失敗した")}）`;
        }
      }
      form.clear();
      notifyDataChanged();
      if (!quietDone || imageFailed) showToast(message);
      await onDone(id);
    }, "保存できなかった");
  }

  return (
    <form onSubmit={submit} noValidate>
      <h2>{editing ? "アイテムを直す" : "アイテムを追加"}</h2>
      {form.restored ? <RestoredNote onReset={form.reset} disabled={busy} /> : null}
      {editing ? null : (
        <div className="field">
          <span>写真を入れて AI に読み取らせる</span>
          <PhotoToInbox />
          <p className="field-note">手で入れる場合は、下の欄に入力する。</p>
        </div>
      )}
      <label className="field">
        <span>名前（必須）</span>
        <input type="text" value={name} maxLength={LIMITS.name} placeholder="例：バギーデニム" onChange={(e) => patch({ name: e.target.value })} />
      </label>
      <div className="field-pair">
        <label className="field">
          <span>種類</span>
          <select value={category} onChange={(e) => patch({ category: e.target.value as Category })}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>ブランド</span>
          <input type="text" value={brand} maxLength={LIMITS.brand} onChange={(e) => patch({ brand: e.target.value })} />
        </label>
      </div>
      {showSubcategory ? (
        <label className="field">
          <span>細目（ネックレス・指輪など。任意）</span>
          <input type="text" list="subcategory-hints" value={subcategory} maxLength={LIMITS.subcategory} onChange={(e) => patch({ subcategory: e.target.value })} />
          <datalist id="subcategory-hints">
            {SUBCATEGORY_HINTS.map((hint) => (
              <option key={hint} value={hint} />
            ))}
          </datalist>
        </label>
      ) : null}
      <div className="field-trio">
        <label className="field">
          <span>色</span>
          <input type="text" value={color} maxLength={LIMITS.color} onChange={(e) => patch({ color: e.target.value })} />
        </label>
        <label className="field">
          <span>サイズ</span>
          <input type="text" value={size} maxLength={LIMITS.size} onChange={(e) => patch({ size: e.target.value })} />
        </label>
        <label className="field">
          <span>価格（円）</span>
          <input type="number" inputMode="numeric" min={0} max={LIMITS.price} value={price} onChange={(e) => patch({ price: e.target.value })} />
        </label>
      </div>
      <label className="field">
        <span>商品ページの URL</span>
        <input
          type="url"
          inputMode="url"
          autoCapitalize="none"
          value={productUrl}
          maxLength={LIMITS.url}
          autoFocus={focusField === "productUrl"}
          onChange={(e) => patch({ productUrl: e.target.value })}
        />
      </label>
      <label className="field">
        <span>メモ（サイズ感など）</span>
        <textarea value={note} maxLength={LIMITS.note} rows={2} placeholder="例：肩が少し大きい。丈はちょうど" onChange={(e) => patch({ note: e.target.value })} />
      </label>
      <div className="field">
        <span>{editing?.imageUrl ? "写真を変える（任意）" : "写真（任意）"}</span>
        <FilePick label="写真を選ぶ" file={photo} onChange={setPhoto} disabled={busy} />
        <p className="field-note">背景を切り抜いた PNG は、透明のまま保存する。商品ページのスクショでもよい。登録したあと、アイテムの詳細の「切り抜く」で服の部分だけにできる</p>
      </div>
      {editing ? null : (
        <div className="field checks">
          <label>
            <input type="checkbox" checked={owned} onChange={(e) => patch({ owned: e.target.checked })} /> 持っている
          </label>
        </div>
      )}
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
          disabled={busy}
        >
          やめる
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "保存中" : editing ? "保存" : "登録"}
        </button>
      </div>
    </form>
  );
}
