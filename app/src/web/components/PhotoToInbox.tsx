import { type ChangeEvent, useState } from "react";
import { notifyDataChanged } from "../lib/hooks";
import { uploadToInbox } from "../lib/inboxUpload";

// 「写真を入れて AI に読み取らせる」入口（要件定義書 4.5）。
// 服や商品ページの写真を未整理に入れ、次に AI へ何を頼むかを示す。登録案は AI が作り、確定は未整理の画面で行う
export function PhotoToInbox() {
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState<string[]>([]);
  const busy = progress !== "";

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0 || busy) return;
    setNotice([]);
    const { done, failures } = await uploadToInbox(files, setProgress);
    const lines = done > 0 ? [`${done} 枚を未整理に入れた。Claude か Muse に「未整理を片付けて」と頼むと、アイテムの登録案を作る。`] : [];
    setNotice([...lines, ...failures]);
    // 下のタブの未整理の枚数と、未整理の画面を新しくする
    if (done > 0) notifyDataChanged();
  }

  return (
    <div className="ai-photo">
      <p className="lead">買った服の写真や、商品ページ・購入履歴のスクショを入れると、AI が内容を読み取って登録案を作る。</p>
      <div className="file-row">
        <label className={`file-pick ${busy ? "disabled" : ""}`}>
          {progress || "写真を未整理に入れる"}
          <input type="file" accept="image/*" multiple onChange={onFiles} disabled={busy} />
        </label>
      </div>
      {notice.length > 0 ? (
        <div className="ai-photo-notice" role="status">
          {notice.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <a className="link" href="#/inbox">
            未整理を開く
          </a>
        </div>
      ) : null}
    </div>
  );
}
