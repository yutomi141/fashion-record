import { type ReactNode, useEffect, useRef } from "react";

// 下から出るシート。open のあいだだけ中身を描き、幕を押すか Esc で閉じる。
// 広い画面（PC）では画面の中央に出す。aside を渡すと、その左に並べて出す（登録案の元の画像など。狭い画面では出さない）
export function Sheet({ open, onClose, children, label, aside }: { open: boolean; onClose: () => void; children: ReactNode; label: string; aside?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    ref.current?.scrollTo(0, 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <div className={`scrim ${open ? "open" : ""}`} onClick={onClose} />
      <aside ref={ref} className={`sheet ${open ? "open" : ""} ${aside ? "with-aside" : ""}`} aria-hidden={!open} aria-label={label} role="dialog">
        {open && aside ? (
          <div className="sheet-split">
            <div className="sheet-aside">{aside}</div>
            <div className="sheet-main">{children}</div>
          </div>
        ) : open ? (
          children
        ) : null}
      </aside>
    </>
  );
}
