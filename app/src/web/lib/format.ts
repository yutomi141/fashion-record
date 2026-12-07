import { jstDate } from "../../shared/dates";
import type { WearStats } from "../../shared/domain";

// 日付（YYYY-MM-DD）を短く出す。今年なら「12月1日」、ほかの年なら「2025年12月1日」
export function shortDate(ymd: string, now: Date = new Date()): string {
  const [year, month, day] = ymd.split("-").map(Number);
  if (!year || !month || !day) return ymd;
  const thisYear = Number(jstDate(now).slice(0, 4));
  return year === thisYear ? `${month}月${day}日` : `${year}年${month}月${day}日`;
}

// 着た回数と最後に着た日の 1 行（「着た 3 回・最後 12月1日」「まだ着ていない」）
export function wearText(stats: WearStats): string {
  if (stats.wearCount === 0) return "まだ着ていない";
  return stats.lastWornOn ? `着た ${stats.wearCount} 回・最後 ${shortDate(stats.lastWornOn)}` : `着た ${stats.wearCount} 回`;
}
