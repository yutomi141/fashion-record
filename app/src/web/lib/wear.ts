import { jstDate } from "../../shared/dates";
import type { LogWearResponse } from "../../shared/domain";
import { api } from "./api";
import { notifyDataChanged, showToast } from "./hooks";
import { UNDO_MS } from "./pendingDelete";

// 「今日着た」を記録し、知らせに「取り消し」を付ける（一覧のカードと詳細の両方から使う）。
// 今日の記録がもうあったときは何も足していないので、取り消しは付けない
export async function logTodayWithUndo(lookId: string): Promise<LogWearResponse> {
  const result = await api.logWear(lookId, jstDate(new Date()));
  notifyDataChanged();
  if (result.alreadyLogged) {
    showToast("今日の分はもう記録してある");
    return result;
  }
  showToast("今日着たと記録した", {
    durationMs: UNDO_MS,
    action: {
      label: "取り消し",
      onAction: () => {
        api
          .deleteWear(result.wearId)
          .then(() => {
            notifyDataChanged();
            showToast("記録を取り消した");
          })
          .catch((e: unknown) => showToast(e instanceof Error ? `取り消せなかった（${e.message}）` : "取り消せなかった"));
      },
    },
  });
  return result;
}
