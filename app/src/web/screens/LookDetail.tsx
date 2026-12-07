import { useState } from "react";
import { CATEGORIES, CATEGORY_LABEL, type ItemSummary, LIMITS, type LookDetail as LookDetailData, SEASON_LABEL, type Slot, type WornPhoto } from "../../shared/domain";
import { CropEditor } from "../components/CropEditor";
import { GlassButton } from "../components/liquid-glass/glass-button";
import { ItemName, ItemThumb, LookCover, Meter, OWN_FLIP_MS, StatusMessage, itemPlain, itemSpec } from "../components/parts";
import { Sheet } from "../components/Sheet";
import { api, errorText } from "../lib/api";
import { notifyDataChanged, showToast, today, useBusy, useChangePulse, useDataVersion, useLoad } from "../lib/hooks";
import { resizeImage } from "../lib/resizeImage";
import { ItemForm } from "./ItemForm";
import { ItemSheet } from "./ItemSheet";
import { LookForm } from "./LookForm";

// 「自分で組む」コーデの写真（このコーデが持ち主の写真）の URL の頭
const OWN_PHOTO_PREFIX = "/img/looks/";
// コーデが揃った瞬間の、揃い具合の表示の小さな祝いの長さ（styles.css の .own-line.celebrate と合わせる）
const CELEBRATE_MS = 900;

// notice は、代用を選ぶシートの上に出す知らせ（追加した服を代用にできなかった理由）
// add は「アイテムを足す」のシート（notice は、登録した服を足せなかった理由）、addNew はそこから服を登録する画面
type SheetState =
  | { kind: "none" }
  | { kind: "sub"; slot: Slot; notice?: string }
  | { kind: "addOwned"; slot: Slot }
  | { kind: "add"; notice?: string }
  | { kind: "addNew" }
  | { kind: "edit" }
  | { kind: "crop" };

// 枠 1 つ分の行。所有の切り替え・代用を選ぶシートを開く・代用の解除・コーデから外す。
// 代用があるときは、実際に着る代用のアイテムを主役にし、お手本は小さな注記に下げる。
// 「手持ちのどれか」のときは、お手本の写真を薄く出し、手持ちで合わせることを主に書く
function SlotRow({
  slot,
  busy,
  onToggle,
  onPickSub,
  onClearSub,
  onOpenItem,
  onRemove,
}: {
  slot: Slot;
  busy: boolean;
  onToggle: () => void;
  onPickSub: () => void;
  onClearSub: () => void;
  onOpenItem: (itemId: string) => void;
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
        ) : null}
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
  // お手本そのものと、いま代用にしているアイテムは候補に出さない（選び直すときに同じものを選ばせない）
  const others = (candidates.data?.items ?? []).filter((item) => item.id !== slot.item.id && item.id !== slot.substitute?.id);
  const owned = others.filter((item) => item.owned);
  const wanted = others.filter((item) => !item.owned);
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

// 登録済みのアイテムを、お手本としてコーデに足す。種類ごとに分けて、所有 → 気になるの順に並べる。
// すでにお手本か代用として入っているアイテムは出さない。一覧に無い服は「服を登録して足す」から登録してそのまま足す
function AddItemPicker({
  look,
  notice,
  onDone,
  onAddNew,
  onCancel,
}: {
  look: LookDetailData;
  notice?: string;
  onDone: () => void;
  onAddNew: () => void;
  onCancel: () => void;
}) {
  const version = useDataVersion();
  const candidates = useLoad(() => api.items(), `add:${look.id}:${version}`);
  const { busy, error, run } = useBusy();
  const inLook = new Set(look.slots.flatMap((slot) => [slot.item.id, ...(slot.substitute ? [slot.substitute.id] : [])]));
  const others = (candidates.data?.items ?? []).filter((item) => !inLook.has(item.id));
  const groups = CATEGORIES.map((category) => ({
    category,
    items: others.filter((item) => item.category === category).sort((a, b) => Number(b.owned) - Number(a.owned)),
  })).filter((group) => group.items.length > 0);
  const full = look.slots.length >= LIMITS.itemsPerLook;

  const pick = (item: ItemSummary) =>
    run(async () => {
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
      <h2>アイテムを足す</h2>
      <p className="lead">押した服を、このコーデのお手本として足す。</p>
      {notice ? (
        <p className="error" role="alert">
          {notice}
        </p>
      ) : null}
      {full ? <p className="field-note">アイテムは {LIMITS.itemsPerLook} 点までなので、これ以上は足せない。</p> : null}
      {candidates.data ? (
        groups.length > 0 ? (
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
          <p className="field-note">足せる服がまだ無い。「服を登録して足す」から登録する</p>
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
        <button type="button" className="btn primary" onClick={onAddNew} disabled={busy || full}>
          服を登録して足す
        </button>
      </div>
    </div>
  );
}

// 着た写真。追加（端末の今日の日付を付ける）・表示・削除
function WornPhotos({ lookId, photos }: { lookId: string; photos: WornPhoto[] }) {
  const { busy, error, run } = useBusy();

  const add = (file: File | null) => {
    if (!file) return;
    void run(async () => {
      const image = await resizeImage(file);
      await api.addWorn(lookId, image.blob, today());
      notifyDataChanged();
      showToast("着た写真を追加した");
    }, "写真を追加できなかった");
  };
  const remove = (photo: WornPhoto) => {
    if (!window.confirm("この写真を削除する？元に戻せない。")) return;
    void run(async () => {
      await api.deleteWorn(lookId, photo.id);
      notifyDataChanged();
      showToast("着た写真を削除した");
    });
  };

  return (
    <>
      <div className="section-label">着た写真 {photos.length > 0 ? photos.length : ""}</div>
      {photos.length > 0 ? (
        <div className="worn">
          {photos.map((photo) => (
            <figure key={photo.id}>
              <img src={photo.imageUrl} alt="着た写真" loading="lazy" />
              <figcaption>
                <span>{photo.wornOn ?? "日付なし"}</span>
                <button type="button" className="link quiet" onClick={() => remove(photo)} disabled={busy}>
                  削除
                </button>
              </figcaption>
            </figure>
          ))}
        </div>
      ) : null}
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

function LookBody({ look }: { look: LookDetailData }) {
  const [sheet, setSheet] = useState<SheetState>({ kind: "none" });
  const [itemId, setItemId] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const closeSheet = () => setSheet({ kind: "none" });
  const rest = look.total - look.filled;
  const ownPhoto = look.imageUrl?.startsWith(OWN_PHOTO_PREFIX) ?? false;
  // 揃っていなかったコーデが揃った瞬間だけ祝う（開いたときに揃っているコーデでは動かさない）
  const celebrate = useChangePulse(rest === 0 && look.total > 0, CELEBRATE_MS, (complete) => complete);

  const toggleOwned = (slot: Slot) =>
    run(async () => {
      const { clearedSubstitutes } = await api.setOwned(slot.item.id, !slot.item.owned);
      notifyDataChanged();
      const base = slot.item.owned ? "気になるに戻した" : "所有にした";
      showToast(clearedSubstitutes > 0 ? `${base}（代用を ${clearedSubstitutes} 件外した）` : base);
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
  const remove = () => {
    if (!window.confirm(`「${look.title}」を削除する？アイテムは残る。元に戻せない。`)) return;
    void run(async () => {
      await api.deleteLook(look.id);
      // 先に一覧へ移ってから知らせる（消したコーデを読み込み直さない）
      location.hash = "#/";
      notifyDataChanged();
      showToast("コーデを削除した");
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
            onOpenItem={setItemId}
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
        {sheet.kind === "addNew" ? (
          <ItemForm mode={{ kind: "create" }} quietDone onCancel={() => setSheet({ kind: "add" })} onDone={(id) => addRegistered(id)} />
        ) : null}
        {sheet.kind === "edit" ? <LookForm mode={{ kind: "edit", look }} onCancel={closeSheet} onDone={closeSheet} /> : null}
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

export function LookDetail({ id }: { id: string }) {
  const version = useDataVersion();
  const { data: look, error, loading, reload } = useLoad(() => api.look(id), `${id}:${version}`);

  if (!look || look.id !== id) {
    return (
      <div className="page">
        <a className="link" href="#/">
          ← 一覧へ戻る
        </a>
        <StatusMessage loading={loading} error={error} onRetry={reload} />
      </div>
    );
  }
  return <LookBody key={look.id} look={look} />;
}
