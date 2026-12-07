import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach } from "vitest";

// 参照される側が後になる順（消すときに外部キーの制約に当たらない順）
const TABLES = [
  "wear_items", "wears", "worn_photos", "slots", "look_seasons", "look_tags", "looks", "drafts", "inbox", "items", "api_keys", "product_images", "activity",
] as const;

// 各テストファイルの前に、テーブル定義をローカルの D1 に適用する
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// テストどうしでデータが混ざらないよう、毎回すべての行と、OAuth の保存内容を消す
beforeEach(async () => {
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  const { keys } = await env.OAUTH_KV.list();
  await Promise.all(keys.map((key) => env.OAUTH_KV.delete(key.name)));
});
