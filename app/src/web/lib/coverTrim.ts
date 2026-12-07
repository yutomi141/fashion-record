// 表紙の切り抜き範囲から、端に残ったアプリの画面の帯（黒や白の何も無い帯）を外す。
// スクショを切り抜くと、写真の上下にステータスバーや黒い余白が入ることがある。
// 範囲の中を行・列ごとに見て「平らな黒か白」の行と列を探し、写真の部分だけを残す。
// 画面の部品（CroppedImage.tsx の CoverImage）は、縮めた絵の画素をここに渡して、外す量を受け取る

export type Trim = { top: number; bottom: number; left: number; right: number };
export const NO_TRIM: Trim = { top: 0, bottom: 0, left: 0, right: 0 };

// 平らとみなす明るさのばらつき（標準偏差、0〜255）の上限
const FLAT_STD_MAX = 8;
// 平らな行・列のうち、帯とみなす暗さ・明るさ（平均の明るさ、0〜255）。灰色の壁などの写真の地は帯にしない
const DARK_MAX = 40;
const LIGHT_MIN = 235;
// 残す部分がこの割合より小さくなるなら、外さない（見誤りで写真を大きく削らない）
const KEEP_MIN_RATIO = 0.4;
// 外す量がこの割合より小さいなら、外さない（わずかな差で表示を揺らさない）
const TRIM_MIN_RATIO = 0.02;
// 外す側は、さらにこの本数だけ内側で切る（縮めた絵の境目の線には帯の色が混ざり、細い黒い線が残るため）
const EDGE_MARGIN_LINES = 1;

const luminance = (data: Uint8ClampedArray, index: number): number =>
  0.299 * (data[index] ?? 0) + 0.587 * (data[index + 1] ?? 0) + 0.114 * (data[index + 2] ?? 0);

// 線（行か列）が、平らな黒か白か
function isFlatLine(data: Uint8ClampedArray, width: number, line: number, horizontal: boolean, from: number, to: number): boolean {
  let sum = 0;
  let sumSq = 0;
  const count = to - from;
  if (count <= 0) return true;
  for (let i = from; i < to; i += 1) {
    const index = horizontal ? (line * width + i) * 4 : (i * width + line) * 4;
    const value = luminance(data, index);
    sum += value;
    sumSq += value * value;
  }
  const mean = sum / count;
  const std = Math.sqrt(Math.max(0, sumSq / count - mean * mean));
  return std <= FLAT_STD_MAX && (mean <= DARK_MAX || mean >= LIGHT_MIN);
}

// 平らでない線の続きのうち、いちばん長いもの。[始まり, 終わり) の線の番号。
// 写真とアカウント名の行のあいだは細い黒い帯でしか分かれないので、平らな線が 1 本でもあれば切る
// （写真の中を幅いっぱいの平らな黒か白の線が通ることは、まず無い）
function longestContent(flat: boolean[]): [number, number] | null {
  let best: [number, number] | null = null;
  let start = -1;
  for (let i = 0; i <= flat.length; i += 1) {
    const content = i < flat.length && !flat[i];
    if (content && start < 0) start = i;
    if (!content && start >= 0) {
      if (!best || i - start > best[1] - best[0]) best = [start, i];
      start = -1;
    }
  }
  return best;
}

// 1 つの向きで、外す量（線の数）を決める。外さないなら null
function trimAxis(flat: boolean[]): [number, number] | null {
  const total = flat.length;
  if (total === 0) return null;
  const run = longestContent(flat);
  if (!run) return null;
  const [start, end] = run;
  if (end - start < total * KEEP_MIN_RATIO) return null;
  if (start + (total - end) < total * TRIM_MIN_RATIO) return null;
  const head = start > 0 ? start + EDGE_MARGIN_LINES : 0;
  const tail = end < total ? total - end + EDGE_MARGIN_LINES : 0;
  return [head, tail];
}

// RGBA の画素（幅 width・高さ height）から、上下左右に外す割合（0〜1、範囲に対する割合）を求める
export function findTrim(data: Uint8ClampedArray, width: number, height: number): Trim {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) return NO_TRIM;
  // 先に上下を決め、残った行の中で左右を決める（上下の黒い帯が左右の判定に混ざらないように）
  const rows = Array.from({ length: height }, (_, y) => isFlatLine(data, width, y, true, 0, width));
  const vertical = trimAxis(rows) ?? [0, 0];
  const top = vertical[0];
  const bottom = height - vertical[1];
  const columns = Array.from({ length: width }, (_, x) => isFlatLine(data, width, x, false, top, bottom));
  const horizontal = trimAxis(columns) ?? [0, 0];
  return { top: vertical[0] / height, bottom: vertical[1] / height, left: horizontal[0] / width, right: horizontal[1] / width };
}

// 範囲（0〜1 の割合）を、外す割合だけ内側に縮める
export function applyTrim<R extends { x: number; y: number; w: number; h: number }>(rect: R, trim: Trim): { x: number; y: number; w: number; h: number } {
  return {
    x: rect.x + rect.w * trim.left,
    y: rect.y + rect.h * trim.top,
    w: rect.w * (1 - trim.left - trim.right),
    h: rect.h * (1 - trim.top - trim.bottom),
  };
}
