import { useEffect, useState } from "react";
import { notifyDataChanged, showToast } from "./hooks";

// 消す操作を、知らせの「取り消し」で戻せるようにする。
// 押してすぐには消さず、画面からだけ隠して UNDO_MS 待つ。そのあいだに「取り消し」を押せば何もしない。
// 待たずにアプリを離れた（画面が隠れた・閉じた）ときは、その場で消す（取り消せるのは画面を見ているあいだだけ）

// 取り消せる長さ（知らせもこの長さだけ出す）
export const UNDO_MS = 5000;
const UNDO_LABEL = "取り消し";

type Pending = { ids: string[]; commit: () => Promise<void>; timer: ReturnType<typeof setTimeout>; failMessage: string };

const pendings = new Map<number, Pending>();
let nextToken = 1;
// 隠している ID（コーデ・アイテム・着た記録・着た写真の ID）。同じ ID を 2 回隠しても、両方戻るまで隠す
const hiddenCounts = new Map<string, number>();
const HIDDEN_CHANGED = "fukulog:hidden-changed";

function setHidden(ids: string[], hidden: boolean): void {
  for (const id of ids) {
    const count = (hiddenCounts.get(id) ?? 0) + (hidden ? 1 : -1);
    if (count > 0) hiddenCounts.set(id, count);
    else hiddenCounts.delete(id);
  }
  window.dispatchEvent(new Event(HIDDEN_CHANGED));
}

export function isHidden(id: string): boolean {
  return hiddenCounts.has(id);
}

export function onHiddenChanged(listener: () => void): () => void {
  window.addEventListener(HIDDEN_CHANGED, listener);
  return () => window.removeEventListener(HIDDEN_CHANGED, listener);
}

// 隠す ID が変わったら描き直す（一覧で isHidden を使う画面が呼ぶ）
export function useHiddenChanges(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => onHiddenChanged(() => setTick((n) => n + 1)), []);
  return tick;
}

async function finish(token: number): Promise<void> {
  const pending = pendings.get(token);
  if (!pending) return;
  pendings.delete(token);
  clearTimeout(pending.timer);
  try {
    await pending.commit();
  } catch (e) {
    showToast(e instanceof Error && e.message ? `${pending.failMessage}（${e.message}）` : pending.failMessage);
  } finally {
    setHidden(pending.ids, false);
    notifyDataChanged();
  }
}

// ids を隠し、message の知らせに「取り消し」を付けて出す。UNDO_MS のあとに commit で本当に消す。
// commit が失敗したら隠すのをやめ、failMessage を出す
export function deleteWithUndo({ ids, commit, message, failMessage = "消せなかった" }: { ids: string[]; commit: () => Promise<void>; message: string; failMessage?: string }): void {
  const token = nextToken;
  nextToken += 1;
  const timer = setTimeout(() => void finish(token), UNDO_MS);
  pendings.set(token, { ids, commit, timer, failMessage });
  setHidden(ids, true);
  showToast(message, {
    durationMs: UNDO_MS,
    action: {
      label: UNDO_LABEL,
      onAction: () => {
        const pending = pendings.get(token);
        if (!pending) return;
        pendings.delete(token);
        clearTimeout(pending.timer);
        setHidden(pending.ids, false);
        showToast("元に戻した");
      },
    },
  });
}

// 待っている削除を、今すぐ全部行う（アプリを離れるとき）
export function flushPendingDeletes(): void {
  for (const token of [...pendings.keys()]) void finish(token);
}

// アプリを離れたら待たずに消す。DELETE は keepalive で送るので、閉じても届く（api.ts）
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingDeletes);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingDeletes();
  });
}
