// コーデの一覧 → 詳細で、押したカードの表紙が詳細の写真へそのまま大きくなる移り変わり（View Transitions API）。
// 対応していないブラウザと「視差効果を減らす」設定では何もせず、今までどおり切り替わる

// 一覧のカードと詳細の写真に同じ名前を付けると、ブラウザが 2 つをつないで動かす
const COVER_NAME = "look-cover";
// 詳細の写真が描かれるのを待つ上限。データの読み込みが遅いときは待たずに切り替える（画面を止めない）
const WAIT_LIMIT_MS = 350;
// 詳細の写真（styles.css の .detail-photo .look-photo に同じ名前を付けている）
const DETAIL_COVER = ".detail-photo .look-photo";

function canTransition(): boolean {
  // 型の上では常にあるが、古いブラウザには無い
  if (typeof (document as Partial<Document>).startViewTransition !== "function") return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// 詳細の写真が DOM に入るまで待つ（上限つき）。描画が止まっているあいだも動くよう、MutationObserver で見る
function waitForDetailCover(): Promise<void> {
  return new Promise((resolve) => {
    if (document.querySelector(DETAIL_COVER)) return resolve();
    const done = () => {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    };
    const observer = new MutationObserver(() => {
      if (document.querySelector(DETAIL_COVER)) done();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(done, WAIT_LIMIT_MS);
  });
}

// カードを押したときに呼ぶ。移り変わりを始めたら true（呼んだ側はリンクの既定の動きを止める）
export function openLookWithCover(href: string, cover: HTMLElement | null): boolean {
  if (!cover || !canTransition()) return false;
  cover.style.setProperty("view-transition-name", COVER_NAME);
  try {
    const transition = document.startViewTransition(async () => {
      // 古い画面の写しを撮り終えてから名前を外す（新しい画面で同じ名前が 2 つにならないように）
      cover.style.removeProperty("view-transition-name");
      location.hash = href;
      await waitForDetailCover();
    });
    transition.finished.catch(() => undefined);
    return true;
  } catch {
    cover.style.removeProperty("view-transition-name");
    return false;
  }
}
