import { type PointerEvent as ReactPointerEvent, useRef, useState } from "react";
import { FULL_RECT, type Rect } from "../../shared/domain";
import { useBusy } from "../lib/hooks";

// 範囲の最小の大きさ（割合）
const MIN_SIZE = 0.05;
const PERCENT = 100;
// 一覧のカードの縦横比（幅 / 高さ）
const CARD_RATIO = 4 / 5;

type Drag = { mode: "move" | "resize"; startX: number; startY: number; start: Rect; width: number; height: number };

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const round = (v: number) => Math.round(v * 10000) / 10000;

// 範囲が画像からはみ出さないようにそろえる
function normalize(rect: Rect): Rect {
  const w = clamp(rect.w, MIN_SIZE, 1);
  const h = clamp(rect.h, MIN_SIZE, 1);
  return { x: round(clamp(rect.x, 0, 1 - w)), y: round(clamp(rect.y, 0, 1 - h)), w: round(w), h: round(h) };
}

// 切り抜き範囲を手で直す。枠をドラッグで動かし、右下の角で大きさを変える。数値でも直せる
export function CropEditor({
  src,
  initial,
  onSave,
  onCancel,
  saveLabel = "保存",
}: {
  src: string;
  initial: Rect;
  onSave: (crop: Rect) => Promise<void>;
  onCancel: () => void;
  saveLabel?: string;
}) {
  const [crop, setCrop] = useState<Rect>(() => normalize(initial));
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const { busy, error, run } = useBusy();

  function startDrag(event: ReactPointerEvent, mode: Drag["mode"]) {
    const frame = frameRef.current?.getBoundingClientRect();
    if (!frame || busy) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    dragRef.current = { mode, startX: event.clientX, startY: event.clientY, start: crop, width: frame.width, height: frame.height };
  }

  function onMove(event: ReactPointerEvent) {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = (event.clientX - drag.startX) / drag.width;
    const dy = (event.clientY - drag.startY) / drag.height;
    const { start } = drag;
    if (drag.mode === "move") {
      setCrop(normalize({ ...start, x: start.x + dx, y: start.y + dy }));
    } else {
      setCrop(normalize({ ...start, w: clamp(start.w + dx, MIN_SIZE, 1 - start.x), h: clamp(start.h + dy, MIN_SIZE, 1 - start.y) }));
    }
  }

  const endDrag = () => {
    dragRef.current = null;
  };

  // 数値（%）の欄から範囲を直す
  function setField(key: keyof Rect, value: string) {
    const n = Number(value);
    if (!Number.isFinite(n)) return;
    setCrop((prev) => normalize({ ...prev, [key]: n / PERCENT }));
  }

  // 横幅はそのまま、高さを一覧のカード（4:5）に合わせる
  function fitCard() {
    if (!natural) return;
    const h = (crop.w * natural.width) / CARD_RATIO / natural.height;
    setCrop(normalize({ ...crop, h: Math.min(h, 1 - crop.y) }));
  }

  const save = () => run(() => onSave(crop), "切り抜き範囲を保存できなかった");
  const fields: [keyof Rect, string][] = [
    ["x", "左"],
    ["y", "上"],
    ["w", "幅"],
    ["h", "高さ"],
  ];

  return (
    <div>
      <h2>切り抜きを直す</h2>
      <p className="lead">枠を動かして、一覧に出す範囲を決める。右下の角で大きさを変える。</p>
      <div className="crop-stage">
        <div ref={frameRef} className="crop-frame" onPointerMove={onMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
          <img src={src} alt="元の画像" draggable={false} onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
          <div
            className="crop-box"
            // 範囲の位置は計算した値なので、ここだけインラインで渡す
            style={{ left: `${crop.x * PERCENT}%`, top: `${crop.y * PERCENT}%`, width: `${crop.w * PERCENT}%`, height: `${crop.h * PERCENT}%` }}
            onPointerDown={(e) => startDrag(e, "move")}
          >
            <span className="crop-handle" onPointerDown={(e) => startDrag(e, "resize")} aria-hidden="true" />
          </div>
        </div>
      </div>
      <div className="crop-fields">
        {fields.map(([key, label]) => (
          <label className="field" key={key}>
            <span>{label}（%）</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              max={PERCENT}
              step={1}
              value={Math.round(crop[key] * PERCENT * 10) / 10}
              onChange={(e) => setField(key, e.target.value)}
              disabled={busy}
            />
          </label>
        ))}
      </div>
      <div className="tool-links">
        <button type="button" className="link" onClick={fitCard} disabled={busy || !natural}>
          高さを 4:5 に合わせる
        </button>
        <button type="button" className="link quiet" onClick={() => setCrop(FULL_RECT)} disabled={busy}>
          画像全体に戻す
        </button>
      </div>
      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          やめる
        </button>
        <button type="button" className="btn primary" onClick={save} disabled={busy}>
          {busy ? "保存中" : saveLabel}
        </button>
      </div>
    </div>
  );
}
