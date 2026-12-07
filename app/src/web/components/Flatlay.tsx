import type { SlotPiece } from "../../shared/domain";
import { layoutFlat } from "../lib/flatlay";
import { CroppedImage } from "./CroppedImage";
import { GarmentShape } from "./GarmentShape";

// 服を並べた絵（要件定義書 4.8）。構成アイテムの画像を、着たときの位置に合わせて並べる。
// 画像として保存せず、表示のたびに組み立てる。親（.look-photo）の 4:5 の枠いっぱいに広がる
export function Flatlay({ pieces, title }: { pieces: SlotPiece[]; title: string }) {
  const placements = layoutFlat(pieces);
  return (
    <div className="flatlay" role="img" aria-label={`${title}のアイテムを並べた絵`}>
      {placements.length === 0 ? <div className="no-image">アイテムなし</div> : null}
      {placements.map((p) => (
        <div
          key={p.key}
          className={`flat-piece ${p.behind ? "behind" : ""}`}
          // 位置は計算した値なので、ここだけインラインで渡す
          style={{ left: `${p.x}%`, top: `${p.y}%`, width: `${p.w}%`, height: `${p.h}%`, zIndex: p.z }}
        >
          {p.item.imageUrl ? (
            <CroppedImage src={p.item.imageUrl} crop={p.item.crop} fit="contain" alt="" />
          ) : (
            <GarmentShape category={p.item.category} />
          )}
        </div>
      ))}
    </div>
  );
}
