import type { Category } from "../../shared/domain";

// 写真の無いアイテムを、服を並べた絵の中で目立たせないための影絵。
// 灰色の板と文字の代わりに、種類ごとの形を地よりわずかに濃い色で置く
type Shape = { viewBox: string; body: string[]; lines?: string[] };

const SHAPES: Record<Category, Shape> = {
  // 長袖で前の開いたコート
  outer: {
    viewBox: "0 0 100 100",
    body: ["M32 6 L44 4 L50 18 L56 4 L68 6 L86 22 L93 86 L81 88 L74 42 L74 96 L26 96 L26 42 L19 88 L7 86 L14 22 Z"],
    lines: ["M50 18 L50 96"],
  },
  // 半袖の T シャツ
  tops: {
    viewBox: "0 0 100 100",
    body: ["M30 10 L42 6 Q50 14 58 6 L70 10 L91 28 L81 41 L72 34 L72 94 L28 94 L28 34 L19 41 L9 28 Z"],
  },
  // 袖の無いタンクトップ
  inner: {
    viewBox: "0 0 100 100",
    body: ["M34 6 L41 6 Q50 26 59 6 L66 6 Q66 26 74 34 L74 94 L26 94 L26 34 Q34 26 34 6 Z"],
  },
  pants: {
    viewBox: "0 0 100 100",
    body: ["M28 4 L72 4 L79 96 L59 96 L50 32 L41 96 L21 96 Z"],
  },
  // 横から見たスニーカーを 2 足
  shoes: {
    viewBox: "0 0 100 44",
    body: [
      "M5 38 L5 12 Q13 6 21 10 L32 22 Q45 26 47 32 L47 38 Z",
      "M53 38 L53 12 Q61 6 69 10 L80 22 Q93 26 95 32 L95 38 Z",
    ],
  },
  // 持ち手の付いたトート
  bag: {
    viewBox: "0 0 100 100",
    body: ["M18 38 L82 38 L88 94 L12 94 Z"],
    lines: ["M34 38 Q34 12 50 12 Q66 12 66 38"],
  },
  // 小物は腕時計のような輪
  acc: {
    viewBox: "0 0 100 100",
    body: ["M50 22 A28 28 0 1 1 49.99 22 Z"],
    lines: ["M50 34 A16 16 0 1 0 50.01 34"],
  },
};

export function GarmentShape({ category }: { category: Category }) {
  const shape = SHAPES[category];
  return (
    <svg className="garment-shape" viewBox={shape.viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      {shape.body.map((d) => (
        <path key={d} d={d} className="garment-body" />
      ))}
      {shape.lines?.map((d) => (
        <path key={d} d={d} className="garment-line" />
      ))}
    </svg>
  );
}
