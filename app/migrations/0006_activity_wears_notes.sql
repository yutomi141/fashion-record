-- 操作の記録・着た記録・メモ・未整理の破棄の提案。

-- 操作の記録（AI の list_activity で読む）。だれ（本人か AI か）が、いつ、何をしたかを 1 行ずつ持つ。
-- ログなので書き出しと復元には含めず、復元したら消す（中身がデータと合わなくなるため）。毎日の Cron で 90 日より古い行を消す。
-- item_ids と look_ids は ID の JSON の配列、detail は種類ごとの補足（JSON か NULL）
CREATE TABLE activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  type TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('owner', 'agent')),
  inbox_id TEXT,
  draft_id TEXT,
  item_ids TEXT NOT NULL DEFAULT '[]',
  look_ids TEXT NOT NULL DEFAULT '[]',
  detail TEXT
);
CREATE INDEX activity_at ON activity (at);

-- 未整理の破棄の提案（AI の suggest_discard_inbox）。提案だけで、破棄はしない。破棄するかは本人が決める
ALTER TABLE inbox ADD COLUMN discard_reason TEXT CHECK (discard_reason IN ('duplicate', 'mistake', 'other'));
ALTER TABLE inbox ADD COLUMN discard_note TEXT;
ALTER TABLE inbox ADD COLUMN discard_suggested_at TEXT;

-- メモ。コーデは着方のメモ、アイテムはサイズ感などのメモ。本人だけが書ける（AI は読むだけ）
ALTER TABLE looks ADD COLUMN note TEXT;
ALTER TABLE items ADD COLUMN note TEXT;

-- 着た記録: ある日に着た 1 回分。コーデを着た日はコーデを持ち、アイテムだけを着た日はコーデを持たない。
-- コーデを消しても記録は残す（look_id を NULL にする。アイテムの無い記録はコードで消す）
CREATE TABLE wears (
  id TEXT PRIMARY KEY,
  -- 着た日（YYYY-MM-DD、日本時間）
  worn_on TEXT NOT NULL,
  look_id TEXT REFERENCES looks (id) ON DELETE SET NULL,
  note TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('owner', 'agent')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX wears_worn_on ON wears (worn_on);
CREATE INDEX wears_look ON wears (look_id);
-- 同じ日に同じコーデの記録は 1 つだけ（2 回目は前の記録に足す）
CREATE UNIQUE INDEX wears_look_day ON wears (look_id, worn_on) WHERE look_id IS NOT NULL;

-- 着た記録で実際に着たアイテム
CREATE TABLE wear_items (
  wear_id TEXT NOT NULL REFERENCES wears (id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  PRIMARY KEY (wear_id, item_id)
);
CREATE INDEX wear_items_item ON wear_items (item_id);

-- 日付のある着た写真から、着た記録を作る（コーデと日付の組ごとに 1 つ）
INSERT INTO wears (id, worn_on, look_id, note, actor, created_at)
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
    || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  p.worn_on, p.look_id, NULL, 'owner', MIN(p.created_at)
FROM worn_photos p
WHERE p.worn_on IS NOT NULL
GROUP BY p.look_id, p.worn_on;

-- 着たアイテムは、着た記録の規則と同じく枠ごとに決める（今の所有と代用で決める）:
-- 代用があれば代用、無ければお手本を所有しているときだけお手本。「手持ちのどれか」とお手本を持っていない枠は入れない
INSERT OR IGNORE INTO wear_items (wear_id, item_id)
SELECT w.id, COALESCE(s.substitute_item_id, s.item_id)
FROM wears w
JOIN slots s ON s.look_id = w.look_id
JOIN items i ON i.id = s.item_id
WHERE s.substitute_item_id IS NOT NULL OR i.owned = 1;
