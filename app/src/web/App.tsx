import { useEffect, useState } from "react";
import { PhotoToInbox } from "./components/PhotoToInbox";
import { Sheet } from "./components/Sheet";
import { api } from "./lib/api";
import { useDataVersion, useLoad, useRoute, useToast } from "./lib/hooks";
import { currentSeason } from "./lib/season";
import { Home } from "./screens/Home";
import { Inbox } from "./screens/Inbox";
import { ItemForm } from "./screens/ItemForm";
import { Items } from "./screens/Items";
import { LookDetail } from "./screens/LookDetail";
import { LookForm } from "./screens/LookForm";
import { Settings } from "./screens/Settings";

type AddSheet = "none" | "menu" | "look" | "item" | "photo";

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
  const toast = useToast();
  const [add, setAdd] = useState<AddSheet>("none");
  // 下のタブに出す、未整理の残りの枚数
  const inbox = useLoad(() => api.inbox(), `tabs:${version}`);
  const pending = inbox.data?.inbox.filter((entry) => entry.status !== "registered").length ?? 0;
  const onHome = route.page === "home" || route.page === "look";

  // 画面を移ったら、開いていた追加のシートを閉じる
  useEffect(() => setAdd("none"), [route]);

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
      <nav className="tabs">
        <a href="#/" aria-current={onHome ? "page" : undefined}>
          コーデ
        </a>
        <a href="#/items" aria-current={route.page === "items" ? "page" : undefined}>
          アイテム
        </a>
        <button type="button" className="add" aria-label="追加" onClick={() => setAdd("menu")}>
          ＋
        </button>
        <a href="#/inbox" aria-current={route.page === "inbox" ? "page" : undefined}>
          未整理
          {pending > 0 ? <small className="badge">{pending}</small> : null}
        </a>
        <a href="#/settings" aria-current={route.page === "settings" ? "page" : undefined}>
          設定
        </a>
      </nav>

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

      <div className={`toast ${toast ? "show" : ""}`} role="status" aria-live="polite">
        {toast}
      </div>
    </>
  );
}
