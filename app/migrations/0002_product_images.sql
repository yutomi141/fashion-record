-- 商品画像の取り込みの記録（要件定義書 4.7「商品画像の取り込み」）。
-- AI が同じ URL で取り込みを繰り返しても、再取得せずに前の結果を返すために使う。
-- 取り込んだ画像（items/<uuid>）は、この行が持ち主になる。アイテムは参照するだけなので、
-- アイテムの画像を置き換えても、ここに記録のある画像は消さない
CREATE TABLE product_images (
  -- AI が渡した URL（URL として正規化したもの）
  url TEXT PRIMARY KEY,
  image_key TEXT NOT NULL UNIQUE,
  -- 実際に画像を取得した URL（商品ページなら og:image の先）
  image_url TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
