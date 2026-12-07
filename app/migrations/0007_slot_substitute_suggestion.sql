-- 代用の候補（AI の suggest_substitute）。AI は候補を出すだけで、代用にするかは本人が決める（「使う」か「外す」）。
-- suggested_substitute_id は候補の手持ちのアイテム、suggested_at は出した日時、suggested_note は AI の補足。
-- 代用を割り当てた・「手持ちのどれか」にした・お手本を所有にした・候補のアイテムの所有を外したときは、アプリが 3 つとも消す。
-- アイテムの削除でもアプリが消す（外部キーの ON DELETE SET NULL は、消し忘れたときの備え）
ALTER TABLE slots ADD COLUMN suggested_substitute_id TEXT REFERENCES items (id) ON DELETE SET NULL;
ALTER TABLE slots ADD COLUMN suggested_at TEXT;
ALTER TABLE slots ADD COLUMN suggested_note TEXT;
CREATE INDEX slots_suggested_substitute ON slots (suggested_substitute_id);
