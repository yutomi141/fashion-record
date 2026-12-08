import { useEffect, useRef, useState } from "react";
import { jstDate } from "../../shared/dates";
import { DEFAULT_LOOK_FILTER, LOOK_FILTERS, LOOK_FILTER_LABEL, type LookFilter, type LookSearchResponse, type LookSummary, SEASONS, SEASON_LABEL, type Season } from "../../shared/domain";
import { tagKey } from "../../shared/tags";
import { GlassTabs } from "../components/liquid-glass/glass-tabs";
import { LookCover, Meter, StatusMessage, itemPlain } from "../components/parts";
import { SearchBox } from "../components/SearchBox";
import { api } from "../lib/api";
import { openLookWithCover } from "../lib/coverTransition";
import { shortDate } from "../lib/format";
import { type Loaded, prefetchLoad, useBusy, useChangePulse, useDataVersion, useDebounced, useLoad } from "../lib/hooks";
import { LOOK_SORTS, LOOK_SORT_LABEL, type LookSort, sortLooks, wornAgo } from "../lib/lookList";
import { isHidden, useHiddenChanges } from "../lib/pendingDelete";
import { logTodayWithUndo } from "../lib/wear";
import { currentSeason } from "../lib/season";

// 一覧の状態（季節・絞り込み・タグ・検索の言葉・流した位置）。コーデを開いて戻ったときに戻す。
// 画面を移ると一覧は作り直されるので、タブを閉じるまでの間だけ端末に残す
const LIST_STATE_KEY = "fukulog.homeList";
// 一覧で選ぶ季節。all は四季すべて（季節の切り替えの右端の「四季」）
type SeasonView = Season | "all";
const SEASON_VIEWS: readonly SeasonView[] = [...SEASONS, "all"];
const SEASON_VIEW_LABEL: Record<SeasonView, string> = { ...SEASON_LABEL, all: "四季" };

type ListState = { season: SeasonView; filter: LookFilter; tag: string | null; query: string; sort: LookSort; scrollY: number };

// コーデの検索の言葉の上限（サーバーと同じ）と、打ち終わるのを待つ時間
const SEARCH_QUERY_MAX = 40;
const SEARCH_DEBOUNCE_MS = 250;
// サーバーが一度に返す検索の結果の上限。これに届いたら「以上」と書く
const SEARCH_RESULT_CAP = 50;

function loadListState(): ListState {
  const fallback: ListState = { season: currentSeason(), filter: DEFAULT_LOOK_FILTER, tag: null, query: "", sort: "added", scrollY: 0 };
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(LIST_STATE_KEY) ?? "null");
    if (!raw || typeof raw !== "object") return fallback;
    const saved = raw as Partial<Record<keyof ListState, unknown>>;
    return {
      season: SEASON_VIEWS.find((s) => s === saved.season) ?? fallback.season,
      filter: LOOK_FILTERS.find((f) => f === saved.filter) ?? fallback.filter,
      tag: typeof saved.tag === "string" ? saved.tag : null,
      query: typeof saved.query === "string" ? saved.query.slice(0, SEARCH_QUERY_MAX) : "",
      sort: LOOK_SORTS.find((s) => s === saved.sort) ?? fallback.sort,
      scrollY: typeof saved.scrollY === "number" && saved.scrollY > 0 ? saved.scrollY : 0,
    };
  } catch {
    return fallback;
  }
}

function saveListState(state: ListState): void {
  try {
    sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify(state));
  } catch {
    // 残せない端末では、戻ったときに最初の状態になるだけ
  }
}

// 一覧に出しているコーデの並び。詳細で左右に払ったときに、前後のコーデを決めるのに使う（LookDetail.tsx）
export const LOOK_ORDER_KEY = "fukulog.lookOrder";

function saveLookOrder(ids: string[]): void {
  try {
    sessionStorage.setItem(LOOK_ORDER_KEY, JSON.stringify(ids));
  } catch {
    // 残せない端末では、詳細で払っても移らないだけ
  }
}

// 詳細の読み込みの覚えの名前（LookDetail.tsx と合わせる）
export const lookCacheKey = (id: string): string => `look:${id}`;

// 「着た」を押したときにボタンを弾ませる長さ（styles.css の .card-wear.pop と合わせる）
const CARD_WEAR_POP_MS = 500;

// 一覧の画面（#/）を出しているか。コーデへ移った直後の scroll（上へ戻す動き）を、一覧の位置として残さないために見る
const onHomeRoute = (): boolean => ["", "#", "#/"].includes(location.hash);

// あと 1 点のコーデで、足りない枠のアイテム（所有でなく、代用も「手持ちのどれか」も無い枠）。ブランドを前に置く
function missingPiece(look: LookSummary): string | null {
  if (look.total - look.filled !== 1) return null;
  const piece = look.pieces.find((p) => !p.item.owned && p.substitute === null && !p.anyOwned);
  return piece ? itemPlain(piece.item) : null;
}

// 見出しの季節の絵（public/seasons）。今の季節の絵だけ先に読み、ほかは開いたあとに読んでおく
// 四季すべてのときは、今の季節の絵を出す
const seasonArtUrl = (season: SeasonView): string => `/seasons/${season === "all" ? currentSeason() : season}.webp`;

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

// 表紙は、投稿の写真があれば写真、無ければ（自分で組んだコーデ）服を並べた絵。
// 表紙の右上の「着た」で、詳細を開かずに今日着たと記録できる（カードのリンクとは別のボタン）
function LookCard({ look }: { look: LookSummary }) {
  const rest = look.total - look.filled;
  const missing = missingPiece(look);
  const href = `#/look/${encodeURIComponent(look.id)}`;
  const todayJst = jstDate(new Date());
  const wornToday = look.lastWornOn === todayJst;
  const { busy, run } = useBusy();
  const [wearTick, setWearTick] = useState(0);
  const pop = useChangePulse(wearTick, CARD_WEAR_POP_MS);
  const logWear = () =>
    void run(async () => {
      setWearTick((n) => n + 1);
      await logTodayWithUndo(look.id);
    }, "記録できなかった");
  return (
    <div className="look-card-wrap">
      <a
        className="look-card"
        href={href}
        // 押し始めたら詳細を読んでおく（開いたときにすぐ出る）
        onPointerDown={() => prefetchLoad(lookCacheKey(look.id), () => api.look(look.id))}
        onClick={(event) => {
          // 新しいタブで開くなどの操作は、ブラウザに任せる
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (openLookWithCover(href, event.currentTarget.querySelector<HTMLElement>(".look-photo"))) event.preventDefault();
        }}
      >
        <LookCover look={look}>
          {rest === 0 && look.total > 0 ? <span className="complete">フルセット</span> : null}
        </LookCover>
        <div className="look-title">{look.title}</div>
        {missing ? <div className="look-missing">あと 1 点：{missing}</div> : null}
        <div className="look-sub">
          <Meter total={look.total} filled={look.filled} />
          <span>
            {look.filled}/{look.total}
          </span>
          {rest > 0 && look.filled > 0 && !missing ? <span>あと{rest}点</span> : null}
        </div>
        <div className={`look-worn ${wornToday ? "today" : ""}`}>{wornAgo(look.lastWornOn, todayJst, shortDate)}</div>
      </a>
      <button
        type="button"
        className={`card-wear ${wornToday ? "done" : ""} ${pop ? "pop" : ""}`}
        onClick={logWear}
        disabled={busy}
        aria-label={wornToday ? `「${look.title}」は今日着たと記録してある` : `「${look.title}」を今日着たと記録する`}
      >
        {wornToday ? "着た ✓" : "着た"}
      </button>
    </div>
  );
}

// 季節をまたいでコーデを探した結果
function SearchResults({ query, result, sort }: { query: string; result: Loaded<LookSearchResponse | null>; sort: LookSort }) {
  const { data, error, loading, reload } = result;
  const looks = sortLooks((data?.looks ?? []).filter((look) => !isHidden(look.id)), sort);
  useEffect(() => saveLookOrder(looks.map((look) => look.id)));
  return (
    <>
      <p className="search-count" role="status">
        {data ? `「${query}」${looks.length >= SEARCH_RESULT_CAP ? `${SEARCH_RESULT_CAP} 件以上` : `${looks.length} 件`}` : loading ? "探している" : ""}
      </p>
      <StatusMessage loading={false} error={error} onRetry={reload} />
      {data && looks.length > 0 ? (
        <section className={`looks ${loading ? "refreshing" : ""}`}>
          {looks.map((look) => (
            <LookCard key={look.id} look={look} />
          ))}
        </section>
      ) : null}
      {data && looks.length === 0 && !loading ? <p className="empty">見つからない</p> : null}
    </>
  );
}

export function Home() {
  // 開いたときに、前に見ていた一覧の状態を戻す
  const [initial] = useState(loadListState);
  const [season, setSeason] = useState<SeasonView>(initial.season);
  const [filter, setFilter] = useState<LookFilter>(initial.filter);
  // タグの絞り込み。同じタグをもう一度押すと解除する
  const [tag, setTag] = useState<string | null>(initial.tag);
  // 季節をまたぐ検索の言葉。入っているあいだは、季節の一覧の代わりに検索の結果を出す
  const [query, setQuery] = useState(initial.query);
  // 並び（登録順・着てない順）。季節を替えても保つ
  const [sort, setSort] = useState<LookSort>(initial.sort);
  // 消して取り消しを待っているコーデを隠すため、隠す ID が変わったら描き直す
  useHiddenChanges();
  const searchQuery = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const searching = query.trim() !== "";
  const version = useDataVersion();
  usePreloadSeasonArt();
  // 絞り込みはサーバーで行う
  const listKey = `${season}:${filter}:${tag ?? ""}`;
  const { data, error, loading, reload } = useLoad(() => api.looks(season === "all" ? null : season, filter, tag), `${listKey}:${version}`, `looks:${listKey}`);
  // 検索はサーバーで行う（打ち終わるのを待ってから送る）
  const search = useLoad(() => (searchQuery ? api.searchLooks(searchQuery) : Promise.resolve(null)), `search:${searchQuery}:${version}`, `search:${searchQuery}`);

  // 流した位置を覚える。戻すのは、一覧のデータが届いて高さが決まってから 1 回だけ
  const scrollRef = useRef(initial.scrollY);
  const pendingScroll = useRef<number | null>(initial.scrollY > 0 ? initial.scrollY : null);
  const stateRef = useRef({ season, filter, tag, query, sort });
  stateRef.current = { season, filter, tag, query, sort };
  useEffect(() => saveListState({ season, filter, tag, query, sort, scrollY: scrollRef.current }), [season, filter, tag, query, sort]);
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (!onHomeRoute() || pendingScroll.current !== null) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        scrollRef.current = window.scrollY;
        saveListState({ ...stateRef.current, scrollY: scrollRef.current });
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);
  // 読み込めなかったときも待つのをやめる（流した位置を覚え直せるように）
  const listReady = searching ? search.data !== null || search.error !== null : data !== null || error !== null;
  useEffect(() => {
    const target = pendingScroll.current;
    if (target === null || !listReady) return;
    // 描き終わってから戻す（検索の結果は、届くまで少し待つ）
    const frame = requestAnimationFrame(() => {
      pendingScroll.current = null;
      window.scrollTo(0, target);
    });
    return () => cancelAnimationFrame(frame);
  }, [listReady]);

  // 季節ごとの数。四季すべては、季節をまたいだ数（重ならないよう数える）
  const seasonCount = (s: SeasonView): number => (!data ? 0 : s === "all" ? data.total : data.counts[s]);
  const changeSeason = (s: SeasonView) => {
    setSeason(s);
    setFilter(DEFAULT_LOOK_FILTER);
    setTag(null);
    setQuery("");
  };
  const looks = sortLooks((data?.looks ?? []).filter((look) => !isHidden(look.id)), sort);
  // 一覧の並びを残す（検索中は検索の結果の並びを SearchResults が残す）
  useEffect(() => {
    if (!searching) saveLookOrder(looks.map((look) => look.id));
  });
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
            <img key={seasonArtUrl(season)} src={seasonArtUrl(season)} alt="" decoding="async" />
          </div>
        </div>
        <div className="head-line">
          <div className="book">ふくログ</div>
          <a className="head-link" href="#/settings">
            設定
          </a>
        </div>
        <div className="season-big">
          <span className="kanji">{SEASON_VIEW_LABEL[season]}</span>
          <span className="count">{data ? `${seasonCount(season)}コーデ` : ""}</span>
          {/* 季節をまたいだ一覧への入口。季節の切り替えとは別の軸なので、切り替えには混ぜず、見出しの件数の横に控えめに置く */}
          {season === "all" ? null : (
            <button type="button" className="all-seasons" onClick={() => changeSeason("all")}>
              四季すべて ›
            </button>
          )}
        </div>
      </header>
      {/* 選んでいる季節をもう一度押しても、絞り込みを最初の状態に戻す（切り替えの部品は同じ値では知らせないため、押したことを外で拾う） */}
      <div
        className="season-tabs-wrap"
        onClick={(event) => {
          if (!(event.target instanceof Element) || !event.target.closest('[role="radio"]')) return;
          setFilter(DEFAULT_LOOK_FILTER);
          setTag(null);
          setQuery("");
        }}
      >
      <GlassTabs
        aria-label="季節"
        size="lg"
        className="season-tabs"
        highlightClassName="bg-[var(--ground)] shadow-sm"
        // 四季すべてを見ているあいだは、どの季節も選ばない（押すとその季節に戻る）
        value={season === "all" ? null : season}
        onValueChange={changeSeason}
        options={SEASONS.map((s) => ({
          value: s,
          label: (
            <>
              {SEASON_LABEL[s]}
              <small>{data ? seasonCount(s) : ""}</small>
            </>
          ),
        }))}
      />
      </div>
      {/* 検索の言葉があるあいだは絞り込みを隠し、検索の欄を横いっぱいにする */}
      <div className={`toolbar home-toolbar ${searching ? "searching" : ""}`}>
        {searching ? null : (
          <div className="filters">
            {LOOK_FILTERS.map((key) => (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {LOOK_FILTER_LABEL[key]}
              </button>
            ))}
          </div>
        )}
        <SearchBox value={query} onChange={setQuery} label="コーデを探す（季節をまたぐ）" placeholder="探す" maxLength={SEARCH_QUERY_MAX} className="home-search" />
      </div>
      <div className="sort-line" role="group" aria-label="並び">
        {LOOK_SORTS.map((key) => (
          <button key={key} type="button" aria-pressed={sort === key} onClick={() => setSort(key)}>
            {LOOK_SORT_LABEL[key]}
          </button>
        ))}
      </div>
      {searching ? (
        searchQuery !== "" ? (
          <SearchResults query={searchQuery} result={search} sort={sort} />
        ) : (
          <p className="search-count">探している</p>
        )
      ) : (
        seasonList()
      )}
    </>
  );

  // 季節の一覧（タグの絞り込み・コーデの並び・空のときの案内）
  function seasonList() {
    return (
      <>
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
            <LookCard key={look.id} look={look} />
          ))}
        </section>
      ) : null}
      {data && looks.length === 0 && !loading ? (
        <p className="empty">
          {seasonCount(season) === 0
            ? `${season === "all" ? "" : `${SEASON_LABEL[season]}の`}コーデはまだ無い。「＋」から追加する`
            : filter !== "all" && tag === null
              ? `${SEASON_VIEW_LABEL[season]}の「${LOOK_FILTER_LABEL[filter]}」のコーデはまだ無い`
              : "この条件のコーデは無い"}
          {/* 最初の絞り込みで何も出ないときに、行き止まりにしない */}
          {seasonCount(season) > 0 && filter !== "all" ? (
            <button type="button" className="link empty-action" onClick={() => setFilter("all")}>
              すべてのコーデを見る
            </button>
          ) : null}
        </p>
      ) : null}
      </>
    );
  }
}
