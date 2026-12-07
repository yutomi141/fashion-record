import { useCallback, useEffect, useRef, useState } from "react";

// 画面の切り替えは、アドレスの # 以降で行う（#/、#/look/<id>、#/items、#/inbox、#/settings）
export type Route = { page: "home" } | { page: "look"; id: string } | { page: "items" } | { page: "inbox" } | { page: "settings" };

function parseHash(hash: string): Route {
  const [, page, arg] = hash.replace(/^#/, "").split("/");
  if (page === "look" && arg) return { page: "look", id: decodeURIComponent(arg) };
  if (page === "items") return { page: "items" };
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

// ── データの変更の知らせ ──
// どこかでコーデやアイテムを変えたら知らせ、表示中の画面が読み込み直す（useLoad の key に版を混ぜる）
const DATA_CHANGED = "fukulog:data-changed";

export function notifyDataChanged(): void {
  window.dispatchEvent(new Event(DATA_CHANGED));
}

export function useDataVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const onChange = () => setVersion((n) => n + 1);
    window.addEventListener(DATA_CHANGED, onChange);
    return () => window.removeEventListener(DATA_CHANGED, onChange);
  }, []);
  return version;
}

// ── 短い知らせ（画面の下に少しのあいだ出す） ──
const TOAST = "fukulog:toast";
export const TOAST_MS = 2200;

export function showToast(message: string): void {
  window.dispatchEvent(new CustomEvent<string>(TOAST, { detail: message }));
}

// 知らせを受け取るたびに listener を呼ぶ（同じ文が続いても毎回呼ぶ）。出し方は受け取る側が決める
export function useToastListener(listener: (message: string) => void): void {
  const listenerRef = useRef(listener);
  listenerRef.current = listener;
  useEffect(() => {
    const onToast = (event: Event) => {
      const message = (event as CustomEvent<string>).detail;
      if (typeof message === "string" && message !== "") listenerRef.current(message);
    };
    window.addEventListener(TOAST, onToast);
    return () => window.removeEventListener(TOAST, onToast);
  }, []);
}

// ── 変わった瞬間の印 ──
// value が変わったら ms のあいだ true を返す（最初の描画では返さない）。押したときの動きの切っ掛けに使う。
// when を渡したときは、変わった先の値で when が true のときだけ印を出す
export function useChangePulse<T>(value: T, ms: number, when: (next: T) => boolean = () => true): boolean {
  const [on, setOn] = useState(false);
  const prev = useRef(value);
  const whenRef = useRef(when);
  whenRef.current = when;
  useEffect(() => {
    if (Object.is(prev.current, value)) return;
    prev.current = value;
    if (!whenRef.current(value)) {
      setOn(false);
      return;
    }
    setOn(true);
    const timer = setTimeout(() => setOn(false), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return on;
}

// ── 処理中の印 ──
// 連打で二重に送らないよう、処理中は次の操作を受け付けない。失敗したら文を error に入れる
export function useBusy(): {
  busy: boolean;
  error: string;
  setError: (message: string) => void;
  run: (action: () => Promise<void>, fallback?: string) => Promise<boolean>;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const run = useCallback(async (action: () => Promise<void>, fallback = "うまくいかなかった。もう一度試す") => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : fallback);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

// 今日の日付（端末の時刻）を YYYY-MM-DD で返す
export function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
