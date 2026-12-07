import { useCallback, useEffect, useRef, useState } from "react";

// 画面の切り替えは、アドレスの # 以降で行う（#/、#/look/<id>、#/inbox、#/settings）
export type Route = { page: "home" } | { page: "look"; id: string } | { page: "inbox" } | { page: "settings" };

function parseHash(hash: string): Route {
  const [, page, arg] = hash.replace(/^#/, "").split("/");
  if (page === "look" && arg) return { page: "look", id: decodeURIComponent(arg) };
  if (page === "inbox") return { page: "inbox" };
  if (page === "settings") return { page: "settings" };
  return { page: "home" };
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(location.hash));
  useEffect(() => {
    const onChange = () => {
      setRoute(parseHash(location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

export type Loaded<T> = { data: T | null; error: string | null; loading: boolean; reload: () => void };

// 読み込みの状態（読み込み中・失敗・成功）をまとめて持つ。
// key が変わったら読み込み直し、古い応答が後から届いても捨てる
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let stale = false;
    setState((prev) => ({ ...prev, error: null, loading: true }));
    loadRef
      .current()
      .then((data) => {
        if (!stale) setState({ data, error: null, loading: false });
      })
      .catch((e: unknown) => {
        if (!stale) setState({ data: null, error: e instanceof Error ? e.message : "読み込めなかった", loading: false });
      });
    return () => {
      stale = true;
    };
  }, [key, tick]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { ...state, reload };
}
