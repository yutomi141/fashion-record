import type { ReactNode } from "react";
import type { Item, LookSummary } from "../../shared/domain";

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

export function LookPhoto({ look, children }: { look: Pick<LookSummary, "imageUrl" | "title">; children?: ReactNode }) {
  return (
    <div className="look-photo">
      {look.imageUrl ? <img src={look.imageUrl} alt={look.title} loading="lazy" /> : <div className="no-image">写真なし</div>}
      {children}
    </div>
  );
}

export function itemSpec(item: Pick<Item, "color" | "size" | "price">): string {
  return [item.color, item.size ? `${item.size}サイズ` : null, item.price === null ? null : yen(item.price)].filter(Boolean).join("・");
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
