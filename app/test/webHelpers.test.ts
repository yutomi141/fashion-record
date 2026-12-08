import { describe, expect, it } from "vitest";
import { shortDate, wearText } from "../src/web/lib/format";
import { matchItem } from "../src/web/lib/itemSearch";
import { applyTrim, findTrim, NO_TRIM } from "../src/web/lib/coverTrim";
import { neighborIds, sortLooks, SWIPE_MIN_PX, swipeDirection, wornAgo } from "../src/web/lib/lookList";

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

describe("表紙の帯外し（findTrim）", () => {
  const WIDTH = 40;
  const HEIGHT = 100;
  // 行ごとの色を決める関数から、RGBA の画素を作る
  const paint = (pixel: (x: number, y: number) => number): Uint8ClampedArray => {
    const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y += 1) {
      for (let x = 0; x < WIDTH; x += 1) {
        const value = pixel(x, y);
        const index = (y * WIDTH + x) * 4;
        data[index] = value;
        data[index + 1] = value;
        data[index + 2] = value;
        data[index + 3] = 255;
      }
    }
    return data;
  };
  // 写真らしい部分（ばらつきのある模様）
  const photo = (x: number, y: number) => 60 + ((x * 37 + y * 53) % 140);

  it("上下の黒い帯と、帯の中の文字の列を外す", () => {
    const data = paint((x, y) => {
      // 上の 6 行は黒、7〜9 行目はステータスバーの白い文字、10〜14 行目は黒
      if (y < 6) return 0;
      if (y < 10) return x % 5 === 0 ? 255 : 0;
      if (y < 15) return 0;
      // 下の 20 行は黒（投稿の下の画面）
      if (y >= 80) return 5;
      return photo(x, y);
    });
    const trim = findTrim(data, WIDTH, HEIGHT);
    expect(trim.top).toBeCloseTo(0.16);
    expect(trim.bottom).toBeCloseTo(0.21);
    expect(trim.left).toBe(0);
    expect(trim.right).toBe(0);
  });

  it("写真のすぐ上のアカウント名の行も、細い黒い帯で分かれていれば外す", () => {
    const data = paint((x, y) => {
      if (y < 6) return 0;
      // 6〜9 行目はアカウント名、10〜11 行目は細い黒い帯
      if (y < 10) return x < 20 ? 220 : 0;
      if (y < 12) return 0;
      return photo(x, y);
    });
    const trim = findTrim(data, WIDTH, HEIGHT);
    expect(trim.top).toBeCloseTo(0.13);
    expect(trim.bottom).toBe(0);
  });

  it("左右の白い余白も外す", () => {
    const data = paint((x, y) => (x < 4 || x >= 36 ? 250 : photo(x, y)));
    const trim = findTrim(data, WIDTH, HEIGHT);
    expect(trim.left).toBeCloseTo(0.125);
    expect(trim.right).toBeCloseTo(0.125);
    expect(trim.top).toBe(0);
  });

  it("灰色の壁のような平らな写真の地は外さない", () => {
    const data = paint((x, y) => (y < 30 ? 128 : photo(x, y)));
    expect(findTrim(data, WIDTH, HEIGHT)).toEqual(NO_TRIM);
  });

  it("全体が平らなら外さない", () => {
    expect(findTrim(paint(() => 0), WIDTH, HEIGHT)).toEqual(NO_TRIM);
  });

  it("残る部分が小さすぎるなら外さない", () => {
    const data = paint((x, y) => (y >= 40 && y < 70 ? photo(x, y) : 0));
    expect(findTrim(data, WIDTH, HEIGHT)).toEqual(NO_TRIM);
  });

  it("外す割合で範囲を内側に縮める", () => {
    const rect = applyTrim({ x: 0.1, y: 0.2, w: 0.8, h: 0.5 }, { top: 0.1, bottom: 0.2, left: 0.25, right: 0 });
    expect(rect.x).toBeCloseTo(0.3);
    expect(rect.y).toBeCloseTo(0.25);
    expect(rect.w).toBeCloseTo(0.6);
    expect(rect.h).toBeCloseTo(0.35);
  });
});

describe("コーデの一覧の並べ替え・最後に着た日・前後・払い", () => {
  const looks = [
    { id: "a", lastWornOn: "2026-12-01" },
    { id: "b", lastWornOn: null },
    { id: "c", lastWornOn: "2026-11-20" },
    { id: "d", lastWornOn: null },
    { id: "e", lastWornOn: "2026-12-01" },
  ];

  it("着てない順は、まだ着ていないものが先、あとは古い順。同じなら元の並び", () => {
    expect(sortLooks(looks, "unworn").map((look) => look.id)).toEqual(["b", "d", "c", "a", "e"]);
    expect(sortLooks(looks, "added").map((look) => look.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("最後に着た日は、今日・昨日・N日前、30 日より前は日付", () => {
    const format = (ymd: string) => `[${ymd}]`;
    expect(wornAgo(null, "2026-12-08", format)).toBe("まだ着ていない");
    expect(wornAgo("2026-12-08", "2026-12-08", format)).toBe("今日着た");
    expect(wornAgo("2026-12-07", "2026-12-08", format)).toBe("昨日着た");
    expect(wornAgo("2026-11-08", "2026-12-08", format)).toBe("30日前に着た");
    expect(wornAgo("2026-11-07", "2026-12-08", format)).toBe("[2026-11-07]に着た");
  });

  it("前後のコーデは一覧の並びで決め、端や一覧に無いときは null", () => {
    const ids = ["a", "b", "c"];
    expect(neighborIds(ids, "b")).toEqual({ prev: "a", next: "c" });
    expect(neighborIds(ids, "a")).toEqual({ prev: null, next: "b" });
    expect(neighborIds(ids, "c")).toEqual({ prev: "b", next: null });
    expect(neighborIds(ids, "x")).toEqual({ prev: null, next: null });
  });

  it("横に十分動き、縦の動きより十分大きいときだけ移る", () => {
    expect(swipeDirection(-SWIPE_MIN_PX, 0)).toBe("next");
    expect(swipeDirection(SWIPE_MIN_PX, 10)).toBe("prev");
    expect(swipeDirection(-(SWIPE_MIN_PX - 1), 0)).toBeNull();
    expect(swipeDirection(-100, 80)).toBeNull();
  });
});
