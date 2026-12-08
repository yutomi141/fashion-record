import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isCalendarDate, jstDate } from "../../shared/dates";
import { CATEGORIES, CATEGORY_LABEL, type Category, type ItemSummary, LIMITS, type LookDetail as LookDetailData, type LookWear, SEASON_LABEL, type Slot, type WornPhoto } from "../../shared/domain";
import { CropEditor } from "../components/CropEditor";
import { GlassButton } from "../components/liquid-glass/glass-button";
import { ItemName, ItemThumb, LookCover, Meter, OWN_FLIP_MS, StatusMessage, itemPlain, itemSpec } from "../components/parts";
import { SearchBox } from "../components/SearchBox";
import { Sheet } from "../components/Sheet";
import { api, errorText } from "../lib/api";
import { shortDate, wearText } from "../lib/format";
import { forgetLoaded, notifyDataChanged, peekLoaded, prefetchLoad, showToast, today, useBusy, useChangePulse, useDataVersion, useLoad } from "../lib/hooks";
import { neighborIds, swipeDirection } from "../lib/lookList";
import { deleteWithUndo, isHidden, useHiddenChanges } from "../lib/pendingDelete";
import { logTodayWithUndo } from "../lib/wear";
import { matchItem } from "../lib/itemSearch";
import { resizeImage } from "../lib/resizeImage";
import { currentSeason } from "../lib/season";
import { ItemForm } from "./ItemForm";
import { ItemSheet } from "./ItemSheet";
import { LOOK_ORDER_KEY, lookCacheKey } from "./Home";
import { LookForm } from "./LookForm";

// 「自分で組む」コーデの写真（このコーデが持ち主の写真）の URL の頭
const OWN_PHOTO_PREFIX = "/img/looks/";
// コーデが揃った瞬間の、揃い具合の表示の小さな祝いの長さ（styles.css の .own-line.celebrate と合わせる）
const CELEBRATE_MS = 900;
// 「今日着た」を押したあとの、ボタンの小さな弾みの長さ（styles.css の .wear-btn.logged と合わせる）
const WEAR_POP_MS = 500;

// notice は、代用を選ぶシートの上に出す知らせ（追加した服を代用にできなかった理由）
// add は「アイテムを足す」のシート（notice は、登録した服を足せなかった理由）、addNew はそこから服を登録する画面
type SheetState =
  | { kind: "none" }
  | { kind: "sub"; slot: Slot; notice?: string }
  | { kind: "addOwned"; slot: Slot }
  | { kind: "add"; notice?: string }
  | { kind: "replace"; slot: Slot }
  | { kind: "addNew" }
  | { kind: "edit" }
  | { kind: "compose" }
  | { kind: "wears" }
  | { kind: "crop" };

// 枠 1 つ分の行。所有の切り替え・代用を選ぶシートを開く・代用の解除・お手本の入れ替え・コーデから外す。
// 入れ替えは、代用も手持ちも無い枠にだけ出す（代用のある枠は「選び直す」と並んで行がごちゃつくため）。
// 代用があるときは、実際に着る代用のアイテムを主役にし、お手本は小さな注記に下げる。
// 「手持ちのどれか」のときは、お手本の写真を薄く出し、手持ちで合わせることを主に書く
function SlotRow({
  slot,
  busy,
  onToggle,
  onPickSub,
  onClearSub,
  onUseSuggestion,
  onDismissSuggestion,
  onOpenItem,
  onReplace,
  onRemove,
}: {
  slot: Slot;
  busy: boolean;
  onToggle: () => void;
  onPickSub: () => void;
  onClearSub: () => void;
  onUseSuggestion: () => void;
  onDismissSuggestion: () => void;
  onOpenItem: (itemId: string) => void;
  onReplace: () => void;
  onRemove: () => void;
}) {
  const { item, substitute, anyOwned } = slot;
  const flip = useChangePulse(item.owned, OWN_FLIP_MS);
  const label = CATEGORY_LABEL[item.category];
  const replaced = substitute !== null || anyOwned;
  // 行の主役（写真・名前を押すと開くアイテム）。手持ちのどれかのときは、お手本を開く
  const main = substitute ?? item;

  return (
    <div className="item-row">
      <button type="button" onClick={() => onOpenItem(main.id)} aria-label={`${itemPlain(main)}の詳細`}>
        <ItemThumb item={main} className={anyOwned ? "thumb faded" : "thumb"} />
      </button>
      <button type="button" className="item-info" onClick={() => onOpenItem(main.id)}>
        <div className="item-cat">{label}</div>
        <div className="item-name">{anyOwned ? `手持ちの${label}で合わせる` : <ItemName item={main} />}</div>
        {anyOwned ? null : <div className="item-spec">{itemSpec(main)}</div>}
      </button>
      {substitute ? (
        <span className="status own">代用</span>
      ) : anyOwned ? (
        <span className="status own">手持ち</span>
      ) : item.frame ? (
        // 「枠だけ」は種類の印なので、所有の切り替えは出さない（持っている服は「手持ちで代用する」か「入れ替える」）
        <span className="status">枠だけ</span>
      ) : (
        <button type="button" className={`status ${item.owned ? "own" : ""} ${flip ? "flip" : ""}`} aria-pressed={item.owned} onClick={onToggle} disabled={busy}>
          {item.owned ? "所有" : "気になる"}
        </button>
      )}
      {replaced ? (
        <div className="sub-line">
          <button type="button" className="model-note" onClick={() => onOpenItem(item.id)}>
            お手本：{itemPlain(item)}
          </button>
        </div>
      ) : !item.owned ? (
        <div className="sub-line">
          <button type="button" className="link" onClick={onPickSub} disabled={busy}>
            手持ちで代用する
          </button>
        </div>
      ) : null}
      {/* AI の代用の候補。使うかは本人が決める（代用を決めた・お手本を所有にしたときはサーバーが消す） */}
      {slot.suggestion && !replaced && !item.owned ? (
        <div className="suggest-sub">
          <ItemThumb item={slot.suggestion.item} className="thumb mini" />
          <div className="suggest-sub-text">
            <span>
              代用の候補：<b>{itemPlain(slot.suggestion.item)}</b>
            </span>
            {slot.suggestion.note ? <span className="suggest-sub-note">{slot.suggestion.note}</span> : null}
          </div>
          <div className="suggest-sub-actions">
            <button type="button" className="link" onClick={onUseSuggestion} disabled={busy}>
              使う
            </button>
            <button type="button" className="link quiet" onClick={onDismissSuggestion} disabled={busy}>
              外す
            </button>
          </div>
        </div>
      ) : null}
      {/* 所有の切り替え（右上）から離すため、左寄せの別の行に置く */}
      <div className="slot-remove">
        {replaced ? (
          <>
            <button type="button" className="link quiet" onClick={onPickSub} disabled={busy}>
              選び直す
            </button>
            <button type="button" className="link quiet" onClick={onClearSub} disabled={busy}>
              {substitute ? "代用を外す" : "手持ちを外す"}
            </button>
          </>
        ) : (
          <button type="button" className="link quiet" onClick={onReplace} disabled={busy}>
            入れ替える
          </button>
        )}
        <button type="button" className="link quiet" onClick={onRemove} disabled={busy}>
          コーデから外す
        </button>
      </div>
    </div>
  );
}

// 手持ちで代用する: お手本と同じ種類のアイテムから選ぶ。
// 一番上の「決まった〇〇にしない」は、代用のアイテムを決めずに手持ちのどれかで合わせる（靴のように日によって替えるもの向け）。
// 所有しているアイテムは、そのまま代用にする。
// 「気になる」で登録してある服は候補から外さず、持っていると答えたら所有にしてから代用にする
// （所有だけに絞ると、持っている服を「気になる」のまま登録していたときに、選ぶものが無くて行き止まりになる）
function SubstitutePicker({
  slot,
  notice,
  onDone,
  onAddOwned,
  onCancel,
}: {
  slot: Slot;
  notice?: string;
  onDone: () => void;
  onAddOwned: () => void;
  onCancel: () => void;
}) {
  // 所有を変えたあとに代用で失敗した場合も、候補の所有の表示を新しくする
  const version = useDataVersion();
  const candidates = useLoad(() => api.items({ category: slot.item.category }), `sub:${slot.id}:${version}`);
  const { busy, error, run } = useBusy();
  const [query, setQuery] = useState("");
  // お手本そのものと、いま代用にしているアイテムは候補に出さない（選び直すときに同じものを選ばせない）
  const others = (candidates.data?.items ?? []).filter((item) => item.id !== slot.item.id && item.id !== slot.substitute?.id);
  const found = others.filter((item) => matchItem(item, query));
  const owned = found.filter((item) => item.owned);
  const wanted = found.filter((item) => !item.owned);
  const label = CATEGORY_LABEL[slot.item.category];

  const pickAnyOwned = () =>
    run(async () => {
      try {
        await api.assignAnyOwned(slot.id);
      } finally {
        notifyDataChanged();
      }
      showToast(`手持ちの${label}で合わせることにした`);
      onDone();
    });

  const pick = (item: ItemSummary) =>
    run(async () => {
      try {
        if (!item.owned) await api.setOwned(item.id, true);
        await api.assignSubstitute(slot.id, item.id);
      } finally {
        notifyDataChanged();
      }
      showToast(item.owned ? "代用を登録した" : "所有にして、代用を登録した");
      onDone();
    });

  return (
    <div>
      <h2>手持ちで代用する</h2>
      <p className="lead">お手本：{itemPlain(slot.item)}</p>
      {notice ? (
        <p className="error" role="alert">
          {notice}
        </p>
      ) : null}
      {slot.anyOwned ? null : (
        <button type="button" className="pick any-owned" onClick={pickAnyOwned} disabled={busy}>
          <span className="any-owned-mark" aria-hidden="true">
            手持ち
          </span>
          <span>
            <span className="item-name">決まった{label}にしない</span>
            <span className="item-spec">手持ちのどれかで合わせる。{label}を登録しなくても揃った数に入る</span>
          </span>
        </button>
      )}
      {candidates.data ? (
        <>
          {others.length > 0 ? <SearchBox value={query} onChange={setQuery} label={`${label}を探す`} placeholder="ブランド・名前・色で探す" className="in-sheet" /> : null}
          {others.length > 0 && found.length === 0 ? <p className="field-note">「{query.trim()}」に合う{label}は見つからない</p> : null}
          {owned.map((item) => (
            <button type="button" className="pick" key={item.id} onClick={() => pick(item)} disabled={busy}>
              <ItemThumb item={item} />
              <span>
                <span className="item-name">
                  <ItemName item={item} />
                </span>
                <span className="item-spec">{itemSpec(item)}</span>
              </span>
            </button>
          ))}
          {wanted.length > 0 ? (
            <>
              <div className="section-label">「気になる」で登録してある{label}</div>
              <p className="field-note">持っている服なら「持っている」を押す。所有に変えて、この枠の代用にする。</p>
              {wanted.map((item) => (
                <div className="pick with-action" key={item.id}>
                  <ItemThumb item={item} />
                  <span>
                    <span className="item-name">
                      <ItemName item={item} />
                    </span>
                    <span className="item-spec">{itemSpec(item)}</span>
                  </span>
                  <button type="button" className="link" onClick={() => pick(item)} disabled={busy}>
                    持っている
                  </button>
                </div>
              ))}
            </>
          ) : null}
          {others.length === 0 ? <p className="field-note">登録してある{label}はまだ無い。決まった{label}で合わせるなら「持っている服を追加」から登録する</p> : null}
        </>
      ) : (
        <StatusMessage loading={candidates.loading} error={candidates.error} onRetry={candidates.reload} />
      )}
      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          やめる
        </button>
        <button type="button" className="btn primary" onClick={onAddOwned} disabled={busy}>
          持っている服を追加
        </button>
      </div>
    </div>
  );
}

type Ownership = "owned" | "wanted";
const OWNERSHIPS: readonly Ownership[] = ["owned", "wanted"];
const OWNERSHIP_LABEL: Record<Ownership, string> = { owned: "所有", wanted: "気になる" };

// チェックを入れたものだけに絞る欄。何も入れていなければ絞らない
function CheckFilters<T extends string>({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  selected: ReadonlySet<T>;
  onChange: (next: ReadonlySet<T>) => void;
}) {
  if (options.length < 2) return null;
  const toggle = (value: T) => {
    const next = new Set(selected);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange(next);
  };
  return (
    <fieldset className="check-filters">
      <legend className="visually-hidden">{label}</legend>
      {options.map((option) => (
        <label key={option.value} className="check-chip">
          <input type="checkbox" checked={selected.has(option.value)} onChange={() => toggle(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

// 登録済みのアイテムを、お手本としてコーデに足す。種類ごとに分けて、所有 → 気になるの順に並べる。
// 持っていない服は「枠だけ足す」で、種類だけの「気になる」アイテムを作って足せる（揃った数に入らない）。
// すでにお手本か代用として入っているアイテムは出さない。一覧に無い服は「服を登録して足す」から登録してそのまま足す
function AddItemPicker({
  look,
  replacing,
  notice,
  onDone,
  onAddNew,
  onCancel,
}: {
  look: LookDetailData;
  // 渡すと「入れ替える」画面になる。押した服をこの枠のお手本にする（同じ種類に絞った状態で開く）
  replacing?: Slot;
  notice?: string;
  onDone: () => void;
  onAddNew?: () => void;
  onCancel: () => void;
}) {
  const version = useDataVersion();
  const candidates = useLoad(() => api.items(), `add:${look.id}:${version}`);
  const { busy, error, run } = useBusy();
  const [query, setQuery] = useState("");
  const inLook = new Set(look.slots.flatMap((slot) => [slot.item.id, ...(slot.substitute ? [slot.substitute.id] : [])]));
  // 絞り込み。どちらも何も選んでいなければすべてを出し、選んだものだけに絞る
  const [ownerships, setOwnerships] = useState<ReadonlySet<Ownership>>(() => new Set());
  const [categories, setCategories] = useState<ReadonlySet<Category>>(() => new Set(replacing ? [replacing.item.category] : []));
  const addable = (candidates.data?.items ?? []).filter((item) => !inLook.has(item.id));
  // 足せる服がある種類だけを選べるようにする
  const presentCategories = CATEGORIES.filter((category) => addable.some((item) => item.category === category));
  // 選べない（足せる服が無い）種類のチェックは効かせない（入れ替えで、同じ種類の服が 1 つも無いときに外せなくならないように）
  const activeCategories = new Set(presentCategories.filter((category) => categories.has(category)));
  const others = addable.filter(
    (item) =>
      matchItem(item, query) &&
      (ownerships.size === 0 || ownerships.has(item.owned ? "owned" : "wanted")) &&
      (activeCategories.size === 0 || activeCategories.has(item.category)),
  );
  const groups = CATEGORIES.map((category) => ({
    category,
    items: others.filter((item) => item.category === category).sort((a, b) => Number(b.owned) - Number(a.owned)),
  })).filter((group) => group.items.length > 0);
  const full = !replacing && look.slots.length >= LIMITS.itemsPerLook;
  // 入れ替えると前のお手本も消えるか（「コーデから外す」と同じ。所有しておらず、ほかのコーデで使っていない）
  const previous = replacing ? candidates.data?.items.find((item) => item.id === replacing.item.id) : undefined;
  const deletesPrevious = previous !== undefined && !previous.owned && previous.lookCount <= 1;
  // 枠だけ足す: 種類を選ぶだけで、写真の無い「気になる」アイテムを作って足す（名前は任意。空なら種類の名前）
  const [frameOpen, setFrameOpen] = useState(false);
  const [frameName, setFrameName] = useState("");

  const addFrame = (category: Category) =>
    run(async () => {
      const name = frameName.trim() || CATEGORY_LABEL[category];
      let itemId: string;
      try {
        itemId = (await api.createItem({ category, name, owned: false, frame: true })).id;
      } finally {
        notifyDataChanged();
      }
      try {
        await api.addLookItem(look.id, itemId);
      } catch (e) {
        throw new Error(`「${name}」は気になるとして登録した。コーデには足せなかった（${errorText(e, "通信に失敗した")}）`);
      } finally {
        notifyDataChanged();
      }
      showToast(`「${name}」を枠だけ足した`);
      onDone();
    });

  const pick = (item: ItemSummary) =>
    run(async () => {
      if (replacing) {
        let itemDeleted: boolean;
        try {
          ({ itemDeleted } = await api.replaceSlotItem(replacing.id, item.id));
        } finally {
          notifyDataChanged();
        }
        showToast(`「${itemPlain(item)}」に入れ替えた${itemDeleted ? `（前の「${itemPlain(replacing.item)}」は削除した）` : ""}`);
        onDone();
        return;
      }
      try {
        await api.addLookItem(look.id, item.id);
      } finally {
        notifyDataChanged();
      }
      showToast(`「${itemPlain(item)}」をコーデに足した`);
      onDone();
    });

  return (
    <div>
      <h2>{replacing ? "アイテムを入れ替える" : "アイテムを足す"}</h2>
      <p className="lead">
        {replacing ? `押した服を、「${itemPlain(replacing.item)}」の代わりにこの枠のお手本にする。` : "押した服を、このコーデのお手本として足す。"}
        {deletesPrevious ? "前のアイテムは気になるで、ほかのコーデで使っていないので削除する。" : ""}
      </p>
      {notice ? (
        <p className="error" role="alert">
          {notice}
        </p>
      ) : null}
      {full ? <p className="field-note">アイテムは {LIMITS.itemsPerLook} 点までなので、これ以上は足せない。</p> : null}
      {full || replacing ? null : frameOpen ? (
        <div className="frame-add">
          <div className="section-label">枠だけ足す</div>
          <p className="field-note">持っていない服を、写真なしの「気になる」として足す。種類を押すとすぐ足す。</p>
          <input
            type="text"
            className="frame-name"
            value={frameName}
            onChange={(event) => setFrameName(event.target.value)}
            maxLength={LIMITS.name}
            placeholder="名前（任意）例：黒のワイドパンツ"
            aria-label="枠の名前（任意）"
          />
          <div className="frame-categories">
            {CATEGORIES.map((category) => (
              <button type="button" key={category} className="btn small" onClick={() => addFrame(category)} disabled={busy}>
                {CATEGORY_LABEL[category]}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <button type="button" className="link frame-open" onClick={() => setFrameOpen(true)} disabled={busy}>
          ＋ 枠だけ足す（種類を選ぶだけ）
        </button>
      )}
      {candidates.data && addable.length > 0 ? (
        <>
          <SearchBox value={query} onChange={setQuery} label="足す服を探す" placeholder="ブランド・名前・色で探す" className="in-sheet" />
          <CheckFilters
            label="所有で絞る"
            options={OWNERSHIPS.map((value) => ({ value, label: OWNERSHIP_LABEL[value] }))}
            selected={ownerships}
            onChange={setOwnerships}
          />
          <CheckFilters
            label="種類で絞る"
            options={presentCategories.map((value) => ({ value, label: CATEGORY_LABEL[value] }))}
            selected={categories}
            onChange={setCategories}
          />
        </>
      ) : null}
      {candidates.data ? (
        addable.length > 0 && groups.length === 0 ? (
          <p className="field-note">{query.trim() ? `「${query.trim()}」に合う服は見つからない` : "選んだ条件に合う服は無い"}</p>
        ) : groups.length > 0 ? (
          groups.map((group) => (
            <div key={group.category}>
              <div className="section-label">{CATEGORY_LABEL[group.category]}</div>
              {group.items.map((item) => (
                <button type="button" className="pick" key={item.id} onClick={() => pick(item)} disabled={busy || full}>
                  <ItemThumb item={item} />
                  <span>
                    <span className="item-name">
                      <ItemName item={item} />
                    </span>
                    <span className="item-spec">{[item.owned ? "所有" : "気になる", itemSpec(item)].filter(Boolean).join("・")}</span>
                  </span>
                </button>
              ))}
            </div>
          ))
        ) : (
          <p className="field-note">{replacing ? "入れ替えられる服がまだ無い。" : "足せる服がまだ無い。「服を登録して足す」から登録する"}</p>
        )
      ) : (
        <StatusMessage loading={candidates.loading} error={candidates.error} onRetry={candidates.reload} />
      )}
      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          やめる
        </button>
        {onAddNew ? (
          <button type="button" className="btn primary" onClick={onAddNew} disabled={busy || full}>
            服を登録して足す
          </button>
        ) : null}
      </div>
    </div>
  );
}

// 着た写真の日付の欄。日付の文字の上に透明の日付の入力を重ね、押すと端末の日付の選び方が開く
function WornDateInput({ value, max, disabled, onChange }: { value: string; max: string; disabled: boolean; onChange: (value: string) => void }) {
  return (
    <label className={`worn-date ${disabled ? "disabled" : ""}`}>
      <span>{value ? shortDate(value) : "日付なし"}</span>
      <input
        type="date"
        value={value}
        max={max}
        disabled={disabled}
        aria-label="着た日"
        onChange={(e) => onChange(e.target.value)}
        onClick={(e) => {
          // パソコンのブラウザでは、押しただけでは選ぶ画面が開かないので開く（開けない場合は入力のまま）
          const input = e.currentTarget;
          if (typeof input.showPicker !== "function") return;
          try {
            input.showPicker();
          } catch {
            // 開けなくても、キーボードで入れられる
          }
        }}
      />
    </label>
  );
}

// 着た写真の日付を確かめる。空は「日付を外す」。誤りがあれば、その文を返す
function checkWornDate(value: string, todayJst: string): string | null {
  if (value === "") return null;
  if (!isCalendarDate(value)) return "日付が正しくない";
  if (value > todayJst) return "未来の日付にはできない";
  return null;
}

// 着た写真。追加（端末の今日の日付を付ける）・表示・日付の変更・削除
function WornPhotos({ lookId, photos }: { lookId: string; photos: WornPhoto[] }) {
  const { busy, error, setError, run } = useBusy();
  // 日付を変えかけている写真（写真の ID → 入力中の日付）。「保存」で送る
  const [dateDrafts, setDateDrafts] = useState<Record<string, string>>({});
  const todayJst = jstDate(new Date());

  const dropDraft = (photoId: string) =>
    setDateDrafts((drafts) => {
      const { [photoId]: _dropped, ...rest } = drafts;
      return rest;
    });
  const saveDate = (photo: WornPhoto) => {
    const value = dateDrafts[photo.id];
    if (value === undefined) return;
    const problem = checkWornDate(value, todayJst);
    if (problem) return setError(problem);
    void run(async () => {
      await api.setWornDate(lookId, photo.id, value === "" ? null : value);
      dropDraft(photo.id);
      notifyDataChanged();
      showToast(value === "" ? "写真の日付を外した" : `写真の日付を${shortDate(value)}にした`);
    }, "日付を直せなかった");
  };

  const add = (file: File | null) => {
    if (!file) return;
    void run(async () => {
      const image = await resizeImage(file);
      await api.addWorn(lookId, image.blob, today());
      notifyDataChanged();
      showToast("着た写真を追加した");
    }, "写真を追加できなかった");
  };
  // すぐには消さず、取り消しを待ってから消す（pendingDelete.ts）
  const remove = (photo: WornPhoto) =>
    deleteWithUndo({ ids: [photo.id], commit: () => api.deleteWorn(lookId, photo.id).then(() => undefined), message: "着た写真を削除した", failMessage: "写真を削除できなかった" });
  useHiddenChanges();
  const shownPhotos = photos.filter((photo) => !isHidden(photo.id));

  return (
    <>
      <div className="section-label">着た写真 {shownPhotos.length > 0 ? shownPhotos.length : ""}</div>
      {shownPhotos.length > 0 ? (
        <div className="worn">
          {shownPhotos.map((photo) => {
            const draft = dateDrafts[photo.id];
            const dirty = draft !== undefined && draft !== (photo.wornOn ?? "");
            return (
              <figure key={photo.id}>
                <img src={photo.imageUrl} alt="着た写真" loading="lazy" />
                <figcaption>
                  <WornDateInput
                    value={draft ?? photo.wornOn ?? ""}
                    max={todayJst}
                    disabled={busy}
                    onChange={(value) => {
                      setError("");
                      setDateDrafts((drafts) => ({ ...drafts, [photo.id]: value }));
                    }}
                  />
                  <button type="button" className="link quiet" onClick={() => remove(photo)} disabled={busy}>
                    削除
                  </button>
                </figcaption>
                {dirty ? (
                  <div className="worn-date-actions">
                    <button type="button" className="link" onClick={() => saveDate(photo)} disabled={busy}>
                      保存
                    </button>
                    <button type="button" className="link quiet" onClick={() => dropDraft(photo.id)} disabled={busy}>
                      戻す
                    </button>
                  </div>
                ) : null}
              </figure>
            );
          })}
        </div>
      ) : null}
      {shownPhotos.length > 0 ? <p className="field-note worn-hint">日付を押すと、着た日を直せる。</p> : null}
      <label className={`quiet-box ${busy ? "busy" : ""}`}>
        {busy ? "送信中" : "＋ 着た写真を追加する"}
        <small>任意。お手本と並べて見られる</small>
        <input
          type="file"
          accept="image/*"
          disabled={busy}
          onChange={(e) => {
            add(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
      </label>
      <p className="error" role="alert">
        {error}
      </p>
    </>
  );
}

// 着た日の一覧（新しい日から順）。1 日ずつ「消す」で記録を消せる
function WearList({ lookId, onClose }: { lookId: string; onClose: () => void }) {
  const version = useDataVersion();
  const wears = useLoad(() => api.lookWears(lookId), `wears:${lookId}:${version}`);
  useHiddenChanges();
  const list = (wears.data?.wears ?? []).filter((wear) => !isHidden(wear.id));

  // すぐには消さず、取り消しを待ってから消す（pendingDelete.ts）
  const remove = (wear: LookWear) =>
    deleteWithUndo({ ids: [wear.id], commit: () => api.deleteWear(wear.id).then(() => undefined), message: `${shortDate(wear.wornOn)}の記録を消した` });

  return (
    <div>
      <h2>着た日</h2>
      {wears.data ? (
        list.length > 0 ? (
          <ul className="wear-list">
            {list.map((wear) => (
              <li key={wear.id}>
                <span className="wear-date">{shortDate(wear.wornOn)}</span>
                <span className="wear-meta">{[wear.actor === "agent" ? "AI が記録" : null, wear.note].filter(Boolean).join("・")}</span>
                <button type="button" className="link quiet" onClick={() => remove(wear)}>
                  消す
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-note">着た記録は無い</p>
        )
      ) : (
        <StatusMessage loading={wears.loading} error={wears.error} onRetry={wears.reload} />
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          閉じる
        </button>
      </div>
    </div>
  );
}

function LookBody({ look }: { look: LookDetailData }) {
  const [sheet, setSheet] = useState<SheetState>({ kind: "none" });
  const [itemId, setItemId] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const closeSheet = () => setSheet({ kind: "none" });
  const rest = look.total - look.filled;
  const ownPhoto = look.imageUrl?.startsWith(OWN_PHOTO_PREFIX) ?? false;
  // 揃っていなかったコーデが揃った瞬間だけ祝う（開いたときに揃っているコーデでは動かさない）
  const celebrate = useChangePulse(rest === 0 && look.total > 0, CELEBRATE_MS, (complete) => complete);
  // 「今日着た」を押した回数（ボタンを弾ませる切っ掛け）
  const [wearTick, setWearTick] = useState(0);
  const wearPop = useChangePulse(wearTick, WEAR_POP_MS);

  // 記録の取り消しは、「着た n 回」から開く着た日の一覧で行う（消す道を 1 つにする）
  const logToday = () =>
    run(async () => {
      await logTodayWithUndo(look.id);
      setWearTick((n) => n + 1);
    }, "記録できなかった");
  // 「これを元に組む」で選んでおくアイテム。枠ごとに、代用があれば代用、無ければお手本
  const baseItemIds = [...new Set(look.slots.map((slot) => slot.substitute?.id ?? slot.item.id))];

  const toggleOwned = (slot: Slot) =>
    run(async () => {
      const { clearedSubstitutes } = await api.setOwned(slot.item.id, !slot.item.owned);
      notifyDataChanged();
      const base = slot.item.owned ? "気になるに戻した" : "所有にした";
      showToast(clearedSubstitutes > 0 ? `${base}（代用を ${clearedSubstitutes} 件外した）` : base);
    });
  // AI の代用の候補を、そのまま代用にする（代用の割り当てと同じ API。割り当てると候補は消える）
  const useSuggestion = (slot: Slot) =>
    run(async () => {
      if (!slot.suggestion) return;
      await api.assignSubstitute(slot.id, slot.suggestion.item.id);
      notifyDataChanged();
      showToast("候補を代用にした");
    });
  const dismissSuggestion = (slot: Slot) =>
    run(async () => {
      await api.dismissSubstituteSuggestion(slot.id);
      notifyDataChanged();
      showToast("代用の候補を外した");
    });
  const clearSub = (slot: Slot) =>
    run(async () => {
      await api.clearSubstitute(slot.id);
      notifyDataChanged();
      showToast(slot.anyOwned ? "手持ちを外した" : "代用を外した");
    });
  // 「持っている服を追加」で登録した服を、そのままこの枠の代用にする（もう一度選ばせない）。
  // 種類を変えた・「持っている」を外したなどで代用にできないときは、理由を付けて候補の一覧へ戻す
  const assignAdded = async (slot: Slot, itemId: string) => {
    try {
      await api.assignSubstitute(slot.id, itemId);
      notifyDataChanged();
      showToast("追加した服を代用にした");
      closeSheet();
    } catch (e) {
      setSheet({ kind: "sub", slot, notice: `服は登録した。代用にはできなかった（${errorText(e, "通信に失敗した")}）` });
    }
  };
  // 「服を登録して足す」で登録した服を、そのままこのコーデに足す。足せなければ、理由を付けて選ぶシートへ戻す
  const addRegistered = async (itemId: string) => {
    try {
      await api.addLookItem(look.id, itemId);
      notifyDataChanged();
      showToast("服を登録して、コーデに足した");
      closeSheet();
    } catch (e) {
      notifyDataChanged();
      setSheet({ kind: "add", notice: `服は登録した。コーデには足せなかった（${errorText(e, "通信に失敗した")}）` });
    }
  };
  // コーデから外す。外すとアイテムも消えるかはサーバーに聞き、確認の文に出す。
  // 最後の 1 点はサーバーが理由つきで断るので、確認を出さずに送り、その文をそのまま出す
  const removeSlot = (slot: Slot) =>
    run(async () => {
      const preview = look.slots.length > 1 ? await api.slotRemoval(slot.id) : null;
      if (preview && !preview.lastSlot) {
        const item = preview.deletesItem ? "ほかで使っていないので、アイテムも削除する。元に戻せない。" : "アイテムは一覧に残る。";
        const sub = slot.substitute ? "代用の割り当ても外れる（代用にしていたアイテムは残る）。" : "";
        if (!window.confirm(`「${itemPlain(slot.item)}」をこのコーデから外す？${item}${sub}`)) return;
      }
      const { itemDeleted } = await api.removeSlot(slot.id);
      notifyDataChanged();
      showToast(itemDeleted ? "コーデから外した（アイテムも削除した）" : "コーデから外した");
    });
  const setPhoto = (file: File | null) => {
    if (!file) return;
    void run(async () => {
      const image = await resizeImage(file);
      await api.setLookImage(look.id, image.blob);
      notifyDataChanged();
      showToast("写真を登録した");
    }, "写真を登録できなかった");
  };
  const removePhoto = () => {
    if (!window.confirm("写真を外す？表紙はアイテムを並べた絵になる。")) return;
    void run(async () => {
      await api.removeLookImage(look.id);
      notifyDataChanged();
      showToast("写真を外した");
    });
  };
  // 一覧へ戻り、一覧から隠して取り消しを待つ。待ち終えたら消す（pendingDelete.ts）
  const remove = () => {
    location.hash = "#/";
    deleteWithUndo({
      ids: [look.id],
      commit: async () => {
        await api.deleteLook(look.id);
        forgetLoaded(lookCacheKey(look.id));
      },
      message: `「${look.title}」を削除した`,
      failMessage: "コーデを削除できなかった",
    });
  };

  return (
    <>
      <div className="detail-photo">
        <LookCover look={look} />
        {/* 写真の上に重なる戻るボタンはガラスにする（写真が透けて見える） */}
        <GlassButton asChild>
          <a className="back" href="#/" aria-label="一覧へ戻る">
            ←
          </a>
        </GlassButton>
      </div>
      <div className="detail-body">
        <div className="tool-links">
          {look.imageUrl ? (
            <button type="button" className="link" onClick={() => setSheet({ kind: "crop" })} disabled={busy}>
              切り抜きを直す
            </button>
          ) : null}
          <label className={`link ${busy ? "disabled" : ""}`}>
            {look.imageUrl ? "写真を変える" : "写真を付ける"}
            <input
              type="file"
              accept="image/*"
              className="visually-hidden"
              disabled={busy}
              onChange={(e) => {
                setPhoto(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
          </label>
          {ownPhoto ? (
            <button type="button" className="link quiet" onClick={removePhoto} disabled={busy}>
              写真を外す
            </button>
          ) : null}
        </div>
        <h1 className="detail-title">{look.title}</h1>
        <div className="detail-src">
          {look.sourceUrl ? (
            <a href={look.sourceUrl} target="_blank" rel="noreferrer noopener" className="link">
              {look.sourceAccount ? `@${look.sourceAccount}` : "元の投稿"} を開く
            </a>
          ) : (
            <span>{look.sourceAccount ? `@${look.sourceAccount}` : "自分で組んだコーデ"}</span>
          )}
          <span className="season-on">{look.seasons.map((s) => SEASON_LABEL[s]).join("・")}</span>
        </div>
        {look.tags.length > 0 ? (
          <ul className="tag-line" aria-label="タグ">
            {look.tags.map((tag) => (
              <li key={tag}>{tag}</li>
            ))}
          </ul>
        ) : null}
        <div className="wear-line">
          <div className="wear-stat">
            {look.wearCount > 0 ? (
              <button type="button" className="wear-count" onClick={() => setSheet({ kind: "wears" })} aria-label={`${wearText(look)}。着た日の一覧を開く`}>
                {wearText(look)}
              </button>
            ) : (
              <span>{wearText(look)}</span>
            )}
          </div>
          <button type="button" className={`wear-btn ${wearPop ? "logged" : ""}`} onClick={() => void logToday()} disabled={busy}>
            今日着た
          </button>
        </div>
        {look.note ? (
          <div className="note-box">
            <span>着方メモ</span>
            <p>{look.note}</p>
          </div>
        ) : null}
        <div className={`own-line ${celebrate ? "celebrate" : ""}`}>
          <div className="own-num">
            {look.filled}
            <span>/{look.total}</span>
          </div>
          <div className="own-text">
            {rest === 0 ? (
              <b>全部揃っている</b>
            ) : (
              <>
                あと<b>{rest}点</b>で揃う
              </>
            )}
          </div>
          <Meter total={look.total} filled={look.filled} />
        </div>
        {look.slots.map((slot) => (
          <SlotRow
            key={slot.id}
            slot={slot}
            busy={busy}
            onToggle={() => void toggleOwned(slot)}
            onPickSub={() => setSheet({ kind: "sub", slot })}
            onClearSub={() => void clearSub(slot)}
            onUseSuggestion={() => void useSuggestion(slot)}
            onDismissSuggestion={() => void dismissSuggestion(slot)}
            onOpenItem={setItemId}
            onReplace={() => setSheet({ kind: "replace", slot })}
            onRemove={() => void removeSlot(slot)}
          />
        ))}
        <button type="button" className="link add-slot" onClick={() => setSheet({ kind: "add" })} disabled={busy}>
          ＋ アイテムを足す
        </button>
        <p className="error" role="alert">
          {error}
        </p>

        <WornPhotos lookId={look.id} photos={look.wornPhotos} />

        <div className="actions detail-actions">
          <button type="button" className="btn" onClick={() => setSheet({ kind: "edit" })} disabled={busy}>
            コーデを直す
          </button>
          <button type="button" className="btn" onClick={() => setSheet({ kind: "compose" })} disabled={busy}>
            これを元に組む
          </button>
          <button type="button" className="btn danger" onClick={remove} disabled={busy}>
            削除
          </button>
        </div>
      </div>

      <Sheet open={sheet.kind !== "none"} onClose={closeSheet} label="コーデの操作">
        {sheet.kind === "sub" ? (
          <SubstitutePicker
            slot={sheet.slot}
            notice={sheet.notice}
            onDone={closeSheet}
            onCancel={closeSheet}
            onAddOwned={() => setSheet({ kind: "addOwned", slot: sheet.slot })}
          />
        ) : null}
        {sheet.kind === "addOwned" ? (
          <ItemForm
            mode={{ kind: "create", category: sheet.slot.item.category, owned: true }}
            quietDone
            onCancel={() => setSheet({ kind: "sub", slot: sheet.slot })}
            onDone={(id) => assignAdded(sheet.slot, id)}
          />
        ) : null}
        {sheet.kind === "add" ? (
          <AddItemPicker look={look} notice={sheet.notice} onDone={closeSheet} onCancel={closeSheet} onAddNew={() => setSheet({ kind: "addNew" })} />
        ) : null}
        {sheet.kind === "replace" ? <AddItemPicker look={look} replacing={sheet.slot} onDone={closeSheet} onCancel={closeSheet} /> : null}
        {sheet.kind === "addNew" ? (
          <ItemForm mode={{ kind: "create" }} quietDone onCancel={() => setSheet({ kind: "add" })} onDone={(id) => addRegistered(id)} />
        ) : null}
        {sheet.kind === "edit" ? <LookForm mode={{ kind: "edit", look }} onCancel={closeSheet} onDone={closeSheet} /> : null}
        {sheet.kind === "wears" ? <WearList lookId={look.id} onClose={closeSheet} /> : null}
        {sheet.kind === "compose" ? (
          <LookForm
            mode={{
              kind: "create",
              season: look.seasons[0] ?? currentSeason(),
              base: { lookId: look.id, title: look.title, itemIds: baseItemIds, seasons: look.seasons },
            }}
            onCancel={closeSheet}
            onDone={(id) => {
              closeSheet();
              location.hash = `#/look/${encodeURIComponent(id)}`;
            }}
          />
        ) : null}
        {sheet.kind === "crop" && look.imageUrl ? (
          <CropEditor
            src={look.imageUrl}
            initial={look.crop}
            onCancel={closeSheet}
            onSave={async (crop) => {
              await api.setLookCrop(look.id, crop);
              notifyDataChanged();
              showToast("切り抜き範囲を保存した");
              closeSheet();
            }}
          />
        ) : null}
      </Sheet>
      <ItemSheet itemId={itemId} onClose={() => setItemId(null)} />
    </>
  );
}

// 一覧に出していたコーデの並び（Home.tsx が残す）
function readLookOrder(): string[] {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(LOOK_ORDER_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

// 払ったときに指に付いてくる量（動いた距離に掛ける）と、払い始めとみなす横の動き
const SWIPE_FOLLOW = 0.35;
const SWIPE_START_PX = 12;
// 画面の端から始めた払いは、端末の「戻る」の操作に任せる
const SWIPE_EDGE_PX = 24;
// 払っても移らない場所（入力・シート・写真の拡大など）
const SWIPE_IGNORE = 'input, textarea, select, [role="dialog"], .no-swipe';
// 払って移ったときの、新しいコーデが入ってくる向き。移った先の詳細が 1 回だけ読む
let arrivedFrom: "prev" | "next" | null = null;

// 詳細を左右に払って、一覧の並びの前後のコーデへ移る。前後のコーデは先に読んでおく
function useSwipeBetweenLooks(id: string, page: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const { prev, next } = neighborIds(readLookOrder(), id);
    for (const neighbor of [prev, next]) {
      if (neighbor) prefetchLoad(lookCacheKey(neighbor), () => api.look(neighbor));
    }
    let start: { x: number; y: number } | null = null;
    let dragging = false;
    const setShift = (px: number) => {
      const element = page.current;
      if (!element) return;
      element.style.transform = px === 0 ? "" : `translateX(${px}px)`;
    };
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start = null;
      dragging = false;
      if (!touch || event.touches.length > 1) return;
      if (touch.clientX < SWIPE_EDGE_PX || touch.clientX > window.innerWidth - SWIPE_EDGE_PX) return;
      if (event.target instanceof Element && event.target.closest(SWIPE_IGNORE)) return;
      if (document.querySelector(".sheet.open")) return;
      start = { x: touch.clientX, y: touch.clientY };
    };
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!dragging) {
        // 縦に流しているときは付いていかない
        if (Math.abs(dy) > Math.abs(dx)) {
          start = null;
          return;
        }
        if (Math.abs(dx) < SWIPE_START_PX) return;
        dragging = true;
      }
      // 端のコーデでは、少しだけ動かして先が無いことを伝える
      const { prev: before, next: after } = neighborIds(readLookOrder(), id);
      const blocked = (dx > 0 && !before) || (dx < 0 && !after);
      setShift(dx * SWIPE_FOLLOW * (blocked ? 0.3 : 1));
    };
    const onEnd = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      const from = start;
      start = null;
      const element = page.current;
      if (element) {
        element.style.transition = "transform 0.2s var(--ease-out)";
        setShift(0);
        window.setTimeout(() => {
          if (element) element.style.transition = "";
        }, 220);
      }
      if (!from || !touch || !dragging) return;
      const direction = swipeDirection(touch.clientX - from.x, touch.clientY - from.y);
      if (!direction) return;
      const target = neighborIds(readLookOrder(), id)[direction];
      if (!target) return;
      arrivedFrom = direction;
      // 履歴を積まない（戻るで一覧へ戻れるように）
      location.replace(`#/look/${encodeURIComponent(target)}`);
    };
    // PC では ← → キーで移る（入力中・シートを開いているとき・修飾キー付きは除く）
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest(SWIPE_IGNORE)) return;
      if (document.querySelector(".sheet.open")) return;
      const direction = event.key === "ArrowRight" ? "next" : "prev";
      const target = neighborIds(readLookOrder(), id)[direction];
      if (!target) return;
      event.preventDefault();
      arrivedFrom = direction;
      location.replace(`#/look/${encodeURIComponent(target)}`);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd, { passive: true });
    window.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
    };
  }, [id, page]);
}

export function LookDetail({ id }: { id: string }) {
  const version = useDataVersion();
  const loaded = useLoad(() => api.look(id), `${id}:${version}`, lookCacheKey(id));
  const { error, loading, reload } = loaded;
  // 払って移った直後は、前のコーデの内容が残っているので、覚えている内容を先に出す
  const look = loaded.data?.id === id ? loaded.data : (peekLoaded<LookDetailData>(lookCacheKey(id)) ?? null);
  const page = useRef<HTMLDivElement | null>(null);
  useSwipeBetweenLooks(id, page);
  // 払って移ってきたときは、その向きから入ってくる
  const [arrival] = useState(() => {
    const from = arrivedFrom;
    arrivedFrom = null;
    return from;
  });
  const [entered, setEntered] = useState<{ id: string; from: "prev" | "next" } | null>(arrival ? { id, from: arrival } : null);
  // 描く前に向きを決める（入ってくる前の位置で一瞬見えないように）
  useLayoutEffect(() => {
    if (arrivedFrom === null) return;
    setEntered({ id, from: arrivedFrom });
    arrivedFrom = null;
  }, [id]);

  if (!look) {
    return (
      <div className="page">
        <a className="link" href="#/">
          ← 一覧へ戻る
        </a>
        <StatusMessage loading={loading} error={error} onRetry={reload} />
      </div>
    );
  }
  const enterClass = entered?.id === id ? `enter-${entered.from}` : "";
  const neighbors = neighborIds(readLookOrder(), id);
  const go = (direction: "prev" | "next") => {
    const target = neighbors[direction];
    if (!target) return;
    arrivedFrom = direction;
    location.replace(`#/look/${encodeURIComponent(target)}`);
  };
  return (
    <div ref={page} className={`detail-page ${enterClass}`} key={look.id}>
      {/* 広い画面だけに出す上の並び。一覧へ戻る・前後のコーデ（← → キーでも移れる） */}
      <nav className="detail-nav" aria-label="コーデの移動">
        <a className="link" href="#/">
          ← 一覧へ戻る
        </a>
        <span className="detail-nav-pair">
          <button type="button" className="link" onClick={() => go("prev")} disabled={!neighbors.prev} title="前のコーデ（←）">
            ‹ 前
          </button>
          <button type="button" className="link" onClick={() => go("next")} disabled={!neighbors.next} title="次のコーデ（→）">
            次 ›
          </button>
        </span>
      </nav>
      <LookBody key={look.id} look={look} />
    </div>
  );
}
