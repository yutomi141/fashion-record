import { tagKey } from "../../shared/tags";

// コーデのタグを書き込む文。どれもほかの文と同じ batch に入れて流す。
// tags は検証済み（前後の空白を除き、同じタグをまとめ、上限を確かめたもの）を渡す

// 新しいコーデにタグを付ける
export function insertTagStatements(db: D1Database, lookId: string, tags: readonly string[]): D1PreparedStatement[] {
  return tags.map((label, position) =>
    db.prepare("INSERT INTO look_tags (look_id, tag_key, label, position) VALUES (?1, ?2, ?3, ?4)").bind(lookId, tagKey(label), label, position),
  );
}

// タグを置き換える。外したタグの行を消し、残るタグは表記と並びを書き換え、足したタグの行を作る
export function replaceTagStatements(db: D1Database, lookId: string, tags: readonly string[]): D1PreparedStatement[] {
  const keys = JSON.stringify(tags.map(tagKey));
  return [
    db.prepare("DELETE FROM look_tags WHERE look_id = ?1 AND tag_key NOT IN (SELECT value FROM json_each(?2))").bind(lookId, keys),
    ...tags.map((label, position) =>
      db
        .prepare(
          `INSERT INTO look_tags (look_id, tag_key, label, position) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (look_id, tag_key) DO UPDATE SET label = excluded.label, position = excluded.position`,
        )
        .bind(lookId, tagKey(label), label, position),
    ),
  ];
}
