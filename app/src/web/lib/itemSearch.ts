import type { Item } from "../../shared/domain";

// アイテムを言葉で絞り込む（画面の中だけで行う）。
// 全角・半角（ＧＵ と GU、ｶﾀｶﾅ とカタカナ）と大文字・小文字の違いは見ない。
// 空白で区切った言葉は、すべてがどれかの項目に含まれるものだけを残す

type SearchableItem = Pick<Item, "brand" | "name" | "color" | "subcategory" | "note">;

// 比べる前にそろえる（NFKC で全角・半角をそろえ、小文字にする）
export const normalizeSearch = (text: string): string => text.normalize("NFKC").toLowerCase();

// 言葉を空白で分ける。空なら空の配列
export const searchWords = (query: string): string[] => normalizeSearch(query).split(/\s+/).filter(Boolean);

export function matchItem(item: SearchableItem, query: string): boolean {
  const words = searchWords(query);
  if (words.length === 0) return true;
  const haystack = normalizeSearch([item.brand, item.name, item.color, item.subcategory, item.note].filter(Boolean).join("\n"));
  return words.every((word) => haystack.includes(word));
}
