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

// コーデの表紙の枠の縦横比（幅 / 高さ。styles.css の .look-photo と合わせる）
const COVER_ASPECT = 4 / 5;
// 範囲の縦横比が枠とこの割合以内の差なら、ぼかしの地を敷かずに枠を埋める（はみ出してもわずか）
const COVER_ASPECT_TOLERANCE = 0.04;

// コーデの表紙（4:5 の枠）。範囲の全体が見えるよう枠に収め（contain）、余りは同じ範囲をぼかして敷く。
// 範囲の縦横比が枠に近ければ、今までどおり枠を埋める（cover）。
// 縦横比を決めるのに元の画像の大きさが要る。範囲があれば先に測り、範囲が無ければ表示した画像の読み込みで知る（遅延読み込みのまま）
export function CoverImage({ src, crop, alt }: { src: string; crop: Rect | null; alt: string }) {
  const rect = crop !== null && !isFull(crop) ? crop : null;
  const probed = useNaturalSize(src, rect !== null);
  // 範囲が無いときに、表示した画像から測った大きさ（src ごと）
  const [loaded, setLoaded] = useState<{ src: string; size: Size } | null>(null);
  const size: Size | null | "error" = rect ? probed : (sizeCache.get(src) ?? (loaded?.src === src ? loaded.size : null));

  if (size === "error") return <div className="cropped cover no-image">画像を読み込めない</div>;
  const area = rect ?? FULL_RECT;
  const aspect = size && size.height > 0 && area.h > 0 ? (area.w * size.width) / (area.h * size.height) : null;
  const fills = aspect !== null && Math.abs(aspect / COVER_ASPECT - 1) <= COVER_ASPECT_TOLERANCE;

  if (rect) {
    // 範囲を当てるには大きさが要る。測るまでは空の枠
    if (size === null) return <div className="cropped cover" role="img" aria-label={alt} />;
    if (fills) return <CroppedImage src={src} crop={rect} fit="cover" alt={alt} />;
    return (
      <>
        <CoverBackdrop src={src} crop={rect} />
        <CroppedImage src={src} crop={rect} fit="contain" alt={alt} />
      </>
    );
  }

  // 範囲が無い（画像の全体）。読み込むまでは収めて出し、大きさが分かったら地を敷くか、枠を埋めるかを決める
  const remember = (img: HTMLImageElement) => {
    if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
    const measured = { width: img.naturalWidth, height: img.naturalHeight };
    sizeCache.set(src, measured);
    setLoaded({ src, size: measured });
  };
  return (
    <>
      {size !== null && !fills ? <CoverBackdrop key="backdrop" src={src} crop={null} /> : null}
      <img
        key="photo"
        className={`cropped ${fills ? "cover" : "contain"}`}
        src={src}
        alt={alt}
        loading="lazy"
        draggable={false}
        onLoad={(event) => remember(event.currentTarget)}
      />
    </>
  );
}

// 表紙の余りを埋める地。同じ範囲を枠いっぱいに広げ、ぼかして少し明るくする（styles.css の .cover-backdrop）
function CoverBackdrop({ src, crop }: { src: string; crop: Rect | null }) {
  return (
    <div className="cover-backdrop" aria-hidden="true">
      <CroppedImage src={src} crop={crop} fit="cover" alt="" />
    </div>
  );
}
