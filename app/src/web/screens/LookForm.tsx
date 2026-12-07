import { type FormEvent, useState } from "react";
import { CATEGORIES, CATEGORY_LABEL, type ItemSummary, LIMITS, type LookDetail, SEASONS, SEASON_LABEL, type Season } from "../../shared/domain";
import { GarmentShape } from "../components/GarmentShape";
import { FilePick, ItemThumb, RestoredNote, StatusMessage, itemPlain } from "../components/parts";
import { SearchBox } from "../components/SearchBox";
import { TagEditor } from "../components/TagEditor";
import { api, errorText } from "../lib/api";
import { mergeSameShape, notifyDataChanged, showToast, useBusy, useLoad, usePersistentForm } from "../lib/hooks";
import { matchItem } from "../lib/itemSearch";
import { resizeImage } from "../lib/resizeImage";
import { ItemForm } from "./ItemForm";

// base は「これを元に組む」の元のコーデ（アイテムを選んだ状態・季節を写して開く。名前は空のまま）
export type LookBase = { lookId: string; title: string; itemIds: string[]; seasons: Season[] };
export type LookFormMode = { kind: "create"; season: Season; base?: LookBase } | { kind: "edit"; look: LookDetail };

// 書きかけとして端末に残す欄（写真・出どころ・メモは残さない）
type LookFields = { title: string; seasons: Season[]; selected: string[]; tags: string[] };

function initialFields(mode: LookFormMode): LookFields {
  if (mode.kind === "edit") {
    const { look } = mode;
    return { title: look.title, seasons: look.seasons, selected: look.slots.map((slot) => slot.item.id), tags: look.tags };
  }
  return { title: "", seasons: mode.base?.seasons ?? [mode.season], selected: mode.base?.itemIds ?? [], tags: [] };
}

// 残っていた書きかけの季節・アイテム・タグが、文字の並びであるものだけ使う
function sanitizeFields(raw: unknown, initial: LookFields): LookFields | null {
  const merged = mergeSameShape(raw, initial);
  if (!merged) return null;
  const strings = (list: unknown[]) => list.filter((value): value is string => typeof value === "string");
  return {
    title: merged.title,
    seasons: SEASONS.filter((season) => (merged.seasons as unknown[]).includes(season)),
    selected: strings(merged.selected),
    tags: strings(merged.tags),
  };
}

const formKey = (mode: LookFormMode): string | null => {
  if (mode.kind === "edit") return null;
  return mode.base ? `look:from:${mode.base.lookId}` : "look:create";
};

const categoryRank = (item: ItemSummary) => CATEGORIES.indexOf(item.category);

// 選べるアイテムの並び: 選んだもの → 所有 → 気になる。その中は種類の順
function sortForChoice(items: ItemSummary[], selected: string[]): ItemSummary[] {
  const rank = (item: ItemSummary) => (selected.includes(item.id) ? 0 : item.owned ? 1 : 2);
  return [...items].sort((a, b) => rank(a) - rank(b) || categoryRank(a) - categoryRank(b));
}

// 「自分で組む」コーデの作成と、コーデの編集（名前・季節・出どころ・着方のメモ・アイテムの入れ替え）。
// 作るときは、書きかけを端末に残す
export function LookForm({ mode, onDone, onCancel }: { mode: LookFormMode; onDone: (id: string) => void; onCancel: () => void }) {
  const editing = mode.kind === "edit" ? mode.look : null;
  const base = mode.kind === "create" ? mode.base : undefined;
  const form = usePersistentForm(formKey(mode), initialFields(mode), sanitizeFields);
  const { title, seasons, selected, tags } = form.value;
  const setTags = (next: string[]) => form.patch({ tags: next });
  const setSelected = (update: (list: string[]) => string[]) => form.setValue((prev) => ({ ...prev, selected: update(prev.selected) }));
  const [account, setAccount] = useState(editing?.sourceAccount ?? "");
  const [sourceUrl, setSourceUrl] = useState(editing?.sourceUrl ?? "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [query, setQuery] = useState("");
  // 並び替えは開いたときの選択だけで決め、選ぶたびに行が動かないようにする
  const [initialSelected] = useState(selected);
  const [photo, setPhoto] = useState<File | null>(null);
  const [addingItem, setAddingItem] = useState(false);
  const [itemsVersion, setItemsVersion] = useState(0);
  const items = useLoad(() => api.items(), `look-form-items-${itemsVersion}`);
  const { busy, error, setError, run } = useBusy();

  const toggleSeason = (season: Season) =>
    form.setValue((prev) => ({ ...prev, seasons: prev.seasons.includes(season) ? prev.seasons.filter((s) => s !== season) : [...prev.seasons, season] }));
  const toggleItem = (id: string) => setSelected((list) => (list.includes(id) ? list.filter((i) => i !== id) : [...list, id]));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return setError("名前を入れる");
    if (seasons.length === 0) return setError("季節を 1 つ以上選ぶ");
    if (selected.length === 0) return setError("アイテムを 1 つ以上選ぶ");
    if (selected.length > LIMITS.itemsPerLook) return setError(`アイテムは ${LIMITS.itemsPerLook} 点までにする`);
    const url = sourceUrl.trim();
    if (url && !/^https?:\/\//.test(url)) return setError("URL は http:// か https:// で始める");
    if (note.trim().length > LIMITS.note) return setError(`着方のメモは ${LIMITS.note} 文字までにする`);

    await run(async () => {
      if (editing) {
        await api.updateLook(editing.id, {
          title: title.trim(),
          seasons,
          sourceAccount: account.trim().replace(/^@/, "") || null,
          sourceUrl: url || null,
          itemIds: selected,
          tags,
          note: note.trim() || null,
        });
        notifyDataChanged();
        showToast("コーデを直した");
        onDone(editing.id);
        return;
      }
      // 新しく組むときは、種類の順（アウター → トップス → …）に枠を並べる
      const byId = new Map((items.data?.items ?? []).map((item) => [item.id, item]));
      const itemIds = [...selected].sort((a, b) => {
        const ia = byId.get(a);
        const ib = byId.get(b);
        return (ia ? categoryRank(ia) : 0) - (ib ? categoryRank(ib) : 0);
      });
      const image = photo ? await resizeImage(photo) : null;
      const { id } = await api.createLook({ title: title.trim(), seasons, itemIds, tags });
      form.clear();
      let message = "コーデを登録した";
      if (image) {
        try {
          await api.setLookImage(id, image.blob);
        } catch (e) {
          message = `コーデを登録した。写真は保存できなかった（${errorText(e, "通信に失敗した")}）`;
        }
      }
      notifyDataChanged();
      showToast(message);
      onDone(id);
    }, "保存できなかった");
  }

  if (addingItem) {
    return (
      <ItemForm
        mode={{ kind: "create", owned: true }}
        onCancel={() => setAddingItem(false)}
        onDone={(id) => {
          setSelected((list) => [...list, id]);
          setItemsVersion((n) => n + 1);
          setAddingItem(false);
        }}
      />
    );
  }

  const allChoices = sortForChoice(items.data?.items ?? [], initialSelected);
  const choices = allChoices.filter((item) => matchItem(item, query));
  return (
    <form onSubmit={submit} noValidate>
      <h2>{editing ? "コーデを直す" : "自分で組む"}</h2>
      {form.restored ? <RestoredNote onReset={form.reset} disabled={busy} /> : null}
      {editing ? null : base ? (
        <p className="lead">「{base.title}」のアイテムを選んである。入れ替えて、名前を付ける。</p>
      ) : (
        <p className="lead">写真が無ければ、選んだアイテムを並べた絵が表紙になる。</p>
      )}
      <label className="field">
        <span>名前（必須）</span>
        <input type="text" value={title} maxLength={LIMITS.title} placeholder="例：黒シャツ × グレーデニム" onChange={(e) => form.patch({ title: e.target.value })} />
      </label>
      <div className="field">
        <span>季節（1 つ以上）</span>
        <div className="checks">
          {SEASONS.map((s) => (
            <label key={s}>
              <input type="checkbox" checked={seasons.includes(s)} onChange={() => toggleSeason(s)} /> {SEASON_LABEL[s]}
            </label>
          ))}
        </div>
      </div>
      <TagEditor tags={tags} onChange={setTags} disabled={busy} />
      {editing ? (
        <>
          <label className="field">
            <span>インスタのアカウント名</span>
            <input type="text" value={account} maxLength={LIMITS.account} autoCapitalize="none" onChange={(e) => setAccount(e.target.value)} />
          </label>
          <label className="field">
            <span>元の投稿の URL</span>
            <input type="url" inputMode="url" autoCapitalize="none" value={sourceUrl} maxLength={LIMITS.url} onChange={(e) => setSourceUrl(e.target.value)} />
          </label>
          <label className="field">
            <span>着方のメモ</span>
            <textarea value={note} maxLength={LIMITS.note} rows={2} placeholder="例：シャツは前だけ入れる。袖は 2 回まくる" onChange={(e) => setNote(e.target.value)} />
          </label>
        </>
      ) : null}
      <div className="field">
        <span>
          アイテム（1 つ以上）　{selected.length} 点を選択中
        </span>
        {items.data && allChoices.length > 0 ? (
          <SearchBox value={query} onChange={setQuery} label="アイテムを探す" placeholder="ブランド・名前・色で探す" className="in-form" />
        ) : null}
        {items.data ? (
          allChoices.length === 0 ? (
            <p className="field-note">登録済みのアイテムがまだ無い</p>
          ) : choices.length > 0 ? (
            <div className="choose">
              {choices.map((item) => (
                <label key={item.id}>
                  <input type="checkbox" checked={selected.includes(item.id)} onChange={() => toggleItem(item.id)} />
                  {/* 写真の無いアイテムは、種類の影絵を置く */}
                  {item.imageUrl ? (
                    <ItemThumb item={item} />
                  ) : (
                    <div className="thumb shape" aria-hidden>
                      <GarmentShape category={item.category} />
                    </div>
                  )}
                  <span>
                    {itemPlain(item)}
                    <small>
                      {[CATEGORY_LABEL[item.category], item.owned ? "所有" : "気になる", item.color].filter(Boolean).join("・")}
                    </small>
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="field-note">「{query.trim()}」に合うアイテムは見つからない</p>
          )
        ) : (
          <StatusMessage loading={items.loading} error={items.error} onRetry={items.reload} />
        )}
        <button type="button" className="link" onClick={() => setAddingItem(true)} disabled={busy}>
          一覧に無い服を追加する
        </button>
      </div>
      {editing ? null : (
        <div className="field">
          <span>写真（任意）</span>
          <FilePick label="写真を選ぶ" file={photo} onChange={setPhoto} disabled={busy} />
        </div>
      )}
      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            form.clear();
            onCancel();
          }}
          disabled={busy}
        >
          やめる
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "保存中" : editing ? "保存" : "登録"}
        </button>
      </div>
    </form>
  );
}
