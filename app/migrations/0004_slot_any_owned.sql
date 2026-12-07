-- 「手持ちのどれか」（要件定義書 4.2）: お手本の代わりに、手持ちのどれかで合わせる枠の印。
-- 靴のように、日によって手持ちのどれかを合わせるものを、代用のアイテムを登録せずに揃った数へ入れるために使う。
-- 1 のときは特定の代用のアイテムを持たない（substitute_item_id は NULL）。お手本を所有にすると 0 に戻す
ALTER TABLE slots ADD COLUMN any_owned INTEGER NOT NULL DEFAULT 0 CHECK (any_owned IN (0, 1));
