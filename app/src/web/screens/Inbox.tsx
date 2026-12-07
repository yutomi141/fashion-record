import { type ChangeEvent, useState } from "react";
import {
  CATEGORY_LABEL,
  type ConfirmDraftResponse,
  DRAFT_KIND_LABEL,
  type Draft,
  type DraftItem,
  INBOX_STATUS_LABEL,
  type InboxEntry,
  type InboxStatus,
  type ItemsDraftPayload,
  type LookDraftPayload,
  type NewItemInput,
  SEASON_LABEL,
  imageUrl,
} from "../../shared/domain";
import { findSameItem, isIdentified, similarItems } from "../../shared/itemMatch";
import { CroppedImage } from "../components/CroppedImage";
import { Sheet } from "../components/Sheet";
import { ItemThumb, StatusMessage, itemPlain, itemSpec } from "../components/parts";
import { api, errorText } from "../lib/api";
import { type ItemsById, itemsById } from "../lib/draftItems";
import { notifyDataChanged, showToast, useDataVersion, useLoad } from "../lib/hooks";
import { uploadToInbox } from "../lib/inboxUpload";
import { currentSeason } from "../lib/season";
import { DraftForm } from "./DraftForm";

type Editing = { kind: "none" } | { kind: "create"; entryId: string } | { kind: "edit"; entryId: string; draftId: string };
// 処理中の操作と、失敗の文（どの未整理・登録案のものか）
type Acting = { key: string; label: string } | null;
type Failure = { key: string; message: string } | null;

// 上に出す件数の並び（登録済みは一覧から隠し、件数だけ出す）
const COUNTED: InboxStatus[] = ["waiting", "drafted", "registered"];

// 登録案の 1 行（アイテム）
function DraftItemRow({ item, items, shotUrl }: { item: DraftItem; items: ItemsById; shotUrl: string | null }) {
  if ("existingItemId" in item) {
    const known = items.get(item.existingItemId);
    return (
      <div className="draft-row">
        {known ? <ItemThumb item={known} /> : <div className="thumb">画像なし</div>}
        <div className="item-info">
          <div className="item-cat">{known ? `${CATEGORY_LABEL[known.category]}・登録済みのアイテム` : "登録済みのアイテム"}</div>
          <div className="item-name">{known ? itemPlain(known) : "見つからない（直す画面で外す）"}</div>
          {known ? <div className="item-spec">{itemSpec(known)}</div> : null}
        </div>
      </div>
    );
  }
  const list = [...items.values()];
  const same = findSameItem(item, list);
  const hasSimilar = !same && !isIdentified(item) && similarItems(item, list).length > 0;
  // 画像: 取り込んだ商品画像 → スクショの中の範囲 → 同じとみなす登録済みのアイテムの画像
  const thumb = item.imageKey
    ? { imageUrl: imageUrl(item.imageKey), crop: null }
    : item.crop && shotUrl
      ? { imageUrl: shotUrl, crop: item.crop }
      : same?.imageUrl
        ? same
        : null;
  return (
    <div className="draft-row">
      {thumb ? <ItemThumb item={thumb} /> : <div className="thumb">画像なし</div>}
      <div className="item-info">
        <div className="item-cat">{[CATEGORY_LABEL[item.category], item.subcategory].filter(Boolean).join("・")}</div>
        <div className="item-name">
          {item.brand ? <b>{item.brand}</b> : null}
          {item.name}
        </div>
        <div className="item-spec">{itemSpec({ color: item.color ?? null, size: item.size ?? null, price: item.price ?? null })}</div>
        {same ? <div className="field-note">登録済みの「{itemPlain(same)}」と同じアイテムとして登録する</div> : null}
        {hasSimilar ? <div className="field-note">似た登録済みのアイテムがある。「直す」で同じものを選べる</div> : null}
      </div>
    </div>
  );
}

type DraftViewProps = {
  draft: Draft;
  entry: InboxEntry;
  items: ItemsById;
  acting: Acting;
  failure: Failure;
  onEdit: () => void;
  onDiscard: () => void;
  // owned は、アイテムだけの登録案のアイテムごとの所有
  onConfirm: (owned?: boolean[]) => void;
};

// 登録案の失敗の文と、直す・破棄・登録のボタン（コーデとアイテムだけで共通）
function DraftActions({ draft, acting, failure, onEdit, onDiscard, onConfirm }: Pick<DraftViewProps, "draft" | "acting" | "failure" | "onEdit" | "onDiscard"> & { onConfirm: () => void }) {
  const busy = acting !== null;
  const mine = acting?.key === draft.id;
  return (
    <>
      {failure?.key === draft.id ? (
        <p className="error" role="alert">
          {failure.message}
        </p>
      ) : null}
      <div className="actions">
        <button type="button" className="btn" onClick={onEdit} disabled={busy}>
          直す
        </button>
        <button type="button" className="btn danger" onClick={onDiscard} disabled={busy}>
          {mine && acting?.label === "discard" ? "破棄中" : "破棄"}
        </button>
        <button type="button" className="btn primary wide" onClick={onConfirm} disabled={busy}>
          {mine && acting?.label === "confirm" ? "登録中" : "この内容で登録"}
        </button>
      </div>
    </>
  );
}

function DraftView(props: DraftViewProps) {
  const { draft } = props;
  if (draft.payload.kind === "items") return <ItemsDraftView {...props} payload={draft.payload} />;
  return <LookDraftView {...props} payload={draft.payload} />;
}

// アイテムだけの登録案の 1 点。絵は、取り込んだ商品画像 → 写真の中の範囲 → 写真の全体（確定のときと同じ）
function ItemsDraftRow({
  item,
  items,
  shotUrl,
  owned,
  disabled,
  onToggle,
}: {
  item: NewItemInput;
  items: ItemsById;
  shotUrl: string | null;
  owned: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const same = findSameItem(item, [...items.values()]);
  // 同じ商品の既存のアイテムに画像があれば、その画像のまま（付け替えない）なので、既存の画像を出す
  const picture = same?.imageUrl
    ? same
    : item.imageKey
      ? { imageUrl: imageUrl(item.imageKey), crop: null }
      : { imageUrl: shotUrl, crop: item.crop ?? null };
  // 登録済みと同じ商品で、すでに所有なら、気になるを選んでも所有のまま（所有は外さない）
  const keptOwned = same?.owned === true;
  const shownOwned = owned || keptOwned;
  return (
    <div className="draft-row with-status">
      <ItemThumb item={picture} />
      <div className="item-info">
        <div className="item-cat">{[CATEGORY_LABEL[item.category], item.subcategory].filter(Boolean).join("・")}</div>
        <div className="item-name">
          {item.brand ? <b>{item.brand}</b> : null}
          {item.name}
        </div>
        <div className="item-spec">{itemSpec({ color: item.color ?? null, size: item.size ?? null, price: item.price ?? null })}</div>
        {same ? (
          <div className="field-note">
            登録済みの「{itemPlain(same)}」と同じ商品のため、新しく作らずに既存のものを使う{keptOwned ? "（所有のまま）" : ""}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className={`status ${shownOwned ? "own" : ""}`}
        aria-pressed={shownOwned}
        onClick={onToggle}
        disabled={disabled || keptOwned}
      >
        {shownOwned ? "所有" : "気になる"}
      </button>
    </div>
  );
}

function ItemsDraftView({ draft, entry, items, acting, failure, onEdit, onDiscard, onConfirm, payload }: DraftViewProps & { payload: ItemsDraftPayload }) {
  // アイテムごとの所有。初期値は気になる（要件定義書 4.6）。登録案が直されて点数が変わったら、選び直す
  const [owned, setOwned] = useState<boolean[]>(() => payload.items.map(() => false));
  const current = payload.items.map((_, index) => (owned.length === payload.items.length ? owned[index] === true : false));
  if (draft.status === "confirmed") {
    return (
      <div className="proposal done">
        <span className="proposal-meta">登録した</span>
        <span className="proposal-done-title">アイテム {payload.items.length} 点</span>
        <a className="link" href="#/items">
          アイテムを見る
        </a>
      </div>
    );
  }
  const busy = acting !== null;
  const toggle = (index: number) => setOwned(current.map((value, i) => (i === index ? !value : value)));
  return (
    <div className="proposal">
      <div className="proposal-title">アイテムだけ {payload.items.length} 点</div>
      <div className="detail-src">
        <span>{DRAFT_KIND_LABEL.items}の登録案（コーデは作らない）</span>
        <span>{draft.editedByOwner ? "自分で作成・修正" : "AI が作成"}</span>
      </div>
      {payload.items.map((item, index) => (
        <ItemsDraftRow
          key={index}
          item={item}
          items={items}
          shotUrl={entry.imageUrl}
          owned={current[index] === true}
          disabled={busy}
          onToggle={() => toggle(index)}
        />
      ))}
      <p className="field-note">持っている物は「気になる」を押して「所有」にする。内容の修正と、要らないアイテムを外すのは「直す」で行う。</p>
      <DraftActions draft={draft} acting={acting} failure={failure} onEdit={onEdit} onDiscard={onDiscard} onConfirm={() => onConfirm(current)} />
    </div>
  );
}

function LookDraftView({ draft, entry, items, acting, failure, onEdit, onDiscard, onConfirm, payload }: DraftViewProps & { payload: LookDraftPayload }) {
  if (draft.status === "confirmed") {
    return (
      <div className="proposal done">
        <span className="proposal-meta">登録した</span>
        <span className="proposal-done-title">{payload.title}</span>
        {draft.lookId ? (
          <a className="link" href={`#/look/${encodeURIComponent(draft.lookId)}`}>
            コーデを見る
          </a>
        ) : null}
      </div>
    );
  }
  return (
    <div className="proposal">
      {entry.imageUrl ? (
        <div className="before-after">
          <figure>
            <img src={entry.imageUrl} alt="元のスクショ" loading="lazy" />
            <figcaption>元のスクショ</figcaption>
          </figure>
          <div className="arrow" aria-hidden="true">
            →
          </div>
          <figure>
            <div className="look-photo">
              <CroppedImage src={entry.imageUrl} crop={payload.crop} fit="cover" alt="切り抜き後" />
            </div>
            <figcaption>切り抜き後</figcaption>
          </figure>
        </div>
      ) : null}
      <div className="proposal-title">{payload.title}</div>
      <div className="detail-src">
        {payload.sourceAccount ? <span>@{payload.sourceAccount}</span> : null}
        <span className="season-on">{payload.seasons.map((s) => SEASON_LABEL[s]).join("・")}</span>
        {(payload.tags ?? []).length > 0 ? <span className="tag-text">{(payload.tags ?? []).join("・")}</span> : null}
        <span>{draft.editedByOwner ? "自分で作成・修正" : "AI が作成"}</span>
      </div>
      {payload.items.map((item, index) => (
        <DraftItemRow key={index} item={item} items={items} shotUrl={entry.imageUrl} />
      ))}
      <p className="field-note">要らないアイテムは「直す」で外せる。外したアイテムは登録されない。</p>
      <DraftActions draft={draft} acting={acting} failure={failure} onEdit={onEdit} onDiscard={onDiscard} onConfirm={() => onConfirm()} />
    </div>
  );
}

// 登録案の名前（トーストと確認の文に使う）
const draftName = (draft: Draft): string => (draft.payload.kind === "items" ? `アイテムだけ ${draft.payload.items.length} 点` : draft.payload.title);

// 確定の結果を、トーストの文にする
function confirmedMessage(draft: Draft, result: ConfirmDraftResponse): string {
  if (result.kind === "look") return `「${draftName(draft)}」を登録した`;
  if (result.alreadyConfirmed) return "この登録案は登録済み";
  const total = result.created + result.reused;
  if (result.reused === 0) return `アイテムを ${total} 点登録した`;
  return `アイテムを ${total} 点登録した（${result.reused} 点は登録済みの同じ商品を使った）`;
}

export function Inbox({ onChanged }: { onChanged: () => void }) {
  const version = useDataVersion();
  const { data, error, loading, reload } = useLoad(() => api.inbox(), "inbox");
  // 登録案の中の登録済みアイテムの名前と、同じアイテムの候補に使う
  const items = useLoad(() => api.items(), `inbox-items-${version}`);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState<string[]>([]);
  const [editing, setEditing] = useState<Editing>({ kind: "none" });
  const [acting, setActing] = useState<Acting>(null);
  const [failure, setFailure] = useState<Failure>(null);
  const known = itemsById(items.data?.items);

  const refresh = () => {
    reload();
    onChanged();
    // 登録したコーデ・アイテムを、ほかの画面にも知らせる
    notifyDataChanged();
  };

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0) return;
    // 1 枚ずつ順に送る。1 枚が失敗しても残りは続ける
    const { done, failures } = await uploadToInbox(files, setProgress);
    setNotice([`${done} 枚を未整理に入れた`, ...failures]);
    refresh();
  }

  // 連打で二重に送らないよう、操作は 1 つずつ行う
  async function act(key: string, label: string, action: () => Promise<string>) {
    if (acting) return;
    setActing({ key, label });
    setFailure(null);
    try {
      showToast(await action());
      refresh();
    } catch (e) {
      setFailure({ key, message: errorText(e, "うまくいかなかった。もう一度試す") });
      reload();
    } finally {
      setActing(null);
    }
  }

  const confirmDraft = (draft: Draft, owned?: boolean[]) =>
    act(draft.id, "confirm", async () => confirmedMessage(draft, await api.confirmDraft(draft.id, owned)));

  const discardDraft = (draft: Draft) => {
    if (!window.confirm(`登録案「${draftName(draft)}」を破棄する？元に戻せない。`)) return;
    void act(draft.id, "discard", async () => {
      await api.discardDraft(draft.id);
      return "登録案を破棄した";
    });
  };

  const discardEntry = (entry: InboxEntry) => {
    if (!window.confirm("この画像を破棄する？未確定の登録案もすべて破棄し、画像を削除する。元に戻せない。")) return;
    void act(entry.id, "discard", async () => {
      await api.discardInbox(entry.id);
      return "画像を破棄した";
    });
  };

  // AI が間違えてまとめた 1 枚を、別の未整理に戻す（消さないので確認は出さない）
  const separateShot = (shotId: string) =>
    void act(shotId, "separate", async () => {
      await api.separateInbox(shotId);
      return "別の未整理に戻した";
    });

  const entries = data?.inbox ?? [];
  const pending = entries.filter((entry) => entry.status !== "registered");
  const counts = Object.fromEntries(COUNTED.map((status) => [status, entries.filter((e) => e.status === status).length])) as Record<InboxStatus, number>;
  const editingEntry = editing.kind === "none" ? undefined : entries.find((entry) => entry.id === editing.entryId);
  const editingDraft = editing.kind === "edit" ? editingEntry?.drafts.find((d) => d.id === editing.draftId) : undefined;
  const closeSheet = () => setEditing({ kind: "none" });
  // 直す対象の登録案が、読み込み直しで無くなっていたら開かない
  const sheetEntry = editing.kind === "edit" && !editingDraft ? undefined : editingEntry;

  return (
    <>
      <header className="page-head">
        <h1>未整理</h1>
      </header>
      <p className="page-note">
        スクショや服の写真を入れておく場所。
      </p>
      {data ? (
        <p className="page-note counts">{COUNTED.map((status) => `${INBOX_STATUS_LABEL[status]} ${counts[status]}`).join("・")}</p>
      ) : null}
      <label className={`upload ${progress ? "busy" : ""}`}>
        {progress || "スクショ・写真を追加"}
        <input type="file" accept="image/*" multiple onChange={onFiles} disabled={progress !== ""} />
      </label>
      {notice.length > 0 ? (
        <div className="notice" role="status">
          {notice.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}

      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {items.error ? <p className="page-note">登録済みのアイテムを読み込めなかったため、アイテムの名前と候補を出せない（{items.error}）。</p> : null}
      {data && pending.length === 0 ? <p className="empty">未整理のスクショは無い</p> : null}
      {pending.map((entry) => {
        const busy = acting !== null;
        const discarding = acting?.key === entry.id;
        return (
          <section className="inbox-item" key={entry.id}>
            <div className={`inbox-state ${entry.status === "drafted" ? "ready" : ""}`}>{INBOX_STATUS_LABEL[entry.status]}</div>
            {entry.status === "waiting" ? (
              <div className="waiting">
                {entry.imageUrl ? <img src={entry.imageUrl} alt="アップロードしたスクショ" loading="lazy" /> : <div className="no-image">画像なし</div>}
                <p className="lead">登録案はまだ無い。AI に頼むか、手で作る。</p>
              </div>
            ) : null}
            {entry.drafts.map((draft) => (
              <DraftView
                key={draft.id}
                draft={draft}
                entry={entry}
                items={known}
                acting={acting}
                failure={failure}
                onEdit={() => setEditing({ kind: "edit", entryId: entry.id, draftId: draft.id })}
                onDiscard={() => discardDraft(draft)}
                onConfirm={(owned) => void confirmDraft(draft, owned)}
              />
            ))}
            {entry.infoShots.map((shot) => (
              <div className="info-shot" key={shot.id}>
                {shot.imageUrl ? <img src={shot.imageUrl} alt="同じ投稿のもう 1 枚" loading="lazy" /> : <div className="no-image">画像なし</div>}
                <div>
                  <p className="info-shot-text">同じ投稿のもう 1 枚。AI がアカウント名をここから読んだ。</p>
                  <button type="button" className="link quiet" onClick={() => separateShot(shot.id)} disabled={busy}>
                    {acting?.key === shot.id ? "分けている" : "別の投稿なので分ける"}
                  </button>
                  {failure?.key === shot.id ? (
                    <p className="error" role="alert">
                      {failure.message}
                    </p>
                  ) : null}
                </div>
              </div>
            ))}
            {failure?.key === entry.id ? (
              <p className="error" role="alert">
                {failure.message}
              </p>
            ) : null}
            <div className="entry-actions">
              <button type="button" className="btn small" onClick={() => setEditing({ kind: "create", entryId: entry.id })} disabled={busy}>
                {entry.drafts.length === 0 ? "手で登録案を作る" : "この画像からもう 1 件作る"}
              </button>
              <button type="button" className="link quiet danger" onClick={() => discardEntry(entry)} disabled={busy}>
                {discarding ? "破棄中" : "この画像を破棄"}
              </button>
            </div>
          </section>
        );
      })}
      {counts.registered > 0 ? <p className="page-note tail">登録済み {counts.registered} 枚</p> : null}

      <Sheet open={sheetEntry !== undefined} onClose={closeSheet} label="登録案">
        {sheetEntry ? (
          <DraftForm
            key={editing.kind === "edit" ? editing.draftId : `new-${sheetEntry.id}`}
            shotUrl={sheetEntry.imageUrl}
            initial={editingDraft?.payload ?? null}
            items={known}
            defaultSeason={currentSeason()}
            onCancel={closeSheet}
            onSubmit={async (payload) => {
              if (editing.kind === "edit") {
                await api.updateDraft(editing.draftId, payload);
                showToast("登録案を直した");
              } else {
                await api.createDraft(sheetEntry.id, payload);
                showToast("登録案を保存した。確かめて「この内容で登録」を押す");
              }
              closeSheet();
              refresh();
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}
