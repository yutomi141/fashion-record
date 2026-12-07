import { useState } from "react";
import { CATEGORIES, CATEGORY_LABEL, type Category, DEFAULT_OWNERSHIP_FILTER, type ItemSummary, OWNERSHIP_FILTERS, OWNERSHIP_FILTER_LABEL, type OwnershipFilter } from "../../shared/domain";
import { GlassTabs } from "../components/liquid-glass/glass-tabs";
import { ItemThumb, StatusMessage } from "../components/parts";
import { SearchBox } from "../components/SearchBox";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { notifyDataChanged, showToast, useBusy, useDataVersion, useLoad } from "../lib/hooks";
import { matchItem } from "../lib/itemSearch";
import { ItemForm } from "./ItemForm";
import { ItemSheet } from "./ItemSheet";

// 閉じた節は端末に覚えておく（覚えられなくても動く）
const CLOSED_STORAGE_KEY = "fukulog.closedCategories";
// アクセサリーで細目の無いものの小見出し
const NO_SUBCATEGORY = "細目なし";

function loadClosed(): Category[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(CLOSED_STORAGE_KEY) ?? "[]");
    return Array.isArray(raw) ? CATEGORIES.filter((c) => raw.includes(c)) : [];
  } catch {
    return [];
  }
}
function saveClosed(closed: Category[]): void {
  try {
    localStorage.setItem(CLOSED_STORAGE_KEY, JSON.stringify(closed));
  } catch {
    // 保存できない端末では、開いているあいだだけ覚える
  }
}

const matches = (item: ItemSummary, filter: OwnershipFilter) => filter === "all" || (filter === "owned") === item.owned;

// アクセサリーを細目ごとに分ける。細目は名前の順、細目なしは最後
function bySubcategory(items: ItemSummary[]): [string, ItemSummary[]][] {
  const groups = new Map<string, ItemSummary[]>();
  for (const item of items) {
    const key = item.subcategory?.trim() || NO_SUBCATEGORY;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === NO_SUBCATEGORY ? 1 : b === NO_SUBCATEGORY ? -1 : a.localeCompare(b, "ja")));
}

// selected が渡されているときは選ぶ状態。押すと開く代わりに、選ぶ・選ばないを切り替える
function Closet({ items, onOpen, selected }: { items: ItemSummary[]; onOpen: (id: string) => void; selected: Set<string> | null }) {
  return (
    <div className={`closet ${selected ? "selecting" : ""}`}>
      {items.map((item) => (
        <button type="button" key={item.id} onClick={() => onOpen(item.id)} aria-pressed={selected ? selected.has(item.id) : undefined}>
          <div className="thumb-wrap">
            <ItemThumb item={item} />
            {selected ? <span className="check" aria-hidden="true" /> : null}
          </div>
          <div className="br">{item.brand ?? ""}</div>
          <div className="nm">{item.name}</div>
          <div className="use">
            {item.owned ? <b>所有</b> : null}
            {item.lookCount}コーデ
          </div>
        </button>
      ))}
    </div>
  );
}

export function Items() {
  const version = useDataVersion();
  // 件数（所有／気になる）を出すため全件を読み、絞り込みは画面で行う
  const { data, error, loading, reload } = useLoad(() => api.items(), `items:${version}`);
  const [filter, setFilter] = useState<OwnershipFilter>(DEFAULT_OWNERSHIP_FILTER);
  const [closed, setClosed] = useState<Category[]>(loadClosed);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // 複数選んで削除する状態。null なら普段の一覧
  const [selected, setSelected] = useState<Set<string> | null>(null);
  // 言葉での絞り込み（ブランド・名前・色・細目・メモ）。所有の絞り込みと重ねて効く
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const { busy, run } = useBusy();

  const all = data?.items ?? [];
  const ownedCount = all.filter((item) => item.owned).length;
  const shown = all.filter((item) => matches(item, filter) && matchItem(item, query));

  const pick = (id: string) => {
    if (!selected) {
      setOpenItem(id);
      return;
    }
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  // 1 件ずつ削除する。コーデが空になるなどで断られたものは残し、理由をまとめて出す
  const removeSelected = () => {
    if (!selected || selected.size === 0) return;
    const targets = all.filter((item) => selected.has(item.id));
    const used = targets.filter((item) => item.lookCount > 0).length;
    const note = used > 0 ? `${used} 件はコーデで使っている。代用の無い枠はコーデから外れ、代用のある枠は代用をお手本にして残る。` : "";
    if (!window.confirm(`選んだ ${targets.length} 件を削除する。${note}元に戻せない。よい？`)) return;
    void run(async () => {
      const failed: string[] = [];
      const failedIds = new Set<string>();
      let removed = 0;
      for (const item of targets) {
        try {
          await api.deleteItem(item.id);
          removed += 1;
        } catch (e) {
          failedIds.add(item.id);
          failed.push(`「${item.name}」${e instanceof Error ? `：${e.message}` : ""}`);
        }
      }
      notifyDataChanged();
      if (failed.length === 0) {
        showToast(`${removed} 件削除した`);
        setSelected(null);
        return;
      }
      // 断られたものだけを選んだまま残す
      setSelected(failedIds);
      window.alert(`${removed} 件削除した。次の ${failed.length} 件は削除できなかった。\n${failed.join("\n")}`);
    });
  };

  const toggle = (category: Category) => {
    const next = closed.includes(category) ? closed.filter((c) => c !== category) : [...closed, category];
    setClosed(next);
    saveClosed(next);
  };

  return (
    <>
      <header className="page-head">
        <h1>アイテム</h1>
        {data ? (
          <div className="tally">
            所有 {ownedCount}／気になる {all.length - ownedCount}
          </div>
        ) : null}
        {all.length > 0 ? (
          <button type="button" className="btn small" onClick={() => setSelected(selected ? null : new Set())} disabled={busy}>
            {selected ? "やめる" : "選ぶ"}
          </button>
        ) : null}
        {selected ? null : (
          <button type="button" className="btn small primary" onClick={() => setAdding(true)}>
            ＋ 追加
          </button>
        )}
      </header>
      <div className="toolbar">
        <GlassTabs
          aria-label="所有で絞り込む"
          size="sm"
          highlightClassName="bg-[var(--ground)] shadow-sm"
          value={filter}
          onValueChange={setFilter}
          options={OWNERSHIP_FILTERS.map((key) => ({ value: key, label: OWNERSHIP_FILTER_LABEL[key] }))}
        />
        {all.length > 0 ? <SearchBox value={query} onChange={setQuery} label="アイテムを探す" placeholder="探す" className="items-search" /> : null}
      </div>
      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {data && all.length === 0 ? <p className="empty">アイテムはまだ無い。「＋ 追加」から登録する</p> : null}
      {data && all.length > 0 && shown.length === 0 && searching ? (
        <p className="empty">
          見つからない
          {filter !== "all" && all.some((item) => matchItem(item, query)) ? (
            <button type="button" className="link empty-action" onClick={() => setFilter("all")}>
              「すべて」から探す
            </button>
          ) : null}
        </p>
      ) : null}
      {data && all.length > 0 && shown.length === 0 && !searching ? (
        <p className="empty">
          「{OWNERSHIP_FILTER_LABEL[filter]}」のアイテムはまだ無い
          {/* 最初の絞り込みで何も出ないときに、行き止まりにしない */}
          <button type="button" className="link empty-action" onClick={() => setFilter("all")}>
            すべてのアイテムを見る
          </button>
        </p>
      ) : null}
      {CATEGORIES.map((category) => {
        const list = shown.filter((item) => item.category === category);
        if (list.length === 0) return null;
        // 探しているあいだは、閉じた節も開いて見せる（閉じた状態の覚えは変えない）
        const isOpen = searching || !closed.includes(category);
        return (
          <section className="cat-block" key={category}>
            <button type="button" className="cat-head" aria-expanded={isOpen} onClick={() => toggle(category)} disabled={searching}>
              <h2>{CATEGORY_LABEL[category]}</h2>
              <em>{list.length}</em>
              {searching ? null : <span className="cat-toggle">{isOpen ? "閉じる" : "開く"}</span>}
            </button>
            {isOpen ? (
              category === "acc" ? (
                bySubcategory(list).map(([sub, items]) => (
                  <div key={sub}>
                    <h3 className="sub-head">
                      {sub}
                      <em>{items.length}</em>
                    </h3>
                    <Closet items={items} onOpen={pick} selected={selected} />
                  </div>
                ))
              ) : (
                <Closet items={list} onOpen={pick} selected={selected} />
              )
            ) : null}
          </section>
        );
      })}

      {selected ? (
        <div className="select-bar" role="toolbar" aria-label="選んだアイテム">
          <span>{selected.size} 件を選んでいる</span>
          <button type="button" className="btn danger-solid" onClick={removeSelected} disabled={busy || selected.size === 0}>
            {busy ? "削除しています" : "削除"}
          </button>
        </div>
      ) : null}
      <ItemSheet itemId={openItem} onClose={() => setOpenItem(null)} />
      <Sheet open={adding} onClose={() => setAdding(false)} label="アイテムを追加">
        <ItemForm mode={{ kind: "create" }} onCancel={() => setAdding(false)} onDone={() => setAdding(false)} />
      </Sheet>
    </>
  );
}
