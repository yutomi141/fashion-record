import { useState } from "react";
import { CATEGORIES, CATEGORY_LABEL, type Category, DEFAULT_OWNERSHIP_FILTER, type ItemSummary, OWNERSHIP_FILTERS, OWNERSHIP_FILTER_LABEL, type OwnershipFilter } from "../../shared/domain";
import { GlassTabs } from "../components/liquid-glass/glass-tabs";
import { ItemThumb, StatusMessage } from "../components/parts";
import { Sheet } from "../components/Sheet";
import { api } from "../lib/api";
import { useDataVersion, useLoad } from "../lib/hooks";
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

function Closet({ items, onOpen }: { items: ItemSummary[]; onOpen: (id: string) => void }) {
  return (
    <div className="closet">
      {items.map((item) => (
        <button type="button" key={item.id} onClick={() => onOpen(item.id)}>
          <ItemThumb item={item} />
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

  const all = data?.items ?? [];
  const ownedCount = all.filter((item) => item.owned).length;
  const shown = all.filter((item) => matches(item, filter));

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
        <button type="button" className="btn small primary" onClick={() => setAdding(true)}>
          ＋ 追加
        </button>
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
      </div>
      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {data && all.length === 0 ? <p className="empty">アイテムはまだ無い。「＋ 追加」から登録する</p> : null}
      {data && all.length > 0 && shown.length === 0 ? (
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
        const isOpen = !closed.includes(category);
        return (
          <section className="cat-block" key={category}>
            <button type="button" className="cat-head" aria-expanded={isOpen} onClick={() => toggle(category)}>
              <h2>{CATEGORY_LABEL[category]}</h2>
              <em>{list.length}</em>
              <span className="cat-toggle">{isOpen ? "閉じる" : "開く"}</span>
            </button>
            {isOpen ? (
              category === "acc" ? (
                bySubcategory(list).map(([sub, items]) => (
                  <div key={sub}>
                    <h3 className="sub-head">
                      {sub}
                      <em>{items.length}</em>
                    </h3>
                    <Closet items={items} onOpen={setOpenItem} />
                  </div>
                ))
              ) : (
                <Closet items={list} onOpen={setOpenItem} />
              )
            ) : null}
          </section>
        );
      })}

      <ItemSheet itemId={openItem} onClose={() => setOpenItem(null)} />
      <Sheet open={adding} onClose={() => setAdding(false)} label="アイテムを追加">
        <ItemForm mode={{ kind: "create" }} onCancel={() => setAdding(false)} onDone={() => setAdding(false)} />
      </Sheet>
    </>
  );
}
