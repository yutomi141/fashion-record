// コーデの一覧の並べ替え・最後に着た日の文・詳細での前後のコーデ・左右のスワイプの見分け。
// 画面の部品から切り離した計算だけを置く（テストで確かめる）

export const LOOK_SORTS = ["added", "unworn"] as const;
export type LookSort = (typeof LOOK_SORTS)[number];
export const LOOK_SORT_LABEL: Record<LookSort, string> = { added: "登録順", unworn: "着てない順" };

type Worn = { lastWornOn: string | null };

// 「着てない順」: まだ着ていないコーデを先に、そのあとは最後に着た日が古い順。同じなら元の並び（登録順）を保つ
export function sortLooks<T extends Worn>(looks: readonly T[], sort: LookSort): T[] {
  if (sort === "added") return [...looks];
  return looks
    .map((look, index) => ({ look, index }))
    .sort((a, b) => {
      const left = a.look.lastWornOn ?? "";
      const right = b.look.lastWornOn ?? "";
      if (left !== right) return left < right ? -1 : 1;
      return a.index - b.index;
    })
    .map(({ look }) => look);
}

const DAY_MS = 24 * 60 * 60 * 1000;
// これより前に着たものは、日付で書く
const RELATIVE_DAYS_MAX = 30;

const ymdToUtc = (ymd: string): number | null => {
  const [year, month, day] = ymd.split("-").map(Number);
  if (!year || !month || !day) return null;
  return Date.UTC(year, month - 1, day);
};

// 最後に着た日の短い文（カードの下に出す）。今日・昨日・N日前、30 日より前は formatDate で日付にする
export function wornAgo(lastWornOn: string | null, todayYmd: string, formatDate: (ymd: string) => string): string {
  if (lastWornOn === null) return "まだ着ていない";
  const worn = ymdToUtc(lastWornOn);
  const now = ymdToUtc(todayYmd);
  if (worn === null || now === null) return `${formatDate(lastWornOn)}に着た`;
  const days = Math.round((now - worn) / DAY_MS);
  if (days <= 0) return "今日着た";
  if (days === 1) return "昨日着た";
  if (days <= RELATIVE_DAYS_MAX) return `${days}日前に着た`;
  return `${formatDate(lastWornOn)}に着た`;
}

// 一覧の並び（ids）の中で、id の前と後のコーデ。一覧に無ければ両方 null
export function neighborIds(ids: readonly string[], id: string): { prev: string | null; next: string | null } {
  const index = ids.indexOf(id);
  if (index < 0) return { prev: null, next: null };
  return { prev: ids[index - 1] ?? null, next: ids[index + 1] ?? null };
}

// 指を離したときに、隣のコーデへ移るか。横に SWIPE_MIN_PX 以上動き、縦の動きの SWIPE_RATIO 倍を超えたときだけ移る
export const SWIPE_MIN_PX = 70;
const SWIPE_RATIO = 1.5;
export function swipeDirection(dx: number, dy: number): "prev" | "next" | null {
  if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * SWIPE_RATIO) return null;
  // 左へ払う（指が左へ動く）と次のコーデ
  return dx < 0 ? "next" : "prev";
}
