import app from "./app";
import { providerFor, publicOrigin } from "./oauth";
import { AutoBackupService } from "./services/autoBackupService";

// 入口。すべての要求は、まず OAuth のライブラリを通る。
// - /mcp: Bearer（OAuth のトークンか API キー）を検証してから、MCP の処理へ渡す
// - /.well-known/*、/oauth/token、/oauth/register: ライブラリが応答する
// - それ以外: 画面用の API・画像・認可画面（app.ts）へ渡す
const defaultHandler = { fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx) };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(publicOrigin(request, env), defaultHandler).fetch(request, env, ctx);
  },
  // 毎日の自動バックアップ（wrangler.jsonc の triggers.crons）。失敗したら投げて、Cron の失敗として記録させる
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const result = await new AutoBackupService(env.DB, env.IMAGES).run(new Date(controller.scheduledTime));
    console.log(`自動バックアップ ${result.date}: 画像 ${result.copiedImages} 枚を写し、古い控え ${result.removedBackups} 件を消した`);
  },
} satisfies ExportedHandler<Env>;
