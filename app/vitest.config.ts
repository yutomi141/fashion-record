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
        // AUTH_MODE=dev は、アドレスが localhost のテストでだけ本人確認を省く
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, AUTH_MODE: "dev" } },
      }),
    ],
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
  };
});
