import { api } from "./lib/api";
import { useLoad, useRoute } from "./lib/hooks";
import { Home } from "./screens/Home";
import { Inbox } from "./screens/Inbox";
import { LookDetail } from "./screens/LookDetail";
import { Settings } from "./screens/Settings";

export function App() {
  const route = useRoute();
  // 下のタブに出す、未整理の残りの枚数
  const inbox = useLoad(() => api.inbox(), "tabs");
  const pending = inbox.data?.inbox.filter((entry) => entry.status !== "registered").length ?? 0;
  const onHome = route.page === "home" || route.page === "look";

  return (
    <>
      <main>
        {route.page === "home" ? <Home /> : null}
        {route.page === "look" ? <LookDetail id={route.id} /> : null}
        {route.page === "inbox" ? <Inbox onChanged={inbox.reload} /> : null}
        {route.page === "settings" ? <Settings /> : null}
      </main>
      <nav className="tabs">
        <a href="#/" aria-current={onHome ? "page" : undefined}>
          コーデ
        </a>
        <a href="#/inbox" aria-current={route.page === "inbox" ? "page" : undefined}>
          未整理
          {pending > 0 ? <small className="badge">{pending}</small> : null}
        </a>
        <a href="#/settings" aria-current={route.page === "settings" ? "page" : undefined}>
          設定
        </a>
      </nav>
    </>
  );
}
