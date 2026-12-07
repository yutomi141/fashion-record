import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // テストのたびに、migrations/ の内容をローカルの D1 に適用する
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // AUTH_MODE=dev は、アドレスが localhost のテストでだけ本人確認を省く。
        // IMAGE_URL_SECRET は、短時間 URL の署名を試すための試験用の値（本番の鍵ではない）
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, AUTH_MODE: "dev", IMAGE_URL_SECRET: "test-only-image-url-secret-0123456789abcdef" },
        },
      }),
    ],
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
  };
});
