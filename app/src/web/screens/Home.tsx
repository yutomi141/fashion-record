import { useState } from "react";
import { LOOK_FILTERS, LOOK_FILTER_LABEL, type LookFilter, type LookSummary, SEASONS, SEASON_LABEL, type Season } from "../../shared/domain";
import { LookCover, Meter, StatusMessage } from "../components/parts";
import { api } from "../lib/api";
import { useDataVersion, useLoad } from "../lib/hooks";
import { currentSeason } from "../lib/season";

type CoverView = "photo" | "items";
const VIEWS: [CoverView, string][] = [
  ["photo", "写真"],
  ["items", "アイテム"],
];
// 表示の切り替えは端末に覚えておく（覚えられなくても動く）
const VIEW_STORAGE_KEY = "fukulog.coverView";

function loadView(): CoverView {
  try {
    return localStorage.getItem(VIEW_STORAGE_KEY) === "items" ? "items" : "photo";
  } catch {
    return "photo";
  }
}
function saveView(view: CoverView): void {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // 保存できない端末では、開いているあいだだけ覚える
  }
}

function LookCard({ look, view }: { look: LookSummary; view: CoverView }) {
  const rest = look.total - look.filled;
  return (
    <a className="look-card" href={`#/look/${encodeURIComponent(look.id)}`}>
      <LookCover look={look} view={view}>
        {rest === 0 && look.total > 0 ? <span className="complete">揃った</span> : null}
      </LookCover>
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
  const [filter, setFilter] = useState<LookFilter>("all");
  const [view, setView] = useState<CoverView>(loadView);
  const version = useDataVersion();
  // 絞り込みはサーバーで行う
  const { data, error, loading, reload } = useLoad(() => api.looks(season, filter), `${season}:${filter}:${version}`);
  const looks = data?.looks ?? [];

  return (
    <>
      <header className="season-head">
        <div className="book">ふくログ</div>
        <div className="season-big">
          <span className="kanji">{SEASON_LABEL[season]}</span>
          <span className="count">{data ? `${data.counts[season]}コーデ` : ""}</span>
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
          {LOOK_FILTERS.map((key) => (
            <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {LOOK_FILTER_LABEL[key]}
            </button>
          ))}
        </div>
        <div className="view-switch" role="group" aria-label="表紙の表示">
          {VIEWS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={view === key}
              onClick={() => {
                setView(key);
                saveView(key);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {data && looks.length > 0 ? (
        <section className={`looks ${loading ? "refreshing" : ""}`}>
          {looks.map((look) => (
            <LookCard key={look.id} look={look} view={view} />
          ))}
        </section>
      ) : null}
      {data && looks.length === 0 && !loading ? (
        <p className="empty">
          {data.counts[season] === 0 ? `${SEASON_LABEL[season]}のコーデはまだ無い。下の「＋」から追加する` : "この条件のコーデは無い"}
        </p>
      ) : null}
    </>
  );
}
