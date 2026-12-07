import { CATEGORY_LABEL, type Category } from "../../shared/domain";
import { type MatchTarget, findSameItem, isIdentified } from "../../shared/itemMatch";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import { type ParsedDraftPayload, type ParsedNewItem, draftPayloadSchema, firstIssue } from "../validation";
import { type InboxService, REFRESH_INBOX_SQL } from "./inboxService";
import { insertTagStatements } from "./lookTags";

type CandidateRow = MatchTarget & { image_key: string | null };

// 登録案の 1 行を、どのアイテムの枠にするか決めたもの
type Resolved =
  | { kind: "existing"; id: string }
  // ブランド・商品名・色が一致した登録済みのアイテムを使う。取り込んだ商品画像があれば、画像の無いアイテムにだけ付ける
  | { kind: "matched"; id: string; imageKey: string | null }
  | { kind: "new"; id: string; item: ParsedNewItem };

const itemLabel = (item: { brand?: string | null; name: string; category: Category }) =>
  [item.brand, item.name].filter(Boolean).join(" ") || CATEGORY_LABEL[item.category];

// 登録案を確定し、コーデ・枠・新しいアイテムを 1 回の処理でまとめて作成する。
// - 途中で失敗した場合は何も作成しない（D1 の batch は全体が 1 つのトランザクション）
// - 同じ登録案を 2 回確定しても、コーデは 1 件しか作成しない（looks.draft_id が一意）
// - 新しいアイテムのブランド・商品名・色がすべて入っていて、登録済みのアイテムと一致すれば、既存のものを使う（要件定義書 4.6）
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

    const resolved = this.resolve(parsed.data, await this.candidates(parsed.data));
    const lookId = crypto.randomUUID();
    try {
      await this.db.batch(this.statements(draftId, draft.inbox_id, lookId, inboxRow.image_key, parsed.data, resolved));
    } catch (e) {
      // ほぼ同時に 2 回押された場合: 先に確定した側のコーデを返す
      const again = await this.inbox.findDraft(draftId);
      if (again?.status === "confirmed" && again.look_id) return { lookId: again.look_id };
      if (isForeignKeyError(e)) {
        throw new AppError(409, "登録案が指しているアイテムが見つからない。登録案を修正してから登録する");
      }
      throw e;
    }
    return { lookId };
  }

  // 照合の相手になる登録済みのアイテム（3 つがすべて入っているもの）。照合する行が無ければ問い合わせない
  private async candidates(payload: ParsedDraftPayload): Promise<CandidateRow[]> {
    const needed = payload.items.some((item) => !("existingItemId" in item) && isIdentified(item));
    if (!needed) return [];
    const { results } = await this.db
      .prepare(
        `SELECT id, category, brand, name, color, image_key FROM items
         WHERE brand IS NOT NULL AND brand != '' AND color IS NOT NULL AND color != ''
         ORDER BY created_at, id`,
      )
      .all<CandidateRow>();
    return results;
  }

  private resolve(payload: ParsedDraftPayload, candidates: CandidateRow[]): Resolved[] {
    // 登録案の中で先に出た新しいアイテムとも照合する（同じ商品を 2 回書いた場合に 2 つ作らない）
    const created: (MatchTarget & { image_key: null })[] = [];
    const resolved = payload.items.map((item): Resolved => {
      if ("existingItemId" in item) return { kind: "existing", id: item.existingItemId };
      const same = findSameItem(item, candidates) ?? findSameItem(item, created);
      if (same) return { kind: "matched", id: same.id, imageKey: same.image_key === null ? item.imageKey : null };
      const id = crypto.randomUUID();
      created.push({ id, category: item.category, brand: item.brand, name: item.name, color: item.color, image_key: null });
      return { kind: "new", id, item };
    });

    // 1 つのコーデに同じアイテムの枠は 1 つだけ
    const seen = new Set<string>();
    resolved.forEach((entry, index) => {
      if (seen.has(entry.id)) {
        const item = payload.items[index];
        const label = item && !("existingItemId" in item) ? `「${itemLabel(item)}」` : "";
        throw new AppError(409, `同じアイテム${label}が 1 つのコーデに 2 回入っている。登録案を直してから登録する`);
      }
      seen.add(entry.id);
    });
    return resolved;
  }

  private statements(
    draftId: string,
    inboxId: string,
    lookId: string,
    inboxImageKey: string | null,
    payload: ParsedDraftPayload,
    resolved: Resolved[],
  ): D1PreparedStatement[] {
    const statements: D1PreparedStatement[] = [];

    for (const entry of resolved) {
      if (entry.kind === "matched" && entry.imageKey) {
        statements.push(this.db.prepare("UPDATE items SET image_key = ?2 WHERE id = ?1 AND image_key IS NULL").bind(entry.id, entry.imageKey));
      }
      if (entry.kind !== "new") continue;
      const { item } = entry;
      // アイテムの絵は、取り込んだ商品画像があればそれを使う。無ければ、スクショの中の範囲が分かっているときだけスクショを指す
      const useShot = !item.imageKey && item.crop !== null;
      const crop = useShot ? item.crop : null;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, image_key, crop_x, crop_y, crop_w, crop_h)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
          )
          .bind(
            entry.id, item.category, item.subcategory, item.brand, item.name, item.color, item.size, item.price, item.productUrl,
            item.imageKey ?? (useShot ? inboxImageKey : null),
            crop?.x ?? null, crop?.y ?? null, crop?.w ?? null, crop?.h ?? null,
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
          lookId, payload.title, payload.sourceAccount, payload.sourceUrl, inboxImageKey,
          payload.crop.x, payload.crop.y, payload.crop.w, payload.crop.h, draftId,
        ),
    );
    for (const season of payload.seasons) {
      statements.push(this.db.prepare("INSERT INTO look_seasons (look_id, season) VALUES (?1, ?2)").bind(lookId, season));
    }
    // 登録案のタグを引き継ぐ（タグを持つ前の登録案は、検証で空の配列になる）
    statements.push(...insertTagStatements(this.db, lookId, payload.tags));
    resolved.forEach((entry, position) => {
      statements.push(
        this.db
          .prepare("INSERT INTO slots (id, look_id, item_id, position) VALUES (?1, ?2, ?3, ?4)")
          .bind(crypto.randomUUID(), lookId, entry.id, position),
      );
    });
    statements.push(
      this.db.prepare(`UPDATE drafts SET status = 'confirmed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1`).bind(draftId),
      // 未確定の登録案が残っていれば「登録案あり」のまま、無ければ「登録済み」にする
      this.db.prepare(REFRESH_INBOX_SQL).bind(inboxId),
    );
    return statements;
  }
}
