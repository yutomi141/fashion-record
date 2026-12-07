import { applyD1Migrations, env } from "cloudflare:test";

// 各テストファイルの前に、テーブル定義をローカルの D1 に適用する
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
