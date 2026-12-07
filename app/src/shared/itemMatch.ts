import type { Category } from "./domain";

// 同じアイテムの判定（要件定義書 4.6）。サーバーの確定と、画面の候補の表示の両方で使う。
// - ブランド・商品名・色の 3 つがすべて入っていて一致すれば、同じアイテムとみなす（サイズは見ない）
// - 3 つのどれかが空なら、自動では同じにしない。似たアイテムを候補として出し、本人が選ぶ

type Identity = { brand?: string | null; name: string; color?: string | null };
export type MatchTarget = Identity & { id: string; category: Category };

// 全角と半角・大文字と小文字・前後の空白の違いを同じとみなすためにそろえる
export function normalizeText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

const SEPARATOR = "\u001f";

// 3 つがすべて入っているときだけ、照合に使う文字列を返す
export function identityKey(item: Identity): string | null {
  const parts = [item.brand, item.name, item.color].map(normalizeText);
  return parts.every((part) => part !== "") ? parts.join(SEPARATOR) : null;
}

export const isIdentified = (item: Identity): boolean => identityKey(item) !== null;

// 3 つが一致する登録済みのアイテム。複数あれば先に並んでいるものを使う
export function findSameItem<T extends MatchTarget>(item: Identity, candidates: readonly T[]): T | null {
  const key = identityKey(item);
  if (key === null) return null;
  return candidates.find((candidate) => identityKey(candidate) === key) ?? null;
}

// 名前の近さ（2 文字ずつの組の重なり。0〜1）
function bigrams(text: string): Set<string> {
  const compact = text.replace(/\s/g, "");
  const set = new Set<string>();
  if (compact.length === 1) set.add(compact);
  for (let i = 0; i < compact.length - 1; i += 1) set.add(compact.slice(i, i + 2));
  return set;
}

export function nameSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na.includes(nb) || nb.includes(na)) return 1;
  const ga = bigrams(na);
  const gb = bigrams(nb);
  let shared = 0;
  for (const gram of ga) if (gb.has(gram)) shared += 1;
  return (2 * shared) / (ga.size + gb.size);
}

// 名前が近いとみなす下限
export const NAME_SIMILARITY_MIN = 0.4;
export const SIMILAR_LIMIT = 5;

// 似た登録済みのアイテム: 同じ種類で、ブランドが同じか、名前が近いもの。近い順
export function similarItems<T extends MatchTarget>(
  item: Identity & { category: Category },
  candidates: readonly T[],
  limit: number = SIMILAR_LIMIT,
): T[] {
  const brand = normalizeText(item.brand);
  return candidates
    .filter((candidate) => candidate.category === item.category)
    .map((candidate) => {
      const sameBrand = brand !== "" && normalizeText(candidate.brand) === brand;
      const similarity = nameSimilarity(item.name, candidate.name);
      return { candidate, sameBrand, similarity };
    })
    .filter(({ sameBrand, similarity }) => sameBrand || similarity >= NAME_SIMILARITY_MIN)
    .sort((a, b) => Number(b.sameBrand) - Number(a.sameBrand) || b.similarity - a.similarity)
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}
