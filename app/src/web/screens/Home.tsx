import { useState } from "react";
import { type LookSummary, SEASONS, SEASON_LABEL, type Season } from "../../shared/domain";
import { LookPhoto, Meter, StatusMessage } from "../components/parts";
import { api } from "../lib/api";
import { useLoad } from "../lib/hooks";

// 月（0 始まり）→ 季節。3〜5 月が春、6〜8 月が夏、9〜11 月が秋、12〜2 月が冬
const MONTH_TO_SEASON: Season[] = ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"];
const currentSeason = (): Season => MONTH_TO_SEASON[new Date().getMonth()] ?? "spring";

type Filter = "all" | "done" | "one";
const FILTERS: [Filter, string][] = [
  ["all", "すべて"],
  ["done", "揃った"],
  ["one", "あと1点"],
];

function matches(look: LookSummary, filter: Filter): boolean {
  const rest = look.total - look.filled;
  if (filter === "done") return rest === 0;
  if (filter === "one") return rest === 1;
  return true;
}

function LookCard({ look }: { look: LookSummary }) {
  const rest = look.total - look.filled;
  return (
    <a className="look-card" href={`#/look/${encodeURIComponent(look.id)}`}>
      <LookPhoto look={look}>{rest === 0 && look.total > 0 ? <span className="complete">揃った</span> : null}</LookPhoto>
      <div className="look-title">{look.title}</div>
      <div className="look-sub">
        <Meter total={look.total} filled={look.filled} />
        <span>
          {look.filled}/{look.total}
        </span>
        {rest > 0 && look.filled > 0 ? <span>あと{rest}点</span> : null}
      </div>
    </a>
  );
}

export function Home() {
  const [season, setSeason] = useState<Season>(currentSeason);
  const [filter, setFilter] = useState<Filter>("all");
  const { data, error, loading, reload } = useLoad(() => api.looks(season), season);
  const shown = data?.looks.filter((look) => matches(look, filter)) ?? [];

  return (
    <>
      <header className="season-head">
        <div className="book">ふくログ</div>
        <div className="season-big">
          <span className="kanji">{SEASON_LABEL[season]}</span>
          <span className="count">{data ? `${data.looks.length}コーデ` : ""}</span>
        </div>
      </header>
      <div className="season-tabs" role="tablist">
        {SEASONS.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={s === season}
            onClick={() => {
              setSeason(s);
              setFilter("all");
            }}
          >
            {SEASON_LABEL[s]}
            <small>{data?.counts[s] ?? ""}</small>
          </button>
        ))}
      </div>
      <div className="toolbar">
        <div className="filters">
          {FILTERS.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {data && shown.length > 0 ? (
        <section className="looks">
          {shown.map((look) => (
            <LookCard key={look.id} look={look} />
          ))}
        </section>
      ) : null}
      {data && shown.length === 0 ? (
        <p className="empty">
          {data.looks.length === 0 ? `${SEASON_LABEL[season]}のコーデはまだ無い。「未整理」からスクショを追加する` : "この条件のコーデは無い"}
        </p>
      ) : null}
    </>
  );
}
