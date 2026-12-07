import app from "./app";
import { providerFor, publicOrigin } from "./oauth";
import { pruneActivity } from "./services/activityLog";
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
  // 毎日の仕事（wrangler.jsonc の triggers.crons）: 自動バックアップと、古い操作の記録の削除。
  // 片方が失敗しても、もう片方は行う。どちらかが失敗したら最後に投げて、Cron の失敗として記録させる
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runDailyJobs(env, new Date(controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;

// 毎日の仕事を順に行う。失敗はログに残して次へ進み、最後にまとめて投げる
export async function runDailyJobs(env: Env, now: Date): Promise<void> {
  const failures: string[] = [];
  try {
    const result = await new AutoBackupService(env.DB, env.IMAGES).run(now);
    console.log(`自動バックアップ ${result.date}: 画像 ${result.copiedImages} 枚を写し、古い控え ${result.removedBackups} 件を消した`);
  } catch (e) {
    console.error("自動バックアップに失敗した", e);
    failures.push("自動バックアップ");
  }
  try {
    const removed = await pruneActivity(env.DB, now);
    console.log(`操作の記録: 古い記録 ${removed} 件を消した`);
  } catch (e) {
    console.error("古い操作の記録を消せなかった", e);
    failures.push("操作の記録の削除");
  }
  if (failures.length > 0) throw new Error(`毎日の仕事のうち、${failures.join("・")}に失敗した`);
}
