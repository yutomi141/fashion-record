import { UPLOAD_MAX_SIDE, UPLOAD_TYPES } from "../../shared/domain";

const JPEG_QUALITY = 0.88;
// 透明を持ちうる種類。透明を保つ指定のときは、縮小しても PNG で送る
const ALPHA_TYPES = ["image/png", "image/webp"];

export type ResizedImage = { blob: Blob; width: number; height: number };
export type ResizeOptions = {
  // 背景が透明の画像（写真アプリの「被写体を切り抜く」で作った PNG など）の透明を保つ。アイテムの写真で使う
  keepTransparency?: boolean;
};

// アップロードの前に、長辺が上限を超える画像を縮小する。上限以下で送れる種類なら、そのまま送る。
// 縮小するときは JPEG にする。ただし keepTransparency の指定があり、元が PNG か WebP なら PNG にする
export async function resizeImage(file: File, options: ResizeOptions = {}): Promise<ResizedImage> {
  if (!file.type.startsWith("image/")) throw new Error(`${file.name} は画像ではない`);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name} を読み込めない`);
  }
  try {
    const scale = Math.min(1, UPLOAD_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const keepsOriginal = scale === 1 && (UPLOAD_TYPES as readonly string[]).includes(file.type);
    if (keepsOriginal) return { blob: file, width: bitmap.width, height: bitmap.height };

    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("この端末では画像を縮小できない");
    // キャンバスの初期値は透明なので、PNG で書き出せば透明が残る
    context.drawImage(bitmap, 0, 0, width, height);
    const asPng = options.keepTransparency === true && ALPHA_TYPES.includes(file.type);
    const blob = await new Promise<Blob | null>((resolve) =>
      asPng ? canvas.toBlob(resolve, "image/png") : canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
    );
    if (!blob) throw new Error(`${file.name} を縮小できない`);
    return { blob, width, height };
  } finally {
    bitmap.close();
  }
}
