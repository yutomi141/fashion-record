import { useEffect, useState } from "react";
import { DEFAULT_LOOK_FILTER, LOOK_FILTERS, LOOK_FILTER_LABEL, type LookFilter, type LookSummary, SEASONS, SEASON_LABEL, type Season } from "../../shared/domain";
import { tagKey } from "../../shared/tags";
import { GlassTabs } from "../components/liquid-glass/glass-tabs";
import { LookCover, Meter, StatusMessage } from "../components/parts";
import { api } from "../lib/api";
import { openLookWithCover } from "../lib/coverTransition";
import { useDataVersion, useLoad } from "../lib/hooks";
import { currentSeason } from "../lib/season";

type CoverView = "photo" | "items";
const VIEWS: [CoverView, string][] = [
  ["photo", "写真"],
  ["items", "アイテム"],
];
// 見出しの季節の絵（public/seasons）。今の季節の絵だけ先に読み、ほかは開いたあとに読んでおく
const seasonArtUrl = (season: Season): string => `/seasons/${season}.webp`;

const SEASON_ART_PRELOAD_DELAY_MS = 1500;

// 開いて少し待ってから、4 季節の絵をまとめて読んでおく（今の季節の分は読み込み済みなので通信しない）
function usePreloadSeasonArt(): void {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const season of SEASONS) {
        const img = new Image();
        img.src = seasonArtUrl(season);
      }
    }, SEASON_ART_PRELOAD_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
}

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
  const href = `#/look/${encodeURIComponent(look.id)}`;
  return (
    <a
      className="look-card"
      href={href}
      onClick={(event) => {
        // 新しいタブで開くなどの操作は、ブラウザに任せる
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (openLookWithCover(href, event.currentTarget.querySelector<HTMLElement>(".look-photo"))) event.preventDefault();
      }}
    >
      <LookCover look={look} view={view}>
        {rest === 0 && look.total > 0 ? <span className="complete">フルセット</span> : null}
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
  const [filter, setFilter] = useState<LookFilter>(DEFAULT_LOOK_FILTER);
  // タグの絞り込み。同じタグをもう一度押すと解除する
  const [tag, setTag] = useState<string | null>(null);
  const [view, setView] = useState<CoverView>(loadView);
  const version = useDataVersion();
  usePreloadSeasonArt();
  // 絞り込みはサーバーで行う
  const { data, error, loading, reload } = useLoad(() => api.looks(season, filter, tag), `${season}:${filter}:${tag ?? ""}:${version}`);
  const looks = data?.looks ?? [];
  const tagSelected = (label: string) => tag !== null && tagKey(tag) === tagKey(label);
  // 選んでいるタグが一覧から消えた場合（コーデを直してタグを外したときなど）も、解除できるよう末尾に残す
  const listed = data?.tags ?? [];
  const seasonTags = tag !== null && data && !listed.some((entry) => tagSelected(entry.tag)) ? [...listed, { tag, count: 0 }] : listed;

  return (
    <>
      <header className="season-head">
        {/* 季節の絵。下の端は波の形に切る。季節を替えるたびに key で入れ替えて、ふわっと出す */}
        <div className="season-art" aria-hidden="true">
          <div className="season-art-clip">
            <img key={season} src={seasonArtUrl(season)} alt="" decoding="async" />
          </div>
        </div>
        <div className="head-line">
          <div className="book">ふくログ</div>
          <a className="head-link" href="#/settings">
            設定
          </a>
        </div>
        <div className="season-big">
          <span className="kanji">{SEASON_LABEL[season]}</span>
          <span className="count">{data ? `${data.counts[season]}コーデ` : ""}</span>
        </div>
      </header>
      {/* 選んでいる季節をもう一度押しても、絞り込みを最初の状態に戻す（切り替えの部品は同じ値では知らせないため、押したことを外で拾う） */}
      <div
        className="season-tabs-wrap"
        onClick={(event) => {
          if (!(event.target instanceof Element) || !event.target.closest('[role="radio"]')) return;
          setFilter(DEFAULT_LOOK_FILTER);
          setTag(null);
        }}
      >
      <GlassTabs
        aria-label="季節"
        size="lg"
        className="season-tabs"
        highlightClassName="bg-[var(--ground)] shadow-sm"
        value={season}
        onValueChange={(s) => {
          setSeason(s);
          setFilter(DEFAULT_LOOK_FILTER);
          setTag(null);
        }}
        options={SEASONS.map((s) => ({
          value: s,
          label: (
            <>
              {SEASON_LABEL[s]}
              <small>{data?.counts[s] ?? ""}</small>
            </>
          ),
        }))}
      />
      </div>
      <div className="toolbar">
        <div className="filters">
          {LOOK_FILTERS.map((key) => (
            <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {LOOK_FILTER_LABEL[key]}
            </button>
          ))}
        </div>
        <GlassTabs
          aria-label="表紙の表示"
          size="sm"
          className="view-switch"
          highlightClassName="bg-[var(--ground)] shadow-sm"
          value={view}
          onValueChange={(key) => {
            setView(key);
            saveView(key);
          }}
          options={VIEWS.map(([key, label]) => ({ value: key, label }))}
        />
      </div>
      {seasonTags.length > 0 ? (
        <div className="tag-filters" role="group" aria-label="タグで絞り込む">
          {seasonTags.map((entry) => (
            <button
              key={tagKey(entry.tag)}
              type="button"
              aria-pressed={tagSelected(entry.tag)}
              onClick={() => setTag(tagSelected(entry.tag) ? null : entry.tag)}
            >
              {entry.tag}
              <small>{entry.count}</small>
            </button>
          ))}
        </div>
      ) : null}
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
          {data.counts[season] === 0
            ? `${SEASON_LABEL[season]}のコーデはまだ無い。下の「＋」から追加する`
            : filter !== "all" && tag === null
              ? `${SEASON_LABEL[season]}の「${LOOK_FILTER_LABEL[filter]}」のコーデはまだ無い`
              : "この条件のコーデは無い"}
          {/* 最初の絞り込みで何も出ないときに、行き止まりにしない */}
          {data.counts[season] > 0 && filter !== "all" ? (
            <button type="button" className="link empty-action" onClick={() => setFilter("all")}>
              すべてのコーデを見る
            </button>
          ) : null}
        </p>
      ) : null}
    </>
  );
}
