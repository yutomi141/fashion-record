import { type KeyboardEvent, useState } from "react";
import { LIMITS } from "../../shared/domain";
import { hasTag, mergeTags, tagKey } from "../../shared/tags";
import { api } from "../lib/api";
import { useLoad } from "../lib/hooks";

// 候補として出すタグの数の上限
const SUGGESTION_LIMIT = 30;

// コーデのタグを付け外しする欄。入力欄に書いて「追加」で付け、すでに使っているタグは押すだけで付けられる。
// 付けたタグを押すと外す
export function TagEditor({ tags, onChange, disabled }: { tags: string[]; onChange: (tags: string[]) => void; disabled?: boolean }) {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const used = useLoad(() => api.tags(), "tag-editor");
  const full = tags.length >= LIMITS.tagsPerLook;

  function add(raw: string) {
    const label = raw.trim();
    if (label === "") return;
    if (label.length > LIMITS.tag) return setNote(`タグは 1 つ ${LIMITS.tag} 文字までにする`);
    if (hasTag(tags, label)) {
      setText("");
      return setNote(`「${label}」はもう付いている`);
    }
    if (full) return setNote(`タグは ${LIMITS.tagsPerLook} 個までにする`);
    onChange(mergeTags([...tags, label]));
    setText("");
    setNote("");
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // 日本語の変換を確定する Enter では追加しない。フォームの送信もしない
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    add(text);
  }

  // 入力中の文字を含むものを先に出す。付けたタグは出さない
  const query = tagKey(text);
  const suggestions = (used.data?.tags ?? [])
    .map((entry) => entry.tag)
    .filter((tag) => !hasTag(tags, tag) && (query === "" || tagKey(tag).includes(query)))
    .slice(0, SUGGESTION_LIMIT);

  return (
    <div className="field">
      <span>
        タグ（任意・{LIMITS.tagsPerLook} 個まで）　{tags.length > 0 ? `${tags.length} 個` : ""}
      </span>
      {tags.length > 0 ? (
        <div className="tag-chips">
          {tags.map((tag) => (
            <button key={tagKey(tag)} type="button" onClick={() => onChange(tags.filter((t) => t !== tag))} disabled={disabled} aria-label={`タグ「${tag}」を外す`}>
              {tag}
              <small>外す</small>
            </button>
          ))}
        </div>
      ) : null}
      <div className="tag-input">
        <input
          type="text"
          value={text}
          maxLength={LIMITS.tag}
          placeholder={full ? "これ以上は付けられない" : "例：セットアップ"}
          enterKeyHint="done"
          disabled={disabled || full}
          aria-label="タグを入力"
          onChange={(e) => {
            setText(e.target.value);
            setNote("");
          }}
          onKeyDown={onKeyDown}
        />
        <button type="button" className="btn small" onClick={() => add(text)} disabled={disabled || full || text.trim() === ""}>
          追加
        </button>
      </div>
      {note ? <p className="field-note">{note}</p> : null}
      {suggestions.length > 0 && !full ? (
        <div className="tag-suggest">
          <span className="field-note">使ったタグ</span>
          {suggestions.map((tag) => (
            <button key={tagKey(tag)} type="button" onClick={() => add(tag)} disabled={disabled}>
              {tag}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
