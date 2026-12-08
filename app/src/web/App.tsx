import { useEffect, useState } from "react";
import { GlassButton } from "./components/liquid-glass/glass-button";
import { GlassCard } from "./components/liquid-glass/glass-card";
import { GlassToaster, toast as glassToast } from "./components/liquid-glass/glass-toast";
import { PhotoToInbox } from "./components/PhotoToInbox";
import { Sheet } from "./components/Sheet";
import { api } from "./lib/api";
import { useGlobalImageDrop } from "./lib/dropFiles";
import { TOAST_MS, useDataVersion, useLoad, useRoute, useToastListener } from "./lib/hooks";
import { WIDE_QUERY, useMediaQuery } from "./lib/media";
import { currentSeason } from "./lib/season";
import { Home } from "./screens/Home";
import { Inbox } from "./screens/Inbox";
import { ItemForm } from "./screens/ItemForm";
import { Items } from "./screens/Items";
import { LookDetail } from "./screens/LookDetail";
import { LookForm } from "./screens/LookForm";
import { Settings } from "./screens/Settings";

type AddSheet = "none" | "menu" | "look" | "item" | "photo";

// 下のタブのガラス。写真の色が透けて見えるよう白は薄めにし、後ろの文字がタブの名前と重ならない程度にぼかす
const TAB_GLASS_TINT = 0.7;
const TAB_GLASS_BLUR = 6;
// 知らせ（トースト）の置き場所: 浮いた下のタブ（高さ 58px・下から最大 12px）の少し上。端末のホームバーの分は部品が足す
const TOAST_OFFSET_PX = 82;
// 広い画面（PC）では下のタブが左のサイドバーになるので、知らせは画面の下の端近くに出す
const TOAST_OFFSET_WIDE_PX = 24;
// 下のタブのガラスは、後ろの画面の写しを持っていて、流したとき（scroll）にしか撮り直さない。
// 画面を移ったときや読み込みが終わったときに古い写しが残らないよう、移ってからこの時刻（ms）に撮り直させる
const TAB_GLASS_REFRESH_MS = [0, 400, 1200];

// 下のタブの「＋」から開く追加のシート
function AddMenu({ onPick }: { onPick: (next: AddSheet | "shot") => void }) {
  return (
    <>
      <h2>追加</h2>
      <div className="menu">
        <button type="button" onClick={() => onPick("shot")}>
          スクショから（未整理へ）
          <small>インスタなどのお手本。未整理に入れて、登録案を作る</small>
        </button>
        <button type="button" onClick={() => onPick("look")}>
          自分で組む
          <small>登録済みのアイテムを選んでコーデにする</small>
        </button>
        <button type="button" onClick={() => onPick("photo")}>
          写真からアイテム
          <small>服や商品ページの写真を入れて、AI に読み取らせる</small>
        </button>
        <button type="button" onClick={() => onPick("item")}>
          アイテムを1点
          <small>コーデと関係なく、服や小物を手で登録する</small>
        </button>
      </div>
    </>
  );
}

export function App() {
  const route = useRoute();
  const version = useDataVersion();
  // 知らせはガラスのトーストで出す（showToast の呼び出し側はそのまま）
  useToastListener((message, options) =>
    glassToast(message, {
      duration: options.durationMs ?? TOAST_MS,
      action: options.action ? { label: options.action.label, onAction: () => options.action?.onAction() } : undefined,
    }),
  );
  const [add, setAdd] = useState<AddSheet>("none");
  // 下のタブに出す、未整理の残りの枚数
  const inbox = useLoad(() => api.inbox(), `tabs:${version}`);
  const pending = inbox.data?.inbox.filter((entry) => entry.status !== "registered").length ?? 0;
  const onHome = route.page === "home" || route.page === "look";
  const wide = useMediaQuery(WIDE_QUERY);
  // 画像を画面に落とすと、未整理へ移って入れる（PC 向け）
  const dragging = useGlobalImageDrop();

  // 画面を移ったら、開いていた追加のシートを閉じる
  useEffect(() => setAdd("none"), [route]);

  // 画面を移ったら・データが変わったら、下のタブのガラスに後ろを撮り直させる（ガラスの部品は scroll を合図に撮り直す）
  useEffect(() => {
    const timers = TAB_GLASS_REFRESH_MS.map((ms) => setTimeout(() => window.dispatchEvent(new Event("scroll")), ms));
    return () => timers.forEach(clearTimeout);
  }, [route, version]);

  const closeAdd = () => setAdd("none");

  return (
    <>
      <main>
        {route.page === "home" ? <Home /> : null}
        {route.page === "look" ? <LookDetail id={route.id} /> : null}
        {route.page === "items" ? <Items /> : null}
        {route.page === "inbox" ? <Inbox onChanged={inbox.reload} /> : null}
        {route.page === "settings" ? <Settings /> : null}
      </main>
      {/* 設定はめったに開かないのでタブに置かず、コーデの一覧の右上から開く。「＋」は親指で押しやすい右端に置く */}
      {wide ? (
        // 広い画面（PC）の並び。ガラスの帯は使わず、ページの地に文字で置く（狭い画面の下のタブとは別に作る）
        <nav className="wide-nav" aria-label="画面">
          <a className="wide-brand" href="#/">
            ふくログ
          </a>
          <div className="wide-links">
            <a href="#/" aria-current={onHome ? "page" : undefined}>
              コーデ
            </a>
            <a href="#/items" aria-current={route.page === "items" ? "page" : undefined}>
              アイテム
            </a>
            <a href="#/inbox" aria-current={route.page === "inbox" ? "page" : undefined}>
              未整理
              {pending > 0 ? <small className="badge">{pending}</small> : null}
            </a>
          </div>
          <button type="button" className="wide-add" onClick={() => setAdd("menu")}>
            ＋ 追加
          </button>
          <a className="wide-settings" href="#/settings" aria-current={route.page === "settings" ? "page" : undefined}>
            設定
          </a>
        </nav>
      ) : (
        <nav className="tabs">
          <GlassCard className="tabs-glass" tint={TAB_GLASS_TINT} blur={TAB_GLASS_BLUR}>
            <a href="#/" aria-current={onHome ? "page" : undefined}>
              コーデ
            </a>
            <a href="#/items" aria-current={route.page === "items" ? "page" : undefined}>
              アイテム
            </a>
            <a href="#/inbox" aria-current={route.page === "inbox" ? "page" : undefined}>
              未整理
              {pending > 0 ? <small className="badge">{pending}</small> : null}
            </a>
            <GlassButton material="tinted" className="add bg-[var(--indigo)] text-[var(--on-indigo)]" aria-label="追加" onClick={() => setAdd("menu")}>
              ＋
            </GlassButton>
          </GlassCard>
        </nav>
      )}

      <Sheet open={add !== "none"} onClose={closeAdd} label="追加">
        {add === "menu" ? (
          <AddMenu
            onPick={(next) => {
              if (next === "shot") {
                closeAdd();
                location.hash = "#/inbox";
              } else {
                setAdd(next);
              }
            }}
          />
        ) : null}
        {add === "look" ? (
          <LookForm
            mode={{ kind: "create", season: currentSeason() }}
            onCancel={closeAdd}
            onDone={(id) => {
              closeAdd();
              location.hash = `#/look/${encodeURIComponent(id)}`;
            }}
          />
        ) : null}
        {add === "item" ? <ItemForm mode={{ kind: "create" }} onCancel={closeAdd} onDone={closeAdd} /> : null}
        {add === "photo" ? (
          <>
            <h2>写真からアイテム</h2>
            <PhotoToInbox />
            <div className="actions">
              <button type="button" className="btn" onClick={closeAdd}>
                閉じる
              </button>
            </div>
          </>
        ) : null}
      </Sheet>

      {dragging ? (
        <div className="drop-overlay" aria-hidden="true">
          <p>ここに落とすと未整理に入れる</p>
        </div>
      ) : null}

      {/* 知らせが来たときに画面全体が寄る動き（gather）は止める。毎回の知らせで画面が歪むのは落ち着かないため */}
      <GlassToaster side="bottom" align="center" gather={false} offset={wide ? TOAST_OFFSET_WIDE_PX : TOAST_OFFSET_PX} maxVisible={2} labels={{ less: "たたむ", clear: "すべて消す" }} aria-label="知らせ" className="toast-region" />
    </>
  );
}
