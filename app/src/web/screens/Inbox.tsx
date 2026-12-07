import { type ChangeEvent, useState } from "react";
import { CATEGORY_LABEL, type Draft, INBOX_STATUS_LABEL, type InboxEntry, SEASON_LABEL, type Season } from "../../shared/domain";
import { StatusMessage, itemSpec } from "../components/parts";
import { api } from "../lib/api";
import { useLoad } from "../lib/hooks";
import { resizeImage } from "../lib/resizeImage";
import { DraftForm } from "./DraftForm";

const MONTH_TO_SEASON: Season[] = ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"];

function DraftCard({ draft, onConfirm, busy }: { draft: Draft; onConfirm: () => void; busy: boolean }) {
  const { payload } = draft;
  return (
    <div className="proposal">
      <div className="proposal-title">{payload.title}</div>
      <div className="detail-src">
        {payload.sourceAccount ? <span>@{payload.sourceAccount}</span> : null}
        <span className="season-on">{payload.seasons.map((s) => SEASON_LABEL[s]).join("・")}</span>
      </div>
      {payload.items.map((item, index) =>
        "existingItemId" in item ? (
          <div className="item-row plain" key={index}>
            <div className="item-name">登録済みのアイテム</div>
          </div>
        ) : (
          <div className="item-row plain" key={index}>
            <div>
              <div className="item-cat">{CATEGORY_LABEL[item.category]}</div>
              <div className="item-name">
                {item.brand ? <b>{item.brand}</b> : null}
                {item.name}
              </div>
              <div className="item-spec">{itemSpec({ color: item.color ?? null, size: item.size ?? null, price: item.price ?? null })}</div>
            </div>
          </div>
        ),
      )}
      {draft.status === "confirmed" && draft.lookId ? (
        <a className="link" href={`#/look/${encodeURIComponent(draft.lookId)}`}>
          登録したコーデを見る
        </a>
      ) : (
        <div className="actions">
          <button type="button" className="btn primary" onClick={onConfirm} disabled={busy}>
            {busy ? "登録中" : "この内容で登録"}
          </button>
        </div>
      )}
    </div>
  );
}

export function Inbox({ onChanged }: { onChanged: () => void }) {
  const { data, error, loading, reload } = useLoad(() => api.inbox(), "inbox");
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const refresh = () => {
    reload();
    onChanged();
  };

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0) return;
    const failures: string[] = [];
    let done = 0;
    // 1 枚ずつ順に送る。1 枚が失敗しても残りは続ける
    for (const file of files) {
      setProgress(`${done + 1}/${files.length} 枚目を送信中`);
      try {
        const image = await resizeImage(file);
        await api.upload(image.blob, image.width, image.height);
        done += 1;
      } catch (e) {
        failures.push(e instanceof Error ? e.message : `${file.name} を送れなかった`);
      }
    }
    setProgress("");
    setNotice([`${done} 枚を未整理に入れた`, ...failures]);
    refresh();
  }

  async function confirm(draftId: string) {
    if (confirming) return;
    setConfirming(draftId);
    try {
      await api.confirmDraft(draftId);
      setNotice(["コーデを登録した"]);
    } catch (e) {
      setNotice([e instanceof Error ? e.message : "登録できなかった"]);
    } finally {
      setConfirming(null);
      refresh();
    }
  }

  const pending = data?.inbox.filter((entry) => entry.status !== "registered") ?? [];
  const registered = (data?.inbox.length ?? 0) - pending.length;
  const editingEntry: InboxEntry | undefined = data?.inbox.find((entry) => entry.id === editing);

  return (
    <>
      <header className="page-head">
        <h1>未整理</h1>
      </header>
      <p className="page-note">スクショを入れておく場所。登録案を作って、確認してから登録する。</p>
      <label className={`upload ${progress ? "busy" : ""}`}>
        {progress || "スクショを追加"}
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
      {data && pending.length === 0 ? <p className="empty">未整理のスクショは無い</p> : null}
      {pending.map((entry) => (
        <section className="inbox-item" key={entry.id}>
          <div className={`inbox-state ${entry.status === "drafted" ? "ready" : ""}`}>{INBOX_STATUS_LABEL[entry.status]}</div>
          <div className="waiting">
            {entry.imageUrl ? <img src={entry.imageUrl} alt="アップロードしたスクショ" loading="lazy" /> : <div className="no-image">画像なし</div>}
            <div>
              {entry.drafts.map((draft) => (
                <DraftCard key={draft.id} draft={draft} busy={confirming === draft.id} onConfirm={() => confirm(draft.id)} />
              ))}
              <button type="button" className="btn small" onClick={() => setEditing(entry.id)}>
                {entry.drafts.length === 0 ? "手で登録案を作る" : "この画像からもう 1 件作る"}
              </button>
            </div>
          </div>
        </section>
      ))}
      {registered > 0 ? <p className="page-note tail">登録済み {registered} 枚</p> : null}

      <div className={`scrim ${editingEntry ? "open" : ""}`} onClick={() => setEditing(null)} />
      <aside className={`sheet ${editingEntry ? "open" : ""}`} aria-hidden={!editingEntry}>
        {editingEntry ? (
          <DraftForm
            key={editingEntry.id}
            defaultSeason={MONTH_TO_SEASON[new Date().getMonth()] ?? "spring"}
            onCancel={() => setEditing(null)}
            onSubmit={async (payload) => {
              await api.createDraft(editingEntry.id, payload);
              setEditing(null);
              setNotice(["登録案を保存した。内容を確かめて「この内容で登録」を押す"]);
              refresh();
            }}
          />
        ) : null}
      </aside>
    </>
  );
}
