import type { Category, PieceItem, SlotPiece } from "../../shared/domain";

// 「服を並べた絵」の配置を決める。値はすべて絵の幅・高さに対する %（絵は 4:5）。
// 画面の部品（components/Flatlay.tsx）は、この結果のとおりに置くだけにする

// アイテムの画像は商品写真や投稿写真の切り抜きで背景が残るので、重ねずに並べる
export type Placement = { key: string; item: PieceItem; x: number; y: number; w: number; h: number; z: number };

// 絵の上下・左右の余白
const PAD_Y = 4;
const PAD_X = 4;
// 中央の列。右側に小物（バッグ・アクセサリー）があるときは左に寄せて、右に小物の列を作る
const MAIN_ALONE = { x: 14, w: 72 };
const MAIN_WITH_SIDE = { x: PAD_X, w: 64 };
const SIDE = { x: 71, w: 25 };

// 中央の列の段。上から上半身・パンツ・シューズ。
// weight は段の高さの比、maxH は段の高さの上限（%）、widthRatio は列の幅に対する段の幅
type Band = "upper" | "pants" | "shoes";
const BANDS: Record<Band, { weight: number; maxH: number; widthRatio: number; z: number }> = {
  upper: { weight: 44, maxH: 50, widthRatio: 1, z: 30 },
  pants: { weight: 42, maxH: 56, widthRatio: 0.8, z: 10 },
  shoes: { weight: 14, maxH: 18, widthRatio: 0.62, z: 20 },
};
const BAND_ORDER: Band[] = ["upper", "pants", "shoes"];
// 段と段のすき間（%）
const BAND_GAP = 2;
// 上半身の段で左から置く順。アウター → トップス → インナー
const UPPER_ORDER: Category[] = ["outer", "tops", "inner"];
// 同じ段に複数あるときの、横に並べた板どうしのすき間（%）
const ROW_GAP = 2;

// 右側の小物の列。上からアクセサリー、バッグの順。高さは絵に対する %
const SIDE_HEIGHT: Partial<Record<Category, number>> = { acc: 15, bag: 24 };
const SIDE_GAP = 3;
const SIDE_TOP = 10;
const SIDE_Z = 40;

const bandOf = (category: Category): Band | "side" => {
  if (category === "pants") return "pants";
  if (category === "shoes") return "shoes";
  if (category === "bag" || category === "acc") return "side";
  return "upper";
};

// 代用があれば代用（実際に着るほう）を置く
const shownItem = (piece: SlotPiece): PieceItem => piece.substitute ?? piece.item;

// 箱の中に、左から横に並べて置く。重ねないので、背景の残る画像でも継ぎはぎに見えない
function row(items: PieceItem[], box: { x: number; y: number; w: number; h: number }, z: number, keyPrefix: string): Placement[] {
  const w = (box.w - ROW_GAP * (items.length - 1)) / items.length;
  return items.map((item, index) => ({
    key: `${keyPrefix}-${index}-${item.id}`,
    item,
    x: box.x + (w + ROW_GAP) * index,
    y: box.y,
    w,
    h: box.h,
    z,
  }));
}

export function layoutFlat(pieces: SlotPiece[]): Placement[] {
  const groups: Record<Band | "side", PieceItem[]> = { upper: [], pants: [], shoes: [], side: [] };
  for (const piece of pieces) {
    const item = shownItem(piece);
    groups[bandOf(item.category)].push(item);
  }
  // 上半身はアウター → トップス → インナーの順（同じ種類の中は枠の順）
  groups.upper.sort((a, b) => UPPER_ORDER.indexOf(a.category) - UPPER_ORDER.indexOf(b.category));
  // 小物はアクセサリー → バッグの順
  groups.side.sort((a, b) => (a.category === b.category ? 0 : a.category === "acc" ? -1 : 1));

  const hasSide = groups.side.length > 0;
  const main = hasSide ? MAIN_WITH_SIDE : MAIN_ALONE;
  const placements: Placement[] = [];

  // 中央の列: ある段だけで高さを分け、上限で切り、余った高さは上下に均等に配る
  const bands = BAND_ORDER.filter((band) => groups[band].length > 0);
  const gaps = BAND_GAP * Math.max(0, bands.length - 1);
  const available = 100 - PAD_Y * 2 - gaps;
  const totalWeight = bands.reduce((sum, band) => sum + BANDS[band].weight, 0);
  const heights = bands.map((band) => Math.min(BANDS[band].maxH, (available * BANDS[band].weight) / totalWeight));
  const used = heights.reduce((sum, h) => sum + h, 0) + gaps;
  let y = PAD_Y + (100 - PAD_Y * 2 - used) / 2;
  bands.forEach((band, index) => {
    const spec = BANDS[band];
    const h = heights[index] ?? 0;
    const w = main.w * spec.widthRatio;
    const x = main.x + (main.w - w) / 2;
    placements.push(...row(groups[band], { x, y, w, h }, spec.z, band));
    y += h + BAND_GAP;
  });

  // 右側の小物: 上から縦に並べる。入りきらなければ全体を縮める
  if (hasSide) {
    const wanted = groups.side.map((item) => SIDE_HEIGHT[item.category] ?? SIDE_HEIGHT.acc ?? 0);
    const room = 100 - SIDE_TOP - PAD_Y - SIDE_GAP * (wanted.length - 1);
    const total = wanted.reduce((sum, h) => sum + h, 0);
    const fit = Math.min(1, room / total);
    let sideY = SIDE_TOP;
    groups.side.forEach((item, index) => {
      const h = (wanted[index] ?? 0) * fit;
      placements.push({ key: `side-${index}-${item.id}`, item, x: SIDE.x, y: sideY, w: SIDE.w, h, z: SIDE_Z });
      sideY += h + SIDE_GAP;
    });
  }
  return placements;
}
