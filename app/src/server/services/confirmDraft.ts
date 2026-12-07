import { AppError, notFound } from "../errors";
import { type ParsedDraftPayload, draftPayloadSchema, firstIssue } from "../validation";
import type { InboxService } from "./inboxService";

// 登録案を確定し、コーデ・枠・新しいアイテムを 1 回の処理でまとめて作成する。
// - 途中で失敗した場合は何も作成しない（D1 の batch は全体が 1 つのトランザクション）
// - 同じ登録案を 2 回確定しても、コーデは 1 件しか作成しない（looks.draft_id が一意）
export class ConfirmDraft {
  constructor(
    private readonly db: D1Database,
    private readonly inbox: InboxService,
  ) {}

  async call(draftId: string): Promise<{ lookId: string }> {
    const draft = await this.inbox.findDraft(draftId);
    if (!draft) throw notFound("登録案");
    if (draft.status === "confirmed" && draft.look_id) return { lookId: draft.look_id };
    if (draft.status !== "open") throw new AppError(409, "破棄した登録案は登録できない");

    const parsed = draftPayloadSchema.safeParse(JSON.parse(draft.payload));
    if (!parsed.success) throw new AppError(400, firstIssue(parsed.error));

    const inboxRow = await this.db
      .prepare("SELECT image_key FROM inbox WHERE id = ?1")
      .bind(draft.inbox_id)
      .first<{ image_key: string | null }>();
    if (!inboxRow) throw notFound("未整理の画像");

    const lookId = crypto.randomUUID();
    try {
      await this.db.batch(this.statements(draftId, draft.inbox_id, lookId, inboxRow.image_key, parsed.data));
    } catch (e) {
      // ほぼ同時に 2 回押された場合: 先に確定した側のコーデを返す
      const again = await this.inbox.findDraft(draftId);
      if (again?.status === "confirmed" && again.look_id) return { lookId: again.look_id };
      if (e instanceof Error && e.message.includes("FOREIGN KEY")) {
        throw new AppError(409, "登録案が指しているアイテムが見つからない。登録案を修正してから登録する");
      }
      throw e;
    }
    return { lookId };
  }

  private statements(
    draftId: string,
    inboxId: string,
    lookId: string,
    imageKey: string | null,
    payload: ParsedDraftPayload,
  ): D1PreparedStatement[] {
    const statements: D1PreparedStatement[] = [];
    const itemIds: string[] = [];

    for (const item of payload.items) {
      if ("existingItemId" in item) {
        itemIds.push(item.existingItemId);
        continue;
      }
      const id = crypto.randomUUID();
      itemIds.push(id);
      // アイテムの絵は、スクショの中の範囲が分かっているときだけスクショを指す
      statements.push(
        this.db
          .prepare(
            `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, image_key, crop_x, crop_y, crop_w, crop_h)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
          )
          .bind(
            id, item.category, item.subcategory, item.brand, item.name, item.color, item.size, item.price, item.productUrl,
            item.crop ? imageKey : null,
            item.crop?.x ?? null, item.crop?.y ?? null, item.crop?.w ?? null, item.crop?.h ?? null,
          ),
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO looks (id, title, source_account, source_url, image_key, crop_x, crop_y, crop_w, crop_h, draft_id)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        )
        .bind(
          lookId, payload.title, payload.sourceAccount, payload.sourceUrl, imageKey,
          payload.crop.x, payload.crop.y, payload.crop.w, payload.crop.h, draftId,
        ),
    );
    for (const season of payload.seasons) {
      statements.push(this.db.prepare("INSERT INTO look_seasons (look_id, season) VALUES (?1, ?2)").bind(lookId, season));
    }
    itemIds.forEach((itemId, position) => {
      statements.push(
        this.db
          .prepare("INSERT INTO slots (id, look_id, item_id, position) VALUES (?1, ?2, ?3, ?4)")
          .bind(crypto.randomUUID(), lookId, itemId, position),
      );
    });
    statements.push(
      this.db
        .prepare("UPDATE drafts SET status = 'confirmed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
        .bind(draftId),
      // 未確定の登録案が残っていれば「登録案あり」のまま、無ければ「登録済み」にする
      this.db
        .prepare(
          `UPDATE inbox SET version = version + 1,
             status = CASE WHEN EXISTS (SELECT 1 FROM drafts WHERE inbox_id = ?1 AND status = 'open') THEN 'drafted' ELSE 'registered' END
           WHERE id = ?1`,
        )
        .bind(inboxId),
    );
    return statements;
  }
}
