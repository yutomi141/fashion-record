import { type FormEvent, useState } from "react";
import {
  CATEGORIES,
  CATEGORY_LABEL,
  type Category,
  type DraftPayload,
  FULL_RECT,
  LIMITS,
  type NewItemInput,
  SEASONS,
  SEASON_LABEL,
  type Season,
} from "../../shared/domain";

type ItemFields = { key: number; category: Category; name: string; brand: string; color: string; size: string; price: string };

let nextKey = 0;
const emptyItem = (category: Category = "tops"): ItemFields => ({ key: nextKey++, category, name: "", brand: "", color: "", size: "", price: "" });

// 入力欄の文字列を、サーバーへ送る形にする。誤りがあれば、その文を返す
function toItem(fields: ItemFields, index: number): NewItemInput | string {
  const name = fields.name.trim();
  if (!name) return `${index + 1} 点目のアイテムの名前を入れる`;
  let price: number | null = null;
  if (fields.price.trim() !== "") {
    price = Number(fields.price);
    if (!Number.isInteger(price) || price < 0 || price > LIMITS.price) return `${index + 1} 点目の価格は 0 以上の整数で入れる`;
  }
  return {
    category: fields.category,
    name,
    brand: fields.brand.trim() || null,
    color: fields.color.trim() || null,
    size: fields.size.trim() || null,
    price,
  };
}

export function DraftForm({
  defaultSeason,
  onSubmit,
  onCancel,
}: {
  defaultSeason: Season;
  onSubmit: (payload: DraftPayload) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [seasons, setSeasons] = useState<Season[]>([defaultSeason]);
  const [account, setAccount] = useState("");
  const [items, setItems] = useState<ItemFields[]>(() => [emptyItem("tops"), emptyItem("pants")]);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  const patchItem = (key: number, patch: Partial<ItemFields>) =>
    setItems((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  const toggleSeason = (season: Season) =>
    setSeasons((list) => (list.includes(season) ? list.filter((s) => s !== season) : [...list, season]));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    if (!title.trim()) return setError("名前を入れる");
    if (seasons.length === 0) return setError("季節を 1 つ以上選ぶ");
    const converted: NewItemInput[] = [];
    for (const [index, fields] of items.entries()) {
      const item = toItem(fields, index);
      if (typeof item === "string") return setError(item);
      converted.push(item);
    }
    setError("");
    setSending(true);
    try {
      // 第1段では、切り抜き範囲は画像全体で固定する
      await onSubmit({ title: title.trim(), seasons, sourceAccount: account.trim().replace(/^@/, "") || null, crop: FULL_RECT, items: converted });
    } catch (e) {
      setError(e instanceof Error ? e.message : "登録案を保存できなかった");
      setSending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <h2>登録案を作る</h2>
      <label className="field">
        <span>名前（必須）</span>
        <input type="text" value={title} maxLength={LIMITS.title} placeholder="例：ニット × グレーデニム" onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="field">
        <span>季節（1 つ以上）</span>
        <div className="checks">
          {SEASONS.map((s) => (
            <label key={s}>
              <input type="checkbox" checked={seasons.includes(s)} onChange={() => toggleSeason(s)} /> {SEASON_LABEL[s]}
            </label>
          ))}
        </div>
      </div>
      <label className="field">
        <span>インスタのアカウント名</span>
        <input type="text" value={account} maxLength={LIMITS.account} autoCapitalize="none" onChange={(e) => setAccount(e.target.value)} />
      </label>

      {items.map((item, index) => (
        <fieldset className="item-fields" key={item.key}>
          <legend>
            アイテム {index + 1}
            {items.length > 1 ? (
              <button type="button" className="link quiet" onClick={() => setItems((list) => list.filter((i) => i.key !== item.key))}>
                外す
              </button>
            ) : null}
          </legend>
          <div className="field-pair">
            <label className="field">
              <span>種類</span>
              <select value={item.category} onChange={(e) => patchItem(item.key, { category: e.target.value as Category })}>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {CATEGORY_LABEL[c]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>ブランド</span>
              <input type="text" value={item.brand} maxLength={LIMITS.brand} onChange={(e) => patchItem(item.key, { brand: e.target.value })} />
            </label>
          </div>
          <label className="field">
            <span>名前（必須）</span>
            <input type="text" value={item.name} maxLength={LIMITS.name} onChange={(e) => patchItem(item.key, { name: e.target.value })} />
          </label>
          <div className="field-trio">
            <label className="field">
              <span>色</span>
              <input type="text" value={item.color} maxLength={LIMITS.color} onChange={(e) => patchItem(item.key, { color: e.target.value })} />
            </label>
            <label className="field">
              <span>サイズ</span>
              <input type="text" value={item.size} maxLength={LIMITS.size} onChange={(e) => patchItem(item.key, { size: e.target.value })} />
            </label>
            <label className="field">
              <span>価格（円）</span>
              <input type="number" inputMode="numeric" min={0} max={LIMITS.price} value={item.price} onChange={(e) => patchItem(item.key, { price: e.target.value })} />
            </label>
          </div>
        </fieldset>
      ))}
      {items.length < LIMITS.itemsPerLook ? (
        <button type="button" className="link" onClick={() => setItems((list) => [...list, emptyItem()])}>
          ＋ アイテムを追加
        </button>
      ) : null}

      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel} disabled={sending}>
          やめる
        </button>
        <button type="submit" className="btn primary" disabled={sending}>
          {sending ? "保存中" : "登録案を保存"}
        </button>
      </div>
    </form>
  );
}
