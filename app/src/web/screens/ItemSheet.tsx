import { useState } from "react";
import { CATEGORY_LABEL, FULL_RECT, type ItemDetail, type LookSummary, type SlotPiece } from "../../shared/domain";
import { CropEditor } from "../components/CropEditor";
import { ItemName, ItemThumb, LookCover, OWN_FLIP_MS, StatusMessage, itemSpec } from "../components/parts";
import { PhotoViewer } from "../components/PhotoViewer";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { notifyDataChanged, showToast, useBusy, useChangePulse, useDataVersion, useLoad } from "../lib/hooks";
import { ItemForm } from "./ItemForm";

function ownedMessage(owned: boolean, cleared: number): string {
  const base = owned ? "所有にした" : "気になるに戻した";
  return cleared > 0 ? `${base}（代用を ${cleared} 件外した）` : base;
}

// コーデの中でこのアイテムが何として入っているか。お手本と代用の両方なら両方を出す
function usedRole(look: LookSummary, itemId: string): string {
  const asModel = look.pieces.some((piece) => piece.item.id === itemId);
  const asSubstitute = look.pieces.some((piece) => piece.substitute?.id === itemId);
  if (asModel && asSubstitute) return "お手本・代用";
  return asSubstitute ? "代用で着る" : "お手本";
}

function ItemDetailBody({ item, onEdit, onCrop, onClose }: { item: ItemDetail; onEdit: () => void; onCrop: () => void; onClose: () => void }) {
  const { busy, error, run } = useBusy();
  const flip = useChangePulse(item.owned, OWN_FLIP_MS);
  const [zoomed, setZoomed] = useState(false);

  const toggleOwned = () =>
    run(async () => {
      const { clearedSubstitutes } = await api.setOwned(item.id, !item.owned);
      notifyDataChanged();
      showToast(ownedMessage(!item.owned, clearedSubstitutes));
    });

  const removeImage = () =>
    run(async () => {
      await api.removeItemImage(item.id);
      notifyDataChanged();
      showToast("写真を外した");
    });

  // お手本として入っている枠のうち、代用のある枠は代用をお手本に繰り上げて残り、代用の無い枠はコーデから外れる
  const isModel = (piece: SlotPiece) => piece.item.id === item.id;
  const removedLooks = item.looks.filter((look) => look.pieces.some((piece) => isModel(piece) && piece.substitute === null));
  const keptLooks = item.looks.filter((look) => look.pieces.some((piece) => isModel(piece) && piece.substitute !== null));
  // 外すと 1 点も残らないコーデがあると、サーバーが名前を出して断る。確認を出さずに送り、その文をそのまま出す
  const leavesEmpty = item.looks.some((look) => look.pieces.length > 0 && look.pieces.every((piece) => isModel(piece) && piece.substitute === null));
  const titles = (looks: LookSummary[]) => looks.map((look) => `「${look.title}」`).join("");

  const remove = () => {
    if (!leavesEmpty) {
      const parts = [
        removedLooks.length > 0 ? `${titles(removedLooks)}からは外れる。` : "",
        keptLooks.length > 0 ? `${titles(keptLooks)}は、代用をお手本にして残す。` : "",
        item.substituteSlotCount > 0 ? `${item.substituteSlotCount} 件の枠で代用に使っている。代用を外す。` : "",
      ].join("");
      if (!window.confirm(`${parts ? `このアイテムを削除する。${parts}` : "このアイテムを削除する。"}元に戻せない。よい？`)) return;
    }
    void run(async () => {
      const { removedFromLooks, promotedSubstitutes } = await api.deleteItem(item.id);
      notifyDataChanged();
      const notes = [
        removedFromLooks > 0 ? `${removedFromLooks} 件のコーデから外した` : "",
        promotedSubstitutes > 0 ? `${promotedSubstitutes} 件は代用をお手本にした` : "",
      ].filter(Boolean);
      showToast(notes.length > 0 ? `アイテムを削除した（${notes.join("、")}）` : "アイテムを削除した");
      onClose();
    });
  };

  return (
    <>
      <div className="sheet-top">
        {item.imageUrl ? (
          <button type="button" className="thumb-zoom" onClick={() => setZoomed(true)} aria-label="写真を大きく見る">
            <ItemThumb item={item} />
          </button>
        ) : (
          <ItemThumb item={item} />
        )}
        <div>
          <div className="item-cat">
            {CATEGORY_LABEL[item.category]}
            {item.subcategory ? `・${item.subcategory}` : ""}
          </div>
          <h3 className="item-name">
            <ItemName item={item} />
          </h3>
          <div className="item-spec">{itemSpec(item)}</div>
          {item.productUrl ? (
            <a className="link" href={item.productUrl} target="_blank" rel="noreferrer noopener">
              商品ページを開く
            </a>
          ) : null}
          <div>
            <button type="button" className={`status ${item.owned ? "own" : ""} ${flip ? "flip" : ""}`} aria-pressed={item.owned} onClick={toggleOwned} disabled={busy}>
              {item.owned ? "所有" : "気になる"}
            </button>
          </div>
        </div>
      </div>
      <div className="section-label">使っているコーデ {item.looks.length}</div>
      {item.looks.length > 0 ? (
        <div className="used">
          {item.looks.map((look) => (
            <a key={look.id} href={`#/look/${encodeURIComponent(look.id)}`} onClick={onClose}>
              <LookCover look={look} />
              <span className="used-title">{look.title}</span>
              <span className="used-role">{usedRole(look, item.id)}</span>
            </a>
          ))}
        </div>
      ) : (
        <p className="lead">まだどのコーデにも入っていない</p>
      )}
      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" className="btn" onClick={onEdit} disabled={busy}>
          直す
        </button>
        {item.imageUrl ? (
          <>
            <button type="button" className="btn" onClick={onCrop} disabled={busy}>
              切り抜く
            </button>
            <button type="button" className="btn" onClick={removeImage} disabled={busy}>
              写真を外す
            </button>
          </>
        ) : null}
        <button type="button" className="btn danger" onClick={remove} disabled={busy}>
          削除
        </button>
      </div>
      {removedLooks.length > 0 ? <p className="field-note">削除すると、代用の無いコーデからは外れる。</p> : null}
      {keptLooks.length > 0 ? <p className="field-note">代用を入れてあるコーデは、削除しても代用をお手本にして残る。</p> : null}
      {zoomed && item.imageUrl ? <PhotoViewer src={item.imageUrl} crop={item.crop} alt={item.name} onClose={() => setZoomed(false)} /> : null}
    </>
  );
}

// アイテムの詳細のシート。商品情報・所有の切り替え・使っているコーデ・編集・削除
export function ItemSheet({ itemId, onClose }: { itemId: string | null; onClose: () => void }) {
  const version = useDataVersion();
  // 詳細・直す・切り抜く のどれを出しているか
  const [view, setView] = useState<"detail" | "edit" | "crop">("detail");
  const loaded = useLoad(() => (itemId ? api.item(itemId) : Promise.resolve(null)), `${itemId ?? ""}:${version}`);
  const close = () => {
    setView("detail");
    onClose();
  };
  const item = loaded.data && loaded.data.id === itemId ? loaded.data : null;
  const back = () => setView("detail");

  return (
    <Sheet open={itemId !== null} onClose={close} label="アイテムの詳細">
      {item ? (
        view === "edit" ? (
          <ItemForm mode={{ kind: "edit", item }} onCancel={back} onDone={back} />
        ) : view === "crop" && item.imageUrl ? (
          <CropEditor
            src={item.imageUrl}
            initial={item.crop ?? FULL_RECT}
            onCancel={back}
            onSave={async (crop) => {
              await api.setItemCrop(item.id, crop);
              notifyDataChanged();
              showToast("切り抜き範囲を保存した");
              back();
            }}
          />
        ) : (
          <ItemDetailBody item={item} onEdit={() => setView("edit")} onCrop={() => setView("crop")} onClose={close} />
        )
      ) : (
        <StatusMessage loading={loaded.loading} error={loaded.error} onRetry={loaded.reload} />
      )}
    </Sheet>
  );
}
