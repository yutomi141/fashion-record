import { normalizeText } from "./itemMatch";

// タグ（要件定義書 3）。画面とサーバーの両方で使う。
// 全角と半角・大文字と小文字・前後の空白の違いは同じタグとみなす。表示は最初に入力された表記のまま

// 同じタグかどうかの照合に使う値
export const tagKey = (tag: string): string => normalizeText(tag);

// 前後の空白を除き、空のものと、同じタグの 2 回目以降を除く（先に出た表記を残す）
export function mergeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of tags) {
    const label = raw.trim();
    const key = tagKey(label);
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    merged.push(label);
  }
  return merged;
}

export const hasTag = (tags: readonly string[], tag: string): boolean => {
  const key = tagKey(tag);
  return tags.some((t) => tagKey(t) === key);
};
