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

// ── 読み込んだ内容の覚え ──
// 画面を移ると部品は作り直され、読み込み直すまで空になる。前に読んだ内容を覚えておき、
// 同じ画面に戻ったときは先にそれを出し、裏で読み込み直して差し替える
const LOAD_CACHE_MAX = 80;
const loadCache = new Map<string, unknown>();

function rememberLoaded(cacheKey: string, data: unknown): void {
  // 古いものから捨てる（Map は入れた順を保つので、入れ直して新しくする）
  loadCache.delete(cacheKey);
  loadCache.set(cacheKey, data);
  while (loadCache.size > LOAD_CACHE_MAX) {
    const oldest = loadCache.keys().next().value;
    if (oldest === undefined) break;
    loadCache.delete(oldest);
  }
}

// 開く前に読んでおく（隣のコーデなど）。覚えているものがあれば何もしない。失敗しても黙って捨てる
export function prefetchLoad<T>(cacheKey: string, load: () => Promise<T>): void {
  if (loadCache.has(cacheKey)) return;
  load()
    .then((data) => rememberLoaded(cacheKey, data))
    .catch(() => undefined);
}

// 覚えている内容を、読み込まずに見る（無ければ undefined）
export function peekLoaded<T>(cacheKey: string): T | undefined {
  return loadCache.get(cacheKey) as T | undefined;
}

// 覚えている内容を捨てる（消したコーデを開き直したときに出さないなど）
export function forgetLoaded(cacheKey: string): void {
  loadCache.delete(cacheKey);
}

// 読み込みの状態（読み込み中・失敗・成功）をまとめて持つ。
// key が変わったら読み込み直し、古い応答が後から届いても捨てる。
// cacheKey を渡すと、前に読んだ内容を先に出し（読み込み中の印は出さない）、裏で読み込み直す
export function useLoad<T>(load: () => Promise<T>, key: string, cacheKey?: string): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>(() => {
    const cached = cacheKey === undefined ? undefined : loadCache.get(cacheKey);
    return cached === undefined ? { data: null, error: null, loading: true } : { data: cached as T, error: null, loading: false };
  });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;

  useEffect(() => {
    let stale = false;
    const currentCacheKey = cacheKeyRef.current;
    const cached = currentCacheKey === undefined ? undefined : loadCache.get(currentCacheKey);
    // 覚えている内容があれば、それを出したまま裏で読み込む
    if (cached !== undefined) setState({ data: cached as T, error: null, loading: false });
    else setState((prev) => ({ ...prev, error: null, loading: true }));
    loadRef
      .current()
      .then((data) => {
        if (currentCacheKey !== undefined) rememberLoaded(currentCacheKey, data);
        if (!stale) setState({ data, error: null, loading: false });
      })
      .catch((e: unknown) => {
        if (stale) return;
        const message = e instanceof Error ? e.message : "読み込めなかった";
        // 覚えている内容を出しているときは、それを残す（電波が悪いときも前の内容は見られる）
        setState((prev) => (cached !== undefined ? { ...prev, loading: false } : { data: null, error: message, loading: false }));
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

// 知らせに付けるボタン（「取り消し」など）。durationMs は出しておく長さ（省くと TOAST_MS）
export type ToastAction = { label: string; onAction: () => void };
export type ToastOptions = { action?: ToastAction; durationMs?: number };
type ToastDetail = { message: string } & ToastOptions;

export function showToast(message: string, options: ToastOptions = {}): void {
  window.dispatchEvent(new CustomEvent<ToastDetail>(TOAST, { detail: { message, ...options } }));
}

// 知らせを受け取るたびに listener を呼ぶ（同じ文が続いても毎回呼ぶ）。出し方は受け取る側が決める
export function useToastListener(listener: (message: string, options: ToastOptions) => void): void {
  const listenerRef = useRef(listener);
  listenerRef.current = listener;
  useEffect(() => {
    const onToast = (event: Event) => {
      const detail = (event as CustomEvent<ToastDetail | undefined>).detail;
      if (!detail || typeof detail.message !== "string" || detail.message === "") return;
      const { message, ...options } = detail;
      listenerRef.current(message, options);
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

// ── 値の落ち着き待ち ──
// value が ms のあいだ変わらなかったら、その値を返す（入力しながらの検索で、1 文字ごとに通信しない）
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

// ── 画面に戻ってきたときの読み込み直し ──
// ほかのアプリから戻った（画面が見えるようになった・窓に戻った）ときに onReturn を呼ぶ。
// 見える・窓に戻るは続けて起きるので、minIntervalMs のあいだは 1 回だけにする
export function useRefreshOnReturn(onReturn: () => void, minIntervalMs: number): void {
  const onReturnRef = useRef(onReturn);
  onReturnRef.current = onReturn;
  useEffect(() => {
    let last = 0;
    const fire = () => {
      const now = Date.now();
      if (now - last < minIntervalMs) return;
      last = now;
      onReturnRef.current();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") fire();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", fire);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", fire);
    };
  }, [minIntervalMs]);
}

// ── 書きかけの入力を端末に残す ──
// 誤って閉じたり読み込み直したりしても、入力を戻せるようにする（文字と選択だけ。画像は残さない）。
// 開いたときに残っていれば戻し、restored を立てる。初めの値と同じになったら消す。
// 保存できた・「やめる」を押したときは呼び出し側が clear を呼ぶ。key が null なら残さない（直すフォームなど）
const FORM_STORAGE_PREFIX = "fukulog.form.";
// 古い書きかけは捨てる（14 日）
const FORM_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type StoredForm = { savedAt: number; value: unknown };

// 期限を過ぎた書きかけを消す。開くたびに 1 回だけ行う
let formSweepDone = false;
function sweepOldForms(now: number): void {
  if (formSweepDone) return;
  formSweepDone = true;
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (!key?.startsWith(FORM_STORAGE_PREFIX)) continue;
      const stored = parseStoredForm(localStorage.getItem(key));
      if (!stored || now - stored.savedAt > FORM_MAX_AGE_MS) localStorage.removeItem(key);
    }
  } catch {
    // 端末に保存できない環境では何もしない
  }
}

function parseStoredForm(raw: string | null): StoredForm | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !("savedAt" in parsed) || !("value" in parsed)) return null;
    const savedAt = (parsed as { savedAt: unknown }).savedAt;
    return typeof savedAt === "number" ? { savedAt, value: (parsed as { value: unknown }).value } : null;
  } catch {
    return null;
  }
}

// 残っていた値を、初めの値と同じ形のものだけ取り込む（項目ごとに型が合うものだけ。古い形の書きかけで壊れないように）
export function mergeSameShape<T extends object>(raw: unknown, initial: T): T | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const next = { ...initial } as Record<string, unknown>;
  for (const [name, base] of Object.entries(initial)) {
    const value = (raw as Record<string, unknown>)[name];
    if (value === undefined) continue;
    const sameKind = Array.isArray(base) ? Array.isArray(value) : base === null ? value === null || typeof value === "string" : typeof value === typeof base;
    if (sameKind) next[name] = value;
  }
  return next as T;
}

export type PersistentForm<T> = {
  value: T;
  setValue: (next: T | ((prev: T) => T)) => void;
  patch: (part: Partial<T>) => void;
  // 開いたときに書きかけを戻したか
  restored: boolean;
  // 初めの値に戻し、残した書きかけも消す（「消す」）
  reset: () => void;
  // 残した書きかけを消し、以後は残さない（保存できた・やめたとき）
  clear: () => void;
};

// sanitize は、残っていた値を確かめて今の形にそろえる（合わなければ null で捨てる）。
// comparable は、初めの値と同じかを比べるときの形（画面の中だけで使う番号などを除く）
export function usePersistentForm<T extends object>(
  key: string | null,
  initial: T,
  sanitize: (raw: unknown, initial: T) => T | null = mergeSameShape,
  comparable: (value: T) => unknown = (value) => value,
): PersistentForm<T> {
  // 開いたときの key と初めの値で決める（開いているあいだに変わっても追わない）
  const [storageKey] = useState(() => (key === null ? null : `${FORM_STORAGE_PREFIX}${key}`));
  const [initialValue] = useState(initial);
  const comparableRef = useRef(comparable);
  comparableRef.current = comparable;
  const sameAsInitial = (value: T) => JSON.stringify(comparableRef.current(value)) === JSON.stringify(comparableRef.current(initialValue));
  const [state, setState] = useState<{ value: T; restored: boolean }>(() => {
    if (storageKey === null) return { value: initialValue, restored: false };
    const now = Date.now();
    sweepOldForms(now);
    try {
      const stored = parseStoredForm(localStorage.getItem(storageKey));
      if (stored && now - stored.savedAt <= FORM_MAX_AGE_MS) {
        const value = sanitize(stored.value, initialValue);
        if (value && !sameAsInitial(value)) return { value, restored: true };
      }
    } catch {
      // 読めなければ初めの値で始める
    }
    return { value: initialValue, restored: false };
  });
  // clear のあとは残さない（閉じる途中の描画で書き戻さない）
  const stoppedRef = useRef(false);

  useEffect(() => {
    if (storageKey === null || stoppedRef.current) return;
    try {
      if (sameAsInitial(state.value)) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify({ savedAt: Date.now(), value: state.value } satisfies StoredForm));
    } catch {
      // 保存できない端末では、開いているあいだだけ持つ
    }
  }, [storageKey, initialValue, state.value]);

  const setValue = useCallback((next: T | ((prev: T) => T)) => {
    setState((prev) => ({ ...prev, value: typeof next === "function" ? (next as (prev: T) => T)(prev.value) : next }));
  }, []);
  const patch = useCallback((part: Partial<T>) => setState((prev) => ({ ...prev, value: { ...prev.value, ...part } })), []);
  const removeStored = useCallback(() => {
    if (storageKey === null) return;
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // 消せなくても、期限が来れば捨てる
    }
  }, [storageKey]);
  const reset = useCallback(() => {
    stoppedRef.current = false;
    removeStored();
    setState({ value: initialValue, restored: false });
  }, [initialValue, removeStored]);
  const clear = useCallback(() => {
    stoppedRef.current = true;
    removeStored();
  }, [removeStored]);

  return { value: state.value, setValue, patch, restored: state.restored, reset, clear };
}

// 今日の日付（端末の時刻）を YYYY-MM-DD で返す
export function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
