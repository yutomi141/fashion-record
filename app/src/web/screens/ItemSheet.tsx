import { useState } from "react";
import { CATEGORY_LABEL, type ItemDetail } from "../../shared/domain";
import { ItemName, ItemThumb, LookCover, StatusMessage, itemSpec } from "../components/parts";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { notifyDataChanged, showToast, useBusy, useDataVersion, useLoad } from "../lib/hooks";
import { ItemForm } from "./ItemForm";

function ownedMessage(owned: boolean, cleared: number): string {
  const base = owned ? "所有にした" : "気になるに戻した";
  return cleared > 0 ? `${base}（代用を ${cleared} 件外した）` : base;
}

function ItemDetailBody({ item, onEdit, onClose }: { item: ItemDetail; onEdit: () => void; onClose: () => void }) {
  const { busy, error, run } = useBusy();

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

  const remove = () => {
    const question =
      item.substituteSlotCount > 0
        ? `このアイテムは ${item.substituteSlotCount} 件の枠で代用に使われている。代用を外して削除する？`
        : "このアイテムを削除する？元に戻せない。";
    if (!window.confirm(question)) return;
    void run(async () => {
      await api.deleteItem(item.id);
      notifyDataChanged();
      showToast("アイテムを削除した");
      onClose();
    });
  };

  return (
    <>
      <div className="sheet-top">
        <ItemThumb item={item} />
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
            <button type="button" className={`status ${item.owned ? "own" : ""}`} aria-pressed={item.owned} onClick={toggleOwned} disabled={busy}>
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
              {look.title}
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
          <button type="button" className="btn" onClick={removeImage} disabled={busy}>
            写真を外す
          </button>
        ) : null}
        {item.modelSlotCount === 0 ? (
          <button type="button" className="btn danger" onClick={remove} disabled={busy}>
            削除
          </button>
        ) : null}
      </div>
      {item.modelSlotCount > 0 ? <p className="field-note">コーデのお手本に入っているため削除できない。先にコーデから外す。</p> : null}
    </>
  );
}

// アイテムの詳細のシート。商品情報・所有の切り替え・使っているコーデ・編集・削除
export function ItemSheet({ itemId, onClose }: { itemId: string | null; onClose: () => void }) {
  const version = useDataVersion();
  const [editing, setEditing] = useState(false);
  const loaded = useLoad(() => (itemId ? api.item(itemId) : Promise.resolve(null)), `${itemId ?? ""}:${version}`);
  const close = () => {
    setEditing(false);
    onClose();
  };
  const item = loaded.data && loaded.data.id === itemId ? loaded.data : null;

  return (
    <Sheet open={itemId !== null} onClose={close} label="アイテムの詳細">
      {item ? (
        editing ? (
          <ItemForm mode={{ kind: "edit", item }} onCancel={() => setEditing(false)} onDone={() => setEditing(false)} />
        ) : (
          <ItemDetailBody item={item} onEdit={() => setEditing(true)} onClose={close} />
        )
      ) : (
        <StatusMessage loading={loaded.loading} error={loaded.error} onRetry={loaded.reload} />
      )}
    </Sheet>
  );
}
