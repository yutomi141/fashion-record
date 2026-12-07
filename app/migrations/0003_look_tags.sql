-- タグ（要件定義書 3・5）: コーデに付ける自由な言葉。写真アプリのアルバム分けを残すために使う。
-- 1 つのコーデに複数付けられ、同じコーデに同じタグは 1 回だけ。
-- tag_key は全角半角・大文字小文字・前後の空白の違いをそろえた照合用の値（src/shared/tags.ts の tagKey）。
-- label は表示用で、入力された表記のまま持つ。コーデを消すとタグも消える
CREATE TABLE look_tags (
  look_id TEXT NOT NULL REFERENCES looks (id) ON DELETE CASCADE,
  tag_key TEXT NOT NULL,
  label TEXT NOT NULL,
  -- コーデの中での並び（付けた順）
  position INTEGER NOT NULL,
  PRIMARY KEY (look_id, tag_key)
);
-- タグでの絞り込みと、タグごとの件数の集計に使う
CREATE INDEX look_tags_key ON look_tags (tag_key);
