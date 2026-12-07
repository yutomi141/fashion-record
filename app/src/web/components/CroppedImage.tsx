import { useEffect, useState } from "react";
import { FULL_RECT, type Rect } from "../../shared/domain";

// 範囲が画像全体とみなせる差
const FULL_EPSILON = 0.0005;
type Size = { width: number; height: number };

// 画像の元の大きさ。同じ画像を何度も測らないよう覚えておく
const sizeCache = new Map<string, Size>();

function useNaturalSize(src: string, enabled: boolean): Size | null | "error" {
  const [size, setSize] = useState<Size | null | "error">(() => sizeCache.get(src) ?? null);
  useEffect(() => {
    if (!enabled) return;
    const cached = sizeCache.get(src);
    if (cached) {
      setSize(cached);
      return;
    }
    let stale = false;
    setSize(null);
    const probe = new Image();
    probe.onload = () => {
      const measured = { width: probe.naturalWidth, height: probe.naturalHeight };
      sizeCache.set(src, measured);
      if (!stale) setSize(measured);
    };
    probe.onerror = () => {
      if (!stale) setSize("error");
    };
    probe.src = src;
    return () => {
      stale = true;
    };
  }, [src, enabled]);
  return size;
}

const isFull = (rect: Rect) =>
  Math.abs(rect.x - FULL_RECT.x) < FULL_EPSILON &&
  Math.abs(rect.y - FULL_RECT.y) < FULL_EPSILON &&
  Math.abs(rect.w - FULL_RECT.w) < FULL_EPSILON &&
  Math.abs(rect.h - FULL_RECT.h) < FULL_EPSILON;

// 元の画像に切り抜き範囲（0〜1 の割合）を当てて、親の枠いっぱいに表示する。
// - cover: 枠を埋める（はみ出した分は範囲の中央を基準に切る）。コーデの写真で使う
// - contain: 枠に収める（余白が出る）。アイテムの画像で使う
// 範囲の位置は元の画像の大きさ（px）が要るので、読み込んでから SVG の viewBox で当てる
export function CroppedImage({
  src,
  crop,
  fit,
  alt,
  className,
}: {
  src: string;
  crop: Rect | null;
  fit: "cover" | "contain";
  alt: string;
  className?: string;
}) {
  const needsCrop = crop !== null && !isFull(crop);
  const size = useNaturalSize(src, needsCrop);
  const classes = `cropped ${fit} ${className ?? ""}`;

  if (!needsCrop) return <img className={classes} src={src} alt={alt} loading="lazy" draggable={false} />;
  if (size === "error") return <div className={`${classes} no-image`}>画像を読み込めない</div>;
  if (size === null) return <div className={classes} role="img" aria-label={alt} />;

  const viewBox = [crop.x * size.width, crop.y * size.height, crop.w * size.width, crop.h * size.height].join(" ");
  return (
    <svg className={classes} viewBox={viewBox} preserveAspectRatio={fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"} role="img" aria-label={alt}>
      <image href={src} width={size.width} height={size.height} />
    </svg>
  );
}
