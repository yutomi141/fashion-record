import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { FULL_RECT, type Rect } from "../../shared/domain";
import { applyTrim, findTrim } from "../lib/coverTrim";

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

  const area = { x: crop.x * size.width, y: crop.y * size.height, width: crop.w * size.width, height: crop.h * size.height };
  const viewBox = [area.x, area.y, area.width, area.height].join(" ");
  // SVG は viewBox の外も描くので、収める（contain）と余白に範囲の外が見えてしまう。
  // 内側の svg を範囲と同じ大きさに置き、そこで切る（入れ子の svg は自分の枠の外を描かない）
  return (
    <svg className={classes} viewBox={viewBox} preserveAspectRatio={fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"} role="img" aria-label={alt}>
      <svg x={area.x} y={area.y} width={area.width} height={area.height} viewBox={viewBox} overflow="hidden">
        <image href={src} width={size.width} height={size.height} />
      </svg>
    </svg>
  );
}

// コーデの表紙の枠の縦横比（幅 / 高さ。styles.css の .look-photo と合わせる）
const COVER_ASPECT = 4 / 5;
// 範囲の縦横比が枠とこの割合以内の差なら、ぼかしの地を敷かずに枠を埋める（はみ出してもわずか）
const COVER_ASPECT_TOLERANCE = 0.04;
// 帯を探すために縮めて描く絵の、長い方の辺（px）
const TRIM_SAMPLE_SIDE = 160;
// 画面に入るこの距離（px）手前から読み込みを始める
const PRELOAD_MARGIN = "300px";

type CoverLayout = { size: Size; rect: Rect | null };
// 表紙の並べ方（画像と範囲ごと）。同じ表紙を何度も測らないよう覚えておく
const layoutCache = new Map<string, CoverLayout>();
const layoutKey = (src: string, rect: Rect) => `${src}|${rect.x},${rect.y},${rect.w},${rect.h}`;

// 範囲を縮めた絵に描き、端の黒や白の帯（スクショに入ったアプリの画面）を外した範囲を返す。
// 絵を読めない（別の場所の画像など）ときは、範囲をそのまま使う
function trimmedRect(image: HTMLImageElement, rect: Rect): Rect {
  const sourceWidth = rect.w * image.naturalWidth;
  const sourceHeight = rect.h * image.naturalHeight;
  if (sourceWidth <= 0 || sourceHeight <= 0) return rect;
  const scale = Math.min(1, TRIM_SAMPLE_SIDE / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return rect;
    context.drawImage(image, rect.x * image.naturalWidth, rect.y * image.naturalHeight, sourceWidth, sourceHeight, 0, 0, width, height);
    const trim = findTrim(context.getImageData(0, 0, width, height).data, width, height);
    return applyTrim(rect, trim);
  } catch {
    return rect;
  }
}

// 表紙の並べ方を、画面に近づいてから求める。求めるまでは null、読み込めなければ "error"
function useCoverLayout(src: string, rect: Rect, frame: RefObject<HTMLDivElement | null>): CoverLayout | null | "error" {
  const key = layoutKey(src, rect);
  const [result, setResult] = useState<{ key: string; layout: CoverLayout | "error" } | null>(null);
  const cached = layoutCache.get(key);

  useEffect(() => {
    if (layoutCache.has(key)) return;
    const element = frame.current;
    let stale = false;
    let started = false;
    const measure = () => {
      if (started) return;
      started = true;
      const image = new Image();
      image.onload = () => {
        if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
          if (!stale) setResult({ key, layout: "error" });
          return;
        }
        const size = { width: image.naturalWidth, height: image.naturalHeight };
        sizeCache.set(src, size);
        const trimmed = trimmedRect(image, rect);
        const layout = { size, rect: isFull(trimmed) ? null : trimmed };
        layoutCache.set(key, layout);
        if (!stale) setResult({ key, layout });
      };
      image.onerror = () => {
        if (!stale) setResult({ key, layout: "error" });
      };
      image.src = src;
    };
    // 画面の外の表紙は、近づくまで読み込まない（一覧の遅延読み込みを保つ）
    if (!element || typeof IntersectionObserver === "undefined") {
      measure();
      return () => {
        stale = true;
      };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          measure();
        }
      },
      { rootMargin: PRELOAD_MARGIN },
    );
    observer.observe(element);
    return () => {
      stale = true;
      observer.disconnect();
    };
    // rect は key に含まれるので、key の変化だけを見る
  }, [key, src, frame]);

  if (cached) return cached;
  return result?.key === key ? result.layout : null;
}

// コーデの表紙（4:5 の枠）。範囲から端の黒や白の帯を外し、残りの全体が見えるよう枠に収め（contain）、
// 余りは同じ範囲をぼかして敷く。残りの縦横比が枠に近ければ、枠を埋める（cover）
export function CoverImage({ src, crop, alt }: { src: string; crop: Rect | null; alt: string }) {
  const frame = useRef<HTMLDivElement | null>(null);
  const layout = useCoverLayout(src, crop ?? FULL_RECT, frame);
  // 開いたときにまだ測っていない表紙は、測り終えるまでぼかした写真を先に敷く（空の枠を見せない）。
  // 測り終えたあとも下に残し、表紙を描くまでの一瞬の空きを埋める。測り済みの表紙には敷かない
  const [placeholder] = useState(() => !layoutCache.has(layoutKey(src, crop ?? FULL_RECT)));

  let content: ReactNode;
  if (layout === "error") {
    content = <div className="cropped cover no-image">画像を読み込めない</div>;
  } else if (layout === null) {
    // 測るまでは、ぼかした写真だけ（下の placeholder）
    content = <div className="cropped cover" role="img" aria-label={alt} />;
  } else {
    const area = layout.rect ?? FULL_RECT;
    const aspect = (area.w * layout.size.width) / (area.h * layout.size.height);
    const fills = Number.isFinite(aspect) && Math.abs(aspect / COVER_ASPECT - 1) <= COVER_ASPECT_TOLERANCE;
    content = fills ? (
      <CroppedImage src={src} crop={layout.rect} fit="cover" alt={alt} />
    ) : (
      <>
        <CoverBackdrop src={src} crop={layout.rect} />
        <CroppedImage src={src} crop={layout.rect} fit="contain" alt={alt} />
      </>
    );
  }
  return (
    <div className={`cover-frame ${placeholder ? "fade-in" : ""}`} ref={frame}>
      {/* 画面の外では読み込まない（loading="lazy"）。範囲は当てず、ぼかして色だけ見せる */}
      {placeholder && layout !== "error" ? <img className="cover-placeholder" src={src} alt="" aria-hidden="true" loading="lazy" decoding="async" /> : null}
      {content}
    </div>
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
