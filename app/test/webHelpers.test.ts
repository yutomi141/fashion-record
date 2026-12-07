import { describe, expect, it } from "vitest";
import { shortDate, wearText } from "../src/web/lib/format";
import { matchItem } from "../src/web/lib/itemSearch";

// 画面の中だけで使う、アイテムの言葉での絞り込みと、着た回数の表示を確かめる
const item = { brand: "ＧＵ", name: "タックワイドパンツ", color: "ﾁｬｺｰﾙ", subcategory: null, note: "丈は長め" };

describe("matchItem（アイテムの言葉での絞り込み）", () => {
  it("全角・半角と大文字・小文字の違いを見ずに合わせる", () => {
    expect(matchItem(item, "gu")).toBe(true);
    expect(matchItem(item, "チャコール")).toBe(true);
    expect(matchItem(item, "ワイド")).toBe(true);
  });

  it("メモも探し、空白で区切った言葉はすべて含むものだけ残す", () => {
    expect(matchItem(item, "長め")).toBe(true);
    expect(matchItem(item, "GU　パンツ")).toBe(true);
    expect(matchItem(item, "GU シャツ")).toBe(false);
  });

  it("空の言葉ならすべて残す", () => {
    expect(matchItem(item, "  ")).toBe(true);
  });
});

describe("着た回数の表示", () => {
  const now = new Date("2026-12-07T03:00:00Z");

  it("今年は月と日だけ、ほかの年は年も出す", () => {
    expect(shortDate("2026-12-01", now)).toBe("12月1日");
    expect(shortDate("2025-03-09", now)).toBe("2025年3月9日");
  });

  it("着ていなければ「まだ着ていない」", () => {
    expect(wearText({ wearCount: 0, lastWornOn: null })).toBe("まだ着ていない");
    expect(wearText({ wearCount: 3, lastWornOn: null })).toBe("着た 3 回");
  });
});
