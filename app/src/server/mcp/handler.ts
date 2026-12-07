import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "../errors";
import { TOOLS, type Tool, type ToolContext, ToolOutput } from "./tools";

// /mcp の本体。Streamable HTTP で、セッションに状態を持たない。
// 呼び出しごとに新しいサーバーを作るので、AI が毎回つなぎ直しても同じように動く

const SERVER_INFO = { name: "fukulog", version: "0.1.0" };
export const TOOLS_PAGE_SIZE = 50;

// ツールの一覧のページ送り。cursor は「何件目から」を表す
function decodeCursor(cursor: string | undefined, total: number): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isInteger(offset) || offset <= 0 || offset >= total) {
    throw new McpError(ErrorCode.InvalidParams, "cursor が正しくない");
  }
  return offset;
}

export function listToolsPage(tools: Tool[], cursor: string | undefined, pageSize: number = TOOLS_PAGE_SIZE) {
  const offset = decodeCursor(cursor, tools.length);
  const page = tools.slice(offset, offset + pageSize);
  const next = offset + pageSize;
  return {
    tools: page.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      // 読むだけか・元に戻せない変更をするか・外のサイトにアクセスするか。AI の側が、呼ぶ前の確認に使う
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.destructive ?? false, openWorldHint: tool.openWorld ?? false },
    })),
    ...(next < tools.length ? { nextCursor: String(next) } : {}),
  };
}

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

// ツールの失敗は、通信の失敗ではなく、結果の isError で返す
export async function callTool(tools: Tool[], name: string, args: Record<string, unknown>, context: ToolContext) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text" as const, text: `ツール「${name}」は無い` }] };
  try {
    const result = await tool.run(args, context);
    if (result instanceof ToolOutput) {
      const content: ToolContent[] = [
        { type: "text", text: JSON.stringify(result.data) },
        ...result.images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
      ];
      return { content };
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  } catch (e) {
    if (e instanceof AppError) return { isError: true, content: [{ type: "text" as const, text: e.message }] };
    console.error(`ツール ${name} が失敗した`, e);
    return { isError: true, content: [{ type: "text" as const, text: "サーバーでエラーが起きた。少し待ってから試す" }] };
  }
}

function buildServer(context: ToolContext): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async (request) => listToolsPage(TOOLS, request.params?.cursor));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(TOOLS, request.params.name, request.params.arguments ?? {}, context),
  );
  return server;
}

// ここに届く要求は、OAuth のライブラリが Bearer を検証し終えたものだけ
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "POST だけ受け付ける" }, id: null }), {
        status: 405,
        headers: { Allow: "POST", "Content-Type": "application/json" },
      });
    }
    // 短時間 URL に使う、公開しているアドレス（oauth.ts の publicOrigin と同じ決め方）
    const origin = env.PUBLIC_ORIGIN ?? new URL(request.url).origin;
    const server = buildServer({ env, origin });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    ctx.waitUntil(server.close());
    return response;
  },
};
