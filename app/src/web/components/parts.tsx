import type { ReactNode } from "react";
import type { Item, LookSummary, PieceItem } from "../../shared/domain";
import { CoverImage, CroppedImage } from "./CroppedImage";
import { Flatlay } from "./Flatlay";

// 所有／気になるが切り替わったときの、ばねの動きの長さ（styles.css の .status.flip と合わせる）
export const OWN_FLIP_MS = 450;

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

// 所有の目盛り。枠 1 つが 1 目
export function Meter({ total, filled }: { total: number; filled: number }) {
  return (
    <span className="meter" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < filled ? "on" : ""} />
      ))}
    </span>
  );
}

// コーデの表紙（4:5）。写真があれば切り抜き範囲の全体を出し（余りはぼかした同じ写真）、無ければ服を並べた絵にする
export function LookCover({ look, children }: { look: Pick<LookSummary, "imageUrl" | "title" | "crop" | "pieces">; children?: ReactNode }) {
  return (
    <div className="look-photo">
      {look.imageUrl ? (
        <CoverImage src={look.imageUrl} crop={look.crop} alt={look.title} />
      ) : (
        <Flatlay pieces={look.pieces} title={look.title} />
      )}
      {children}
    </div>
  );
}

// アイテムの小さい画像。切り抜き範囲があれば当てる。画像が無ければ文字で示す
export function ItemThumb({ item, className = "thumb" }: { item: Pick<PieceItem, "imageUrl" | "crop">; className?: string }) {
  return (
    <div className={className}>
      {item.imageUrl ? <CroppedImage src={item.imageUrl} crop={item.crop} fit="contain" alt="" /> : <span>画像なし</span>}
    </div>
  );
}

// アイテムの名前（ブランドを太字で前に置く）
export function ItemName({ item }: { item: Pick<Item, "brand" | "name"> }) {
  return (
    <>
      {item.brand ? <b>{item.brand}</b> : null}
      {item.name}
    </>
  );
}

export const itemPlain = (item: Pick<Item, "brand" | "name">): string => [item.brand, item.name].filter(Boolean).join(" ");

export function itemSpec(item: Pick<Item, "color" | "size" | "price">): string {
  return [item.color, item.size ? `${item.size}サイズ` : null, item.price === null ? null : yen(item.price)].filter(Boolean).join("・");
}

// 書きかけを戻したときの小さな知らせ。「消す」で初めの状態に戻す
export function RestoredNote({ onReset, disabled }: { onReset: () => void; disabled?: boolean }) {
  return (
    <p className="restored-note" role="status">
      書きかけを戻した
      <button type="button" className="link quiet" onClick={onReset} disabled={disabled}>
        消す
      </button>
    </p>
  );
}

export function StatusMessage({ loading, error, onRetry }: { loading: boolean; error: string | null; onRetry: () => void }) {
  if (error) {
    return (
      <div className="empty" role="alert">
        <p>{error}</p>
        <button type="button" className="btn small" onClick={onRetry}>
          もう一度読み込む
        </button>
      </div>
    );
  }
  if (loading) return <p className="empty">読み込み中</p>;
  return null;
}

// 写真を選ぶ欄。選んだファイルの名前を横に出す
export function FilePick({
  label,
  file,
  onChange,
  disabled,
}: {
  label: string;
  file: File | null;
  onChange: (file: File | null) => void;
  disabled?: boolean;
}) {
  return (
    <div className="file-row">
      <label className={`file-pick ${disabled ? "disabled" : ""}`}>
        {label}
        <input
          type="file"
          accept="image/*"
          disabled={disabled}
          onChange={(e) => {
            onChange(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
      </label>
      {file ? (
        <>
          <span className="file-name">{file.name}</span>
          <button type="button" className="link quiet" onClick={() => onChange(null)} disabled={disabled}>
            外す
          </button>
        </>
      ) : null}
    </div>
  );
}
