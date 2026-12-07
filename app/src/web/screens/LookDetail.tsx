import { useState } from "react";
import { CATEGORY_LABEL, type LookDetail as LookDetailData, SEASON_LABEL, type Slot, type WornPhoto } from "../../shared/domain";
import { CropEditor } from "../components/CropEditor";
import { GlassButton } from "../components/liquid-glass/glass-button";
import { ItemName, ItemThumb, LookCover, Meter, OWN_FLIP_MS, StatusMessage, itemPlain, itemSpec } from "../components/parts";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { notifyDataChanged, showToast, today, useBusy, useChangePulse, useDataVersion, useLoad } from "../lib/hooks";
import { resizeImage } from "../lib/resizeImage";
import { ItemForm } from "./ItemForm";
import { ItemSheet } from "./ItemSheet";
import { LookForm } from "./LookForm";

// 「自分で組む」コーデの写真（このコーデが持ち主の写真）の URL の頭
const OWN_PHOTO_PREFIX = "/img/looks/";
// コーデが揃った瞬間の、揃い具合の表示の小さな祝いの長さ（styles.css の .own-line.celebrate と合わせる）
const CELEBRATE_MS = 900;

type SheetState = { kind: "none" } | { kind: "sub"; slot: Slot } | { kind: "addOwned"; slot: Slot } | { kind: "edit" } | { kind: "crop" };

// 枠 1 つ分の行。所有の切り替え・代用の解除・代用を選ぶシートを開く・コーデから外す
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
  onOpenItem: () => void;
  onRemove: () => void;
}) {
  const { item, substitute } = slot;
  const flip = useChangePulse(item.owned, OWN_FLIP_MS);
  return (
    <div className="item-row">
      <button type="button" onClick={onOpenItem} aria-label={`${itemPlain(item)}の詳細`}>
        <ItemThumb item={item} />
      </button>
      <button type="button" className="item-info" onClick={onOpenItem}>
        <div className="item-cat">{CATEGORY_LABEL[item.category]}</div>
        <div className="item-name">
          <ItemName item={item} />
        </div>
        <div className="item-spec">{itemSpec(item)}</div>
      </button>
      {substitute ? (
        <span className="status own">代用</span>
      ) : (
        <button type="button" className={`status ${item.owned ? "own" : ""} ${flip ? "flip" : ""}`} aria-pressed={item.owned} onClick={onToggle} disabled={busy}>
          {item.owned ? "所有" : "気になる"}
        </button>
      )}
      {substitute ? (
        <div className="sub-line">
          <span>
            代用：<b>{itemPlain(substitute)}</b>
          </span>
          <button type="button" className="link quiet" onClick={onClearSub} disabled={busy}>
            外す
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
        <button type="button" className="link quiet" onClick={onRemove} disabled={busy}>
          コーデから外す
        </button>
      </div>
    </div>
  );
}

// 手持ちで代用する: お手本と同じ種類の、所有しているアイテムから選ぶ
function SubstitutePicker({ slot, onDone, onAddOwned, onCancel }: { slot: Slot; onDone: () => void; onAddOwned: () => void; onCancel: () => void }) {
  const candidates = useLoad(() => api.items({ category: slot.item.category, ownership: "owned" }), `sub:${slot.id}`);
  const { busy, error, run } = useBusy();
  const list = (candidates.data?.items ?? []).filter((item) => item.id !== slot.item.id);
  const label = CATEGORY_LABEL[slot.item.category];

  const pick = (itemId: string) =>
    run(async () => {
      await api.assignSubstitute(slot.id, itemId);
      notifyDataChanged();
      showToast("代用を登録した");
      onDone();
    });

  return (
    <div>
      <h2>手持ちで代用する</h2>
      <p className="lead">お手本：{itemPlain(slot.item)}</p>
      {candidates.data ? (
        list.length > 0 ? (
          list.map((item) => (
            <button type="button" className="pick" key={item.id} onClick={() => pick(item.id)} disabled={busy}>
              <ItemThumb item={item} />
              <span>
                <span className="item-name">
                  <ItemName item={item} />
                </span>
                <span className="item-spec">{itemSpec(item)}</span>
              </span>
            </button>
          ))
        ) : (
          <p className="empty compact">所有している{label}がまだ無い</p>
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
        <button type="button" className="btn primary" onClick={onAddOwned} disabled={busy}>
          持っている服を追加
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
      showToast("代用を外した");
    });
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
            onOpenItem={() => setItemId(slot.item.id)}
            onRemove={() => void removeSlot(slot)}
          />
        ))}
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
          <SubstitutePicker slot={sheet.slot} onDone={closeSheet} onCancel={closeSheet} onAddOwned={() => setSheet({ kind: "addOwned", slot: sheet.slot })} />
        ) : null}
        {sheet.kind === "addOwned" ? (
          <ItemForm
            mode={{ kind: "create", category: sheet.slot.item.category, owned: true }}
            onCancel={() => setSheet({ kind: "sub", slot: sheet.slot })}
            onDone={() => setSheet({ kind: "sub", slot: sheet.slot })}
          />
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
