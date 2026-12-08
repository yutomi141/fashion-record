-- 「枠だけ」のアイテムの印。コーデの詳細の「枠だけ足す」で、種類だけを選んで作った、写真の無い「気になる」アイテム。
-- コーデの揃った数を正しく数えるための枠の代わりなので、アイテムの一覧・選ぶ画面・AI の検索と照合には出さない。
-- 写真を付けた・所有にしたときは、ふつうのアイテムになったとみなして 0 に戻す
ALTER TABLE items ADD COLUMN frame INTEGER NOT NULL DEFAULT 0 CHECK (frame IN (0, 1));

-- この印の前に「枠だけ足す」で作ったアイテムにも付ける。
-- 名前を入れなかった枠は、名前が種類の名前のまま（所有しておらず、写真・ブランド・商品ページ・値段・メモが無い）
UPDATE items SET frame = 1
WHERE owned = 0 AND image_key IS NULL AND brand IS NULL AND product_url IS NULL AND price IS NULL AND note IS NULL
  AND name = CASE category
    WHEN 'outer' THEN 'アウター' WHEN 'tops' THEN 'トップス' WHEN 'inner' THEN 'インナー' WHEN 'pants' THEN 'パンツ'
    WHEN 'shoes' THEN 'シューズ' WHEN 'bag' THEN 'バッグ' WHEN 'acc' THEN 'アクセサリー' END;
