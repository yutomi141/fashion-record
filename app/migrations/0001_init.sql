-- ふくログのテーブル定義（要件定義書 5）

-- アイテム: 服や小物 1 点。複数のコーデで共有する
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('outer', 'tops', 'inner', 'pants', 'shoes', 'bag', 'acc')),
  subcategory TEXT,
  brand TEXT,
  name TEXT NOT NULL,
  color TEXT,
  size TEXT,
  price INTEGER CHECK (price IS NULL OR price >= 0),
  product_url TEXT,
  image_key TEXT,
  -- 画像の中でこのアイテムが写っている範囲（元の画像に対する割合）
  crop_x REAL, crop_y REAL, crop_w REAL, crop_h REAL,
  owned INTEGER NOT NULL DEFAULT 0 CHECK (owned IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 未整理: アップロードしたが、まだコーデとして登録していないスクショ
CREATE TABLE inbox (
  id TEXT PRIMARY KEY,
  image_key TEXT,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'drafted', 'registered', 'discarded')),
  -- 登録案が作成・修正されるたびに増える番号。AI が古い内容を上書きしないために使う
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 登録案: 未整理の 1 枚から作る、コーデ 1 件分の下書き
CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inbox (id),
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'discarded')),
  edited_by_owner INTEGER NOT NULL DEFAULT 0 CHECK (edited_by_owner IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX drafts_inbox ON drafts (inbox_id);

-- コーデ
CREATE TABLE looks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_account TEXT,
  source_url TEXT,
  image_key TEXT,
  crop_x REAL NOT NULL DEFAULT 0,
  crop_y REAL NOT NULL DEFAULT 0,
  crop_w REAL NOT NULL DEFAULT 1,
  crop_h REAL NOT NULL DEFAULT 1,
  -- 登録案から作ったコーデは、元の登録案を持つ。同じ登録案から 2 件作られないよう一意にする
  draft_id TEXT UNIQUE REFERENCES drafts (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE look_seasons (
  look_id TEXT NOT NULL REFERENCES looks (id) ON DELETE CASCADE,
  season TEXT NOT NULL CHECK (season IN ('spring', 'summer', 'autumn', 'winter')),
  PRIMARY KEY (look_id, season)
);
CREATE INDEX look_seasons_season ON look_seasons (season);

-- 枠: コーデの中の「お手本のアイテム 1 点」の位置。代用を 1 点割り当てられる
CREATE TABLE slots (
  id TEXT PRIMARY KEY,
  look_id TEXT NOT NULL REFERENCES looks (id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items (id),
  substitute_item_id TEXT REFERENCES items (id),
  position INTEGER NOT NULL
);
CREATE INDEX slots_look ON slots (look_id);
CREATE INDEX slots_item ON slots (item_id);
CREATE INDEX slots_substitute ON slots (substitute_item_id);

-- 着た写真
CREATE TABLE worn_photos (
  id TEXT PRIMARY KEY,
  look_id TEXT NOT NULL REFERENCES looks (id) ON DELETE CASCADE,
  image_key TEXT NOT NULL,
  worn_on TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- AI から接続するための API キー。キーそのものは保存せず、ハッシュだけを持つ
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);
