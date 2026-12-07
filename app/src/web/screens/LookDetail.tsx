import { CATEGORY_LABEL, SEASON_LABEL, type Slot } from "../../shared/domain";
import { LookPhoto, Meter, StatusMessage, itemSpec } from "../components/parts";
import { api } from "../lib/api";
import { useLoad } from "../lib/hooks";

function SlotRow({ slot }: { slot: Slot }) {
  const { item, substitute } = slot;
  const filled = substitute !== null || item.owned;
  return (
    <div className="item-row">
      <div className="thumb">{item.imageUrl ? <img src={item.imageUrl} alt="" loading="lazy" /> : "画像なし"}</div>
      <div>
        <div className="item-cat">{CATEGORY_LABEL[item.category]}</div>
        <div className="item-name">
          {item.brand ? <b>{item.brand}</b> : null}
          {item.name}
        </div>
        <div className="item-spec">{itemSpec(item)}</div>
        {substitute ? (
          <div className="item-spec">
            代用：{[substitute.brand, substitute.name].filter(Boolean).join(" ")}
          </div>
        ) : null}
      </div>
      <span className={`status ${filled ? "own" : ""}`}>{substitute ? "代用" : item.owned ? "所有" : "気になる"}</span>
    </div>
  );
}

export function LookDetail({ id }: { id: string }) {
  const { data: look, error, loading, reload } = useLoad(() => api.look(id), id);

  if (!look) {
    return (
      <div className="page">
        <a className="link" href="#/">
          ← 一覧へ戻る
        </a>
        <StatusMessage loading={loading} error={error} onRetry={reload} />
      </div>
    );
  }
  const rest = look.total - look.filled;
  return (
    <>
      <div className="detail-photo">
        <LookPhoto look={look} />
        <a className="back" href="#/" aria-label="一覧へ戻る">
          ←
        </a>
      </div>
      <div className="detail-body">
        <h1 className="detail-title">{look.title}</h1>
        <div className="detail-src">
          {look.sourceUrl ? (
            <a href={look.sourceUrl} target="_blank" rel="noreferrer noopener" className="link">
              {look.sourceAccount ? `@${look.sourceAccount}` : "元の投稿"} を開く
            </a>
          ) : (
            <span>{look.sourceAccount ? `@${look.sourceAccount}` : "自分で組んだコーデ"}</span>
          )}
          <span className="season-on">{look.seasons.map((s) => SEASON_LABEL[s]).join("・")}</span>
        </div>
        <div className="own-line">
          <div className="own-num">
            {look.filled}
            <span>/{look.total}</span>
          </div>
          <div className="own-text">{rest === 0 ? <b>全部揃っている</b> : <>あと<b>{rest}点</b>で揃う</>}</div>
          <Meter total={look.total} filled={look.filled} />
        </div>
        {look.slots.map((slot) => (
          <SlotRow key={slot.id} slot={slot} />
        ))}
      </div>
    </>
  );
}
