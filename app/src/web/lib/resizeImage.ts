import { UPLOAD_MAX_SIDE } from "../../shared/domain";

const JPEG_QUALITY = 0.88;

export type ResizedImage = { blob: Blob; width: number; height: number };

// アップロードの前に、長辺が上限を超える画像を縮小する。上限以下ならそのまま送る
export async function resizeImage(file: File): Promise<ResizedImage> {
  if (!file.type.startsWith("image/")) throw new Error(`${file.name} は画像ではない`);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name} を読み込めない`);
  }
  try {
    const scale = Math.min(1, UPLOAD_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const keepsOriginal = scale === 1 && ["image/jpeg", "image/png", "image/webp"].includes(file.type);
    if (keepsOriginal) return { blob: file, width: bitmap.width, height: bitmap.height };

    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("この端末では画像を縮小できない");
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    if (!blob) throw new Error(`${file.name} を縮小できない`);
    return { blob, width, height };
  } finally {
    bitmap.close();
  }
}
