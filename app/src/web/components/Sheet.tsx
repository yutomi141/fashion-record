import { type ReactNode, useEffect, useRef } from "react";

// 下から出るシート。open のあいだだけ中身を描き、幕を押すか Esc で閉じる
export function Sheet({ open, onClose, children, label }: { open: boolean; onClose: () => void; children: ReactNode; label: string }) {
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
      <aside ref={ref} className={`sheet ${open ? "open" : ""}`} aria-hidden={!open} aria-label={label} role="dialog">
        {open ? children : null}
      </aside>
    </>
  );
}
