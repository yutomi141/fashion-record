import { useEffect, useRef, useState } from "react";

// PC で、画面のどこへ画像を落としても未整理に入れる。
// 落とした画像はここに預け、未整理の画面が受け取って送る（送る途中の表示は未整理の画面が出す）
const DROPPED = "fukulog:dropped-files";
let queued: File[] = [];

// 預けた画像を受け取る（受け取ったら空にする）
export function takeDroppedFiles(): File[] {
  const files = queued;
  queued = [];
  return files;
}

// 画像を受け取れるようになったとき・新しく落とされたときに onFiles を呼ぶ
export function useDroppedFiles(onFiles: (files: File[]) => void): void {
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  useEffect(() => {
    const take = () => {
      const files = takeDroppedFiles();
      if (files.length > 0) onFilesRef.current(files);
    };
    take();
    window.addEventListener(DROPPED, take);
    return () => window.removeEventListener(DROPPED, take);
  }, []);
}

const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes("Files") ?? false;

// 画面全体で落とした画像を受け取り、未整理へ移って渡す。ドラッグ中かを返す（重ねる案内に使う）
export function useGlobalImageDrop(): boolean {
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    // 子の要素に出入りするたびに enter / leave が来るので、数えて 0 になったら外れたとみなす
    let depth = 0;
    const onEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth += 1;
      setDragging(true);
    };
    const onLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onOver = (event: DragEvent) => {
      // 既定の動き（ブラウザで画像を開く）を止める
      if (hasFiles(event)) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      const files = [...(event.dataTransfer?.files ?? [])].filter((file) => file.type.startsWith("image/"));
      if (files.length === 0) return;
      queued = [...queued, ...files];
      if (location.hash !== "#/inbox") location.hash = "#/inbox";
      window.dispatchEvent(new Event(DROPPED));
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
  return dragging;
}
