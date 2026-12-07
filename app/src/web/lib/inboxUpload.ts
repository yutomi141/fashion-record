import { api } from "./api";
import { resizeImage } from "./resizeImage";

export type InboxUploadResult = { done: number; failures: string[] };

// 写真を未整理に入れる（未整理の画面と、アイテムの登録の入口で共通）。
// 1 枚ずつ縮小して順に送る。1 枚が失敗しても残りは続け、失敗の理由はサーバーの文のまま返す
export async function uploadToInbox(files: File[], onProgress: (message: string) => void): Promise<InboxUploadResult> {
  const failures: string[] = [];
  let done = 0;
  for (const file of files) {
    onProgress(`${done + 1}/${files.length} 枚目を送信中`);
    try {
      const image = await resizeImage(file);
      await api.upload(image.blob, image.width, image.height);
      done += 1;
    } catch (e) {
      failures.push(e instanceof Error ? e.message : `${file.name} を送れなかった`);
    }
  }
  onProgress("");
  return { done, failures };
}
