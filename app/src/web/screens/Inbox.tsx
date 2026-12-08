import { type ChangeEvent, useEffect, useRef, useState } from "react";
import {
  CATEGORY_LABEL,
  type ConfirmDraftInput,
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
import { CoverImage } from "../components/CroppedImage";
import { ZoomButton } from "../components/PhotoViewer";
import { Sheet } from "../components/Sheet";
import { ItemThumb, StatusMessage, itemPlain, itemSpec } from "../components/parts";
import { api, errorText } from "../lib/api";
import { type ItemsById, type KnownItem, itemsById } from "../lib/draftItems";
import { useDroppedFiles } from "../lib/dropFiles";
import { notifyDataChanged, showToast, useDataVersion, useLoad, useRefreshOnReturn } from "../lib/hooks";
import { uploadToInbox } from "../lib/inboxUpload";
import { currentSeason } from "../lib/season";
import { DraftForm } from "./DraftForm";

type Editing = { kind: "none" } | { kind: "create"; entryId: string } | { kind: "edit"; entryId: string; draftId: string };
// 処理中の操作と、失敗の文（どの未整理・登録案のものか）
type Acting = { key: string; label: string } | null;
type Failure = { key: string; message: string } | null;

// 上に出す件数の並び（登録済みは一覧から隠し、件数だけ出す）
const COUNTED: InboxStatus[] = ["waiting", "drafted", "registered"];
// ほかのアプリ（AI など）から戻ったときに読み込み直す。見える・窓に戻るが続けて起きても、この間は 1 回だけ
const RETURN_RELOAD_MIN_MS = 3000;
// 貼り付けた画像の名前（送れなかったときの文に出る）
const PASTED_NAME = "貼り付けた画像";
// 2 枚をまとめられる未整理の状態
const MERGEABLE: InboxStatus[] = ["waiting", "drafted"];

// 2 枚をまとめる選び方。main は写真として使う 1 枚、info はアカウント名などが写った 1 枚
type MergePick = { mainId: string | null; infoId: string | null };

// クリップボードから画像を読めるブラウザか（読めなければ「貼り付け」のボタンを出さない）
const canReadClipboard = (): boolean => typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";

// 貼り付けた画像を、名前の付いたファイルにする（種類から拡張子を付ける）
const pastedFile = (blob: Blob, type: string): File => new File([blob], `${PASTED_NAME}.${type.split("/")[1] ?? "png"}`, { type });

// 貼り付けの中の画像を取り出す
function imagesFromPaste(data: DataTransfer | null): File[] {
  if (!data) return [];
  const fromItems = [...data.items].flatMap((item) => {
    if (item.kind !== "file" || !item.type.startsWith("image/")) return [];
    const file = item.getAsFile();
    return file ? [pastedFile(file, item.type)] : [];
  });
  if (fromItems.length > 0) return fromItems;
  return [...data.files].filter((file) => file.type.startsWith("image/")).map((file) => pastedFile(file, file.type));
}

// 所有／気になるの札。登録済みで所有のアイテムを使う行は、気になるを選んでも所有のまま（所有は外さない）なので、所有で止める
function OwnToggle({ owned, keptOwned, disabled, onToggle }: { owned: boolean; keptOwned: boolean; disabled: boolean; onToggle: () => void }) {
  const shown = owned || keptOwned;
  return (
    <button type="button" className={`status ${shown ? "own" : ""}`} aria-pressed={shown} onClick={onToggle} disabled={disabled || keptOwned}>
      {shown ? "所有" : "気になる"}
    </button>
  );
}

// 似た登録済みのアイテムの知らせ（ブランド・名前・色の 3 つが一致しないときだけ）。いちばん近い 1 つの名前を出す。
// コーデの登録案は「直す」で登録済みのアイテムを選べる。アイテムだけの登録案は選べないので、
// 3 つをそろえる（登録済みの側も 3 つ入っているときだけ）か、行を外すように書く
function SimilarHint({ item, list, itemsOnly }: { item: NewItemInput; list: KnownItem[]; itemsOnly: boolean }) {
  const closest = similarItems(item, list, 1)[0];
  if (!closest) return null;
  const name = itemPlain(closest);
  const howTo = !itemsOnly
    ? "同じものなら「直す」で選ぶ"
    : isIdentified(closest)
      ? "同じものなら「直す」でブランド・名前・色をそろえると、登録済みのものを使う"
      : "同じものなら「直す」でこの行を外し、登録済みのものを使う";
  return (
    <div className="field-note similar-note">
      似た登録済みのアイテム「{name}」がある。{howTo}
    </div>
  );
}

// AI の代用の候補を使うかの印。お手本を所有にした行では出さない（確定のときも付けない）
function SuggestedSubstitute({ item, checked, disabled, onToggle }: { item: KnownItem; checked: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <label className="draft-sub">
      <input type="checkbox" checked={checked} onChange={onToggle} disabled={disabled} />
      <ItemThumb item={item} className="thumb mini" />
      <span>
        代用の候補：<b>{itemPlain(item)}</b>
      </span>
    </label>
  );
}

type DraftItemRowProps = {
  item: DraftItem;
  items: ItemsById;
  shotUrl: string | null;
  owned: boolean;
  disabled: boolean;
  onToggle: () => void;
  // 代用の候補を使うか
  useSuggested: boolean;
  onToggleSuggested: () => void;
};

// コーデの登録案の 1 行（アイテム）と、その所有の札・代用の候補
function DraftItemRow(props: DraftItemRowProps) {
  const { item, items, owned, disabled, useSuggested, onToggleSuggested } = props;
  // 候補は、所有しているアイテムのときだけ出す（所有を外したものは、確定のときにも付かない）
  const suggested = item.suggestedSubstituteId ? items.get(item.suggestedSubstituteId) : undefined;
  const keptOwned = "existingItemId" in item ? items.get(item.existingItemId)?.owned === true : findSameItem(item, [...items.values()])?.owned === true;
  const showSuggestion = suggested?.owned === true && !owned && !keptOwned;
  return (
    <>
      <DraftItemMain {...props} />
      {showSuggestion && suggested ? <SuggestedSubstitute item={suggested} checked={useSuggested} disabled={disabled} onToggle={onToggleSuggested} /> : null}
    </>
  );
}

function DraftItemMain({ item, items, shotUrl, owned, disabled, onToggle }: DraftItemRowProps) {
  if ("existingItemId" in item) {
    const known = items.get(item.existingItemId);
    return (
      <div className="draft-row with-status">
        {known ? <ItemThumb item={known} /> : <div className="thumb">画像なし</div>}
        <div className="item-info">
          <div className="item-cat">{known ? `${CATEGORY_LABEL[known.category]}・登録済みのアイテム` : "登録済みのアイテム"}</div>
          <div className="item-name">{known ? itemPlain(known) : "見つからない（直す画面で外す）"}</div>
          {known ? <div className="item-spec">{itemSpec(known)}</div> : null}
        </div>
        <OwnToggle owned={owned} keptOwned={known?.owned === true} disabled={disabled || !known} onToggle={onToggle} />
      </div>
    );
  }
  const list = [...items.values()];
  const same = findSameItem(item, list);
  // 画像: 取り込んだ商品画像 → スクショの中の範囲 → 同じとみなす登録済みのアイテムの画像
  const thumb = item.imageKey
    ? { imageUrl: imageUrl(item.imageKey), crop: null }
    : item.crop && shotUrl
      ? { imageUrl: shotUrl, crop: item.crop }
      : same?.imageUrl
        ? same
        : null;
  const keptOwned = same?.owned === true;
  return (
    <div className="draft-row with-status">
      {thumb ? <ItemThumb item={thumb} /> : <div className="thumb">画像なし</div>}
      <div className="item-info">
        <div className="item-cat">{[CATEGORY_LABEL[item.category], item.subcategory].filter(Boolean).join("・")}</div>
        <div className="item-name">
          {item.brand ? <b>{item.brand}</b> : null}
          {item.name}
        </div>
        <div className="item-spec">{itemSpec({ color: item.color ?? null, size: item.size ?? null, price: item.price ?? null })}</div>
        {same ? (
          <div className="field-note">
            登録済みの「{itemPlain(same)}」と同じアイテムとして登録する{keptOwned ? "（所有のまま）" : ""}
          </div>
        ) : (
          <SimilarHint item={item} list={list} itemsOnly={false} />
        )}
      </div>
      <OwnToggle owned={owned} keptOwned={keptOwned} disabled={disabled} onToggle={onToggle} />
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
  // 所有（アイテムごと）と、コーデの登録案で使う代用
  onConfirm: (input?: ConfirmDraftInput) => void;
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
  const list = [...items.values()];
  const same = findSameItem(item, list);
  // 同じ商品の既存のアイテムに画像があれば、その画像のまま（付け替えない）なので、既存の画像を出す
  const picture = same?.imageUrl
    ? same
    : item.imageKey
      ? { imageUrl: imageUrl(item.imageKey), crop: null }
      : { imageUrl: shotUrl, crop: item.crop ?? null };
  // 登録済みと同じ商品で、すでに所有なら、気になるを選んでも所有のまま（所有は外さない）
  const keptOwned = same?.owned === true;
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
        ) : (
          <SimilarHint item={item} list={list} itemsOnly />
        )}
      </div>
      <OwnToggle owned={owned} keptOwned={keptOwned} disabled={disabled} onToggle={onToggle} />
    </div>
  );
}

// アイテムごとの切り替え（所有・代用の候補を使わない、など）。初期値はすべて false。
// 登録案が直されて点数が変わったら、選び直す
function useRowFlags(count: number): [boolean[], (index: number) => void] {
  const [owned, setOwned] = useState<boolean[]>(() => Array.from({ length: count }, () => false));
  const current = Array.from({ length: count }, (_, index) => (owned.length === count ? owned[index] === true : false));
  const toggle = (index: number) => setOwned(current.map((value, i) => (i === index ? !value : value)));
  return [current, toggle];
}

function ItemsDraftView({ draft, entry, items, acting, failure, onEdit, onDiscard, onConfirm, payload }: DraftViewProps & { payload: ItemsDraftPayload }) {
  const [current, toggle] = useRowFlags(payload.items.length);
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
      <DraftActions draft={draft} acting={acting} failure={failure} onEdit={onEdit} onDiscard={onDiscard} onConfirm={() => onConfirm({ owned: current })} />
    </div>
  );
}

function LookDraftView({ draft, entry, items, acting, failure, onEdit, onDiscard, onConfirm, payload }: DraftViewProps & { payload: LookDraftPayload }) {
  // 所有（初期値は気になる）
  const [current, toggle] = useRowFlags(payload.items.length);
  // 代用の候補を使わない行（初期値は、すべて使う）
  const [skipped, toggleSkipped] = useRowFlags(payload.items.length);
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
  const busy = acting !== null;
  return (
    <div className="proposal">
      {entry.imageUrl ? (
        <div className="before-after">
          <figure>
            <ZoomButton src={entry.imageUrl} alt="元のスクショ">
              <img src={entry.imageUrl} alt="元のスクショ" loading="lazy" />
            </ZoomButton>
            <figcaption>元のスクショ</figcaption>
          </figure>
          <div className="arrow" aria-hidden="true">
            →
          </div>
          <figure>
            <ZoomButton src={entry.imageUrl} crop={payload.crop} alt="切り抜き後">
              <div className="look-photo">
                <CoverImage src={entry.imageUrl} crop={payload.crop} alt="切り抜き後" />
              </div>
            </ZoomButton>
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
        <DraftItemRow
          key={index}
          item={item}
          items={items}
          shotUrl={entry.imageUrl}
          owned={current[index] === true}
          disabled={busy}
          onToggle={() => toggle(index)}
          useSuggested={skipped[index] !== true}
          onToggleSuggested={() => toggleSkipped(index)}
        />
      ))}
      <p className="field-note">
        持っている物は「気になる」を押して「所有」にする。代用の候補は、印を外すと使わない。要らないアイテムは「直す」で外せる（外したアイテムは登録されない）。
      </p>
      <DraftActions
        draft={draft}
        acting={acting}
        failure={failure}
        onEdit={onEdit}
        onDiscard={onDiscard}
        onConfirm={() =>
          onConfirm({
            owned: current,
            // 印を付けたままの候補だけを送る。所有にした行の候補はサーバーが付けない
            substitutes: payload.items.map((item, index) => (skipped[index] === true ? null : (item.suggestedSubstituteId ?? null))),
          })
        }
      />
    </div>
  );
}

// 2 枚をまとめる画面: 待っている未整理を写真の並びで出し、1 枚目（写真）と 2 枚目（アカウント名）を押して選ぶ
function MergePicker({ entries, pick, onPick }: { entries: InboxEntry[]; pick: MergePick; onPick: (entry: InboxEntry) => void }) {
  const step = pick.mainId === null ? "main" : pick.infoId === null ? "info" : "done";
  return (
    <div className="merge-grid">
      {entries.map((entry) => {
        const role = entry.id === pick.mainId ? "main" : entry.id === pick.infoId ? "info" : null;
        // アカウント名の 1 枚には、もう 1 枚を持っている未整理は選べない（サーバーも断る）
        const pickable = role !== null || (step === "main" ? true : step === "info" ? entry.infoShots.length === 0 : false);
        const firstDraft = entry.drafts[0];
        return (
          <button
            type="button"
            key={entry.id}
            className={`merge-tile ${role ?? ""}`}
            aria-pressed={role !== null}
            disabled={!pickable}
            onClick={() => onPick(entry)}
          >
            <span className="merge-shot">
              {entry.imageUrl ? <img src={entry.imageUrl} alt="" loading="lazy" /> : <span className="no-image">画像なし</span>}
              {role ? (
                <span className="merge-badge" aria-hidden="true">
                  {role === "main" ? "1" : "2"}
                </span>
              ) : null}
            </span>
            <span className="merge-caption">
              {role === "main" ? "写真" : role === "info" ? "アカウント名" : firstDraft ? draftName(firstDraft) : INBOX_STATUS_LABEL[entry.status]}
            </span>
          </button>
        );
      })}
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

// 未整理の元の画像（と、同じ投稿のもう 1 枚）を大きく並べる。広い画面で、登録案の横に置く
function ShotColumn({ entry }: { entry: InboxEntry }) {
  return (
    <div className="shot-column">
      {entry.imageUrl ? (
        <ZoomButton src={entry.imageUrl} alt="元のスクショ">
          <img src={entry.imageUrl} alt="元のスクショ" loading="lazy" />
        </ZoomButton>
      ) : (
        <div className="no-image">画像なし</div>
      )}
      {entry.infoShots.map((shot) =>
        shot.imageUrl ? (
          <ZoomButton key={shot.id} src={shot.imageUrl} alt="同じ投稿のもう 1 枚">
            <img src={shot.imageUrl} alt="同じ投稿のもう 1 枚" loading="lazy" />
          </ZoomButton>
        ) : null,
      )}
    </div>
  );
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
  // 2 枚をまとめる選び方。null なら普段の一覧
  const [merge, setMerge] = useState<MergePick | null>(null);
  const known = itemsById(items.data?.items);
  const uploadingRef = useRef(false);

  const refresh = () => {
    reload();
    onChanged();
    // 登録したコーデ・アイテムを、ほかの画面にも知らせる
    notifyDataChanged();
  };

  // AI に未整理を片付けてもらって戻ってきたときなどに、一覧と下のタブの枚数を新しくする
  useRefreshOnReturn(() => {
    reload();
    onChanged();
  }, RETURN_RELOAD_MIN_MS);

  // 写真を未整理に入れる（選んだ写真・貼り付けた画像・画面に落とした画像で共通）。1 枚ずつ順に送り、1 枚が失敗しても残りは続ける。
  // 送っている途中に足された写真は、待たせて続けて送る
  const waitingFilesRef = useRef<File[]>([]);
  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    waitingFilesRef.current = [...waitingFilesRef.current, ...files];
    if (uploadingRef.current) return;
    uploadingRef.current = true;
    let done = 0;
    const failures: string[] = [];
    try {
      while (waitingFilesRef.current.length > 0) {
        const batch = waitingFilesRef.current;
        waitingFilesRef.current = [];
        const result = await uploadToInbox(batch, setProgress);
        done += result.done;
        failures.push(...result.failures);
      }
      setNotice([`${done} 枚を未整理に入れた`, ...failures]);
      refresh();
    } finally {
      uploadingRef.current = false;
    }
  }
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  // 画面に落とした画像（App の useGlobalImageDrop が預ける）
  useDroppedFiles((files) => void addFilesRef.current(files));

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    await addFiles(files);
  }

  // 画面に画像を貼り付けたら、未整理に入れる（文字の貼り付けは、そのまま入力欄へ通す）
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const files = imagesFromPaste(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void addFilesRef.current(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  // 「貼り付け」のボタン。クリップボードの画像を読んで未整理に入れる
  async function pasteFromClipboard() {
    if (uploadingRef.current) return;
    let clipboardItems: ClipboardItems;
    try {
      clipboardItems = await navigator.clipboard.read();
    } catch {
      setNotice(["クリップボードを読めなかった。画像をコピーしてから、もう一度押す"]);
      return;
    }
    const files: File[] = [];
    for (const item of clipboardItems) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      try {
        files.push(pastedFile(await item.getType(type), type));
      } catch {
        // 読めなかった 1 つは飛ばし、残りを入れる
      }
    }
    if (files.length === 0) {
      setNotice(["クリップボードに画像が無い。画像をコピーしてから押す"]);
      return;
    }
    await addFiles(files);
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

  const confirmDraft = (draft: Draft, input?: ConfirmDraftInput) =>
    act(draft.id, "confirm", async () => confirmedMessage(draft, await api.confirmDraft(draft.id, input)));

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

  // AI が破棄をすすめた未整理。理由が見えているので、確認を出さずに破棄する
  const discardSuggested = (entry: InboxEntry) =>
    void act(entry.id, "discard", async () => {
      await api.discardInbox(entry.id);
      return "画像を破棄した";
    });

  // AI の破棄のおすすめを取り下げて、残す
  const keepEntry = (entry: InboxEntry) =>
    void act(entry.id, "keep", async () => {
      await api.clearDiscardSuggestion(entry.id);
      return "残した";
    });

  // AI が間違えてまとめた 1 枚を、別の未整理に戻す（消さないので確認は出さない）
  const separateShot = (shotId: string) =>
    void act(shotId, "separate", async () => {
      await api.separateInbox(shotId);
      return "別の未整理に戻した";
    });

  const entries = data?.inbox ?? [];
  const pending = entries.filter((entry) => entry.status !== "registered");
  const mergeable = entries.filter((entry) => MERGEABLE.includes(entry.status));
  // 読み込み直しで消えた未整理は、選んでいないことにする
  const mergePick: MergePick = {
    mainId: merge?.mainId && mergeable.some((e) => e.id === merge.mainId) ? merge.mainId : null,
    infoId: merge?.infoId && mergeable.some((e) => e.id === merge.infoId) ? merge.infoId : null,
  };
  const mergeInfo = mergeable.find((entry) => entry.id === mergePick.infoId);
  const infoDrafts = mergeInfo?.drafts.filter((draft) => draft.status === "open").length ?? 0;

  // 押した未整理を、1 枚目（写真）→ 2 枚目（アカウント名）の順に選ぶ。選んだものをもう一度押すと外す
  const pickForMerge = (entry: InboxEntry) => {
    setFailure(null);
    if (entry.id === mergePick.mainId) return setMerge({ mainId: null, infoId: null });
    if (entry.id === mergePick.infoId) return setMerge({ ...mergePick, infoId: null });
    if (mergePick.mainId === null) return setMerge({ mainId: entry.id, infoId: null });
    if (mergePick.infoId === null) return setMerge({ ...mergePick, infoId: entry.id });
  };
  const runMerge = () => {
    const { mainId, infoId } = mergePick;
    if (mainId === null || infoId === null) return;
    void act("merge", "merge", async () => {
      await api.mergeInbox(mainId, infoId);
      setMerge(null);
      return "2 枚を 1 件にまとめた";
    });
  };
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
        {merge === null && mergeable.length >= 2 ? (
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setFailure(null);
              setMerge({ mainId: null, infoId: null });
            }}
            disabled={acting !== null}
          >
            2 枚をまとめる
          </button>
        ) : null}
      </header>
      <p className="page-note">
        スクショや服の写真を入れておく場所。
        <span className="wide-only">画像は、画面のどこへ落としても入れられる。</span>
      </p>
      {data ? (
        <p className="page-note counts">{COUNTED.map((status) => `${INBOX_STATUS_LABEL[status]} ${counts[status]}`).join("・")}</p>
      ) : null}
      <div className="upload-row">
        <label className={`upload ${progress ? "busy" : ""}`}>
          {progress || "スクショ・写真を追加"}
          <input type="file" accept="image/*" multiple onChange={onFiles} disabled={progress !== ""} />
        </label>
        {canReadClipboard() ? (
          <button type="button" className="paste-btn" onClick={() => void pasteFromClipboard()} disabled={progress !== ""}>
            貼り付け
          </button>
        ) : null}
      </div>
      {notice.length > 0 ? (
        <div className="notice" role="status">
          {notice.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}

      <StatusMessage loading={loading && !data} error={error} onRetry={reload} />
      {items.error ? <p className="page-note">登録済みのアイテムを読み込めなかったため、アイテムの名前と候補を出せない（{items.error}）。</p> : null}
      {merge !== null ? (
        <div className="merge-guide">
          <p className="merge-step">
            {mergePick.mainId === null
              ? "1 枚目：写真として使う方を押す"
              : mergePick.infoId === null
                ? "2 枚目：アカウント名が写った方を押す"
                : "この 2 枚を 1 件にまとめる"}
          </p>
          <p className="field-note">
            2 枚目は、1 枚目に添える「同じ投稿のもう 1 枚」になる。
            {infoDrafts > 0 ? `2 枚目の登録案（${infoDrafts} 件）は破棄する。` : ""}
          </p>
          {failure?.key === "merge" ? (
            <p className="error" role="alert">
              {failure.message}
            </p>
          ) : null}
          <MergePicker entries={mergeable} pick={mergePick} onPick={pickForMerge} />
        </div>
      ) : null}
      {data && pending.length === 0 ? <p className="empty">未整理のスクショは無い</p> : null}
      {merge !== null ? null : pending.map((entry) => {
        const busy = acting !== null;
        const discarding = acting?.key === entry.id;
        return (
          <section className="inbox-item" key={entry.id}>
            {/* 広い画面だけ、左に元の画像を大きく出す（狭い画面では、登録案の中の小さな画像で見る） */}
            <div className="inbox-shot">
              <ShotColumn entry={entry} />
            </div>
            <div className={`inbox-state ${entry.status === "drafted" ? "ready" : ""}`}>{INBOX_STATUS_LABEL[entry.status]}</div>
            {entry.discardSuggestion ? (
              <div className="suggest-banner">
                <p className="suggest-title">AI のおすすめ：破棄（{entry.discardSuggestion.reasonLabel}）</p>
                {entry.discardSuggestion.note ? <p className="suggest-note">{entry.discardSuggestion.note}</p> : null}
                <div className="suggest-actions">
                  <button type="button" className="btn small danger" onClick={() => discardSuggested(entry)} disabled={busy}>
                    {discarding && acting?.label === "discard" ? "破棄中" : "破棄する"}
                  </button>
                  <button type="button" className="btn small" onClick={() => keepEntry(entry)} disabled={busy}>
                    {discarding && acting?.label === "keep" ? "残している" : "残す"}
                  </button>
                </div>
              </div>
            ) : null}
            {entry.status === "waiting" ? (
              <div className="waiting">
                {entry.imageUrl ? (
                  <ZoomButton src={entry.imageUrl} alt="アップロードしたスクショ">
                    <img src={entry.imageUrl} alt="アップロードしたスクショ" loading="lazy" />
                  </ZoomButton>
                ) : (
                  <div className="no-image">画像なし</div>
                )}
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
                onConfirm={(input) => void confirmDraft(draft, input)}
              />
            ))}
            {entry.infoShots.map((shot) => (
              <div className="info-shot" key={shot.id}>
                {shot.imageUrl ? (
                  <ZoomButton src={shot.imageUrl} alt="同じ投稿のもう 1 枚">
                    <img src={shot.imageUrl} alt="同じ投稿のもう 1 枚" loading="lazy" />
                  </ZoomButton>
                ) : (
                  <div className="no-image">画像なし</div>
                )}
                <div>
                  <p className="info-shot-text">同じ投稿のもう 1 枚。アカウント名はここから読む。</p>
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
                {discarding && acting?.label === "discard" ? "破棄中" : "この画像を破棄"}
              </button>
            </div>
          </section>
        );
      })}
      {counts.registered > 0 && merge === null ? <p className="page-note tail">登録済み {counts.registered} 枚</p> : null}
      {merge !== null ? (
        <div className="select-bar merge-bar" role="toolbar" aria-label="2 枚をまとめる">
          <span>{[mergePick.mainId, mergePick.infoId].filter(Boolean).length}/2 枚</span>
          <button type="button" className="btn" onClick={() => setMerge(null)} disabled={acting !== null}>
            やめる
          </button>
          <button type="button" className="btn primary" onClick={runMerge} disabled={acting !== null || mergePick.mainId === null || mergePick.infoId === null}>
            {acting?.key === "merge" ? "まとめている" : "まとめる"}
          </button>
        </div>
      ) : null}

      <Sheet open={sheetEntry !== undefined} onClose={closeSheet} label="登録案" aside={sheetEntry ? <ShotColumn entry={sheetEntry} /> : undefined}>
        {sheetEntry ? (
          <DraftForm
            key={editing.kind === "edit" ? editing.draftId : `new-${sheetEntry.id}`}
            shotUrl={sheetEntry.imageUrl}
            initial={editingDraft?.payload ?? null}
            items={known}
            defaultSeason={currentSeason()}
            storageKey={editing.kind === "edit" ? `draft:${editing.draftId}:v${sheetEntry.version}` : `draft:new:${sheetEntry.id}:v${sheetEntry.version}`}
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
