import app from "./app";
import { providerFor, publicOrigin } from "./oauth";

// 入口。すべての要求は、まず OAuth のライブラリを通る。
// - /mcp: Bearer（OAuth のトークンか API キー）を検証してから、MCP の処理へ渡す
// - /.well-known/*、/oauth/token、/oauth/register: ライブラリが応答する
// - それ以外: 画面用の API・画像・認可画面（app.ts）へ渡す
const defaultHandler = { fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx) };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(publicOrigin(request, env), defaultHandler).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
