import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Rect } from "../../shared/domain";
import { CroppedImage } from "./CroppedImage";

// 写真を画面いっぱいに大きく出す。どこを押しても、Esc でも閉じる。
// シートは transform で動くので、fixed がシートの中に閉じないよう body へ出す。
// 地は白のまま（暗い画面にしない）。切り抜き範囲があれば、その範囲を大きく出す
export function PhotoViewer({ src, crop, alt, onClose }: { src: string; crop: Rect | null; alt: string; onClose: () => void }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    // 下のシートも Esc で閉じるので、先に受けて写真だけを閉じる
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return createPortal(
    <button type="button" className="photo-viewer" onClick={onClose} aria-label="写真を閉じる">
      <span className="photo-viewer-frame">
        <CroppedImage src={src} crop={crop} fit="contain" alt={alt} />
      </span>
      <span className="photo-viewer-note">押すと閉じる</span>
    </button>,
    document.body,
  );
}

// 押すと PhotoViewer で大きく出す入口。中身（小さな画像）は children で渡す。
// 押したのがシートやカードの中でも、ほかの操作に伝えない
export function ZoomButton({ src, crop = null, alt, className = "", children }: { src: string; crop?: Rect | null; alt: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`zoom-button ${className}`}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        aria-label={`${alt}を大きく見る`}
      >
        {children}
      </button>
      {open ? <PhotoViewer src={src} crop={crop} alt={alt} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
