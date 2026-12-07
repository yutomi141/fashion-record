import { INBOX_STATUS_LABEL } from "../../shared/domain";
import { InboxService } from "../services/inboxService";

// AI に公開するツール。要件定義書 4.7 の 6 つのうち、第2段では接続の検証用に 1 つだけ置く

export type Tool = {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  readOnly: boolean;
  run: (args: Record<string, unknown>, env: Env) => Promise<unknown>;
};

export const TOOLS: Tool[] = [
  {
    name: "list_inbox",
    description:
      "未整理（アップロード済みで、まだコーデとして登録していないスクショ）の一覧を返す。各行は ID・状態・登録案の更新番号・画像の大きさ・登録案の件数を持つ。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    run: async (_args, env) => {
      const inbox = await new InboxService(env.DB, env.IMAGES).list();
      return {
        inbox: inbox.map((entry) => ({
          id: entry.id,
          status: entry.status,
          statusLabel: INBOX_STATUS_LABEL[entry.status],
          version: entry.version,
          width: entry.width,
          height: entry.height,
          createdAt: entry.createdAt,
          openDrafts: entry.drafts.filter((d) => d.status === "open").length,
        })),
      };
    },
  },
];
