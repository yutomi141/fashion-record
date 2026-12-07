import type { ItemSummary } from "../../shared/domain";

// 登録案の画面で使う、登録済みのアイテム（名前の表示と、同じアイテムの候補に使う）
export type KnownItem = ItemSummary;
export type ItemsById = Map<string, KnownItem>;

export const itemsById = (items: KnownItem[] | undefined): ItemsById => new Map((items ?? []).map((item) => [item.id, item]));
