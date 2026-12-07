-- 同じ投稿のスクショ 2 枚（アカウント名などの画面が写った 1 枚と、全画面の 1 枚）を 1 件にまとめる。
-- まとめた側（情報用の 1 枚）は merged_into に、写真として使う未整理の ID を持ち、一覧には出さない。
-- まとめるのは AI が登録案を保存するとき（save_drafts の infoInboxId）。本人はアプリの「分ける」で戻せる。
-- 復元では未整理の行をまとめて入れるため、並び順で失敗しないよう外部キーは付けない（つながりはコードと復元の検証で確かめる）
ALTER TABLE inbox ADD COLUMN merged_into TEXT;
CREATE INDEX inbox_merged_into ON inbox (merged_into);
