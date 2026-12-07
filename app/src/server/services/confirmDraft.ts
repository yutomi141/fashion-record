import { CATEGORY_LABEL, type Category, type ConfirmDraftResponse } from "../../shared/domain";
import { type MatchTarget, findSameItem, isIdentified } from "../../shared/itemMatch";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import {
  type ParsedItemsDraftPayload,
  type ParsedLookDraftPayload,
  type ParsedNewItem,
  firstIssue,
  safeParseDraftPayload,
} from "../validation";
import { activityStatement } from "./activityLog";
import { NO_SUGGESTION } from "./substituteService";
import { type DraftRow, type InboxService, REFRESH_INBOX_SQL } from "./inboxService";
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

// 「登録案が未確定のまま」の条件（?1 は登録案の ID）。所有にする文と、アイテムだけの登録案のすべての文に付ける
const STILL_OPEN = "EXISTS (SELECT 1 FROM drafts WHERE id = ?1 AND status = 'open')";

// 登録案を確定する。アイテムだけの登録案は confirmItems（アイテムだけを作成する）。
// コーデの登録案は、コーデ・枠・新しいアイテムを 1 回の処理でまとめて作成する。
// - 途中で失敗した場合は何も作成しない（D1 の batch は全体が 1 つのトランザクション）
// - 同じ登録案を 2 回確定しても、コーデは 1 件しか作成しない（looks.draft_id が一意）
// - 新しいアイテムのブランド・商品名・色がすべて入っていて、登録済みのアイテムと一致すれば、既存のものを使う
// - 所有はアイテムごとに本人が選ぶ（どちらの種類も同じ）。既存のアイテムは所有にはするが、所有を外さない
export class ConfirmDraft {
  constructor(
    private readonly db: D1Database,
    private readonly inbox: InboxService,
  ) {}

  // owned は、登録案のアイテムごとの所有（並びは登録案の items と同じ。省くと、すべて気になる）。
  // substitutes は、コーデの登録案のアイテムごとの、本人が使うと決めた代用（null は使わない。省くと AI の候補をすべて使う）
  async call(draftId: string, owned?: boolean[], substitutes?: (string | null)[]): Promise<ConfirmDraftResponse> {
    const draft = await this.inbox.findDraft(draftId);
    if (!draft) throw notFound("登録案");
    if (draft.status === "confirmed") return this.alreadyConfirmed(draft);
    if (draft.status !== "open") throw new AppError(409, "破棄した登録案は登録できない");

    const parsed = safeParseDraftPayload(JSON.parse(draft.payload));
    if (!parsed.success) throw new AppError(400, firstIssue(parsed.error));

    const inboxRow = await this.db
      .prepare("SELECT image_key FROM inbox WHERE id = ?1")
      .bind(draft.inbox_id)
      .first<{ image_key: string | null }>();
    if (!inboxRow) throw notFound("未整理の画像");

    // 画面を開いた後に登録案が直されて点数が変わったら、所有の指定がずれるので断る
    if (owned !== undefined && owned.length !== parsed.data.items.length) {
      throw new AppError(409, "登録案の内容が変わったため、所有の指定と合わない。画面を開き直してから登録する");
    }
    if (parsed.data.kind === "items") return this.confirmItems(draft, parsed.data, inboxRow.image_key, owned);
    if (substitutes !== undefined && substitutes.length !== parsed.data.items.length) {
      throw new AppError(409, "登録案の内容が変わったため、代用の指定と合わない。画面を開き直してから登録する");
    }
    // 省いたら、AI の代用の候補をすべて使う
    const chosen = substitutes ?? parsed.data.items.map((item) => item.suggestedSubstituteId ?? null);
    return this.confirmLook(draft, parsed.data, inboxRow.image_key, owned, chosen);
  }

  // 確定済みの登録案をもう一度確定したとき。コーデなら前に作成したコーデを返し、アイテムだけなら何も作成しない
  private alreadyConfirmed(draft: DraftRow): ConfirmDraftResponse {
    if (draft.look_id) return { kind: "look", lookId: draft.look_id };
    return { kind: "items", created: 0, reused: 0, alreadyConfirmed: true };
  }

  private async confirmLook(
    draft: DraftRow,
    payload: ParsedLookDraftPayload,
    inboxImageKey: string | null,
    owned: boolean[] | undefined,
    substitutes: (string | null)[],
  ): Promise<ConfirmDraftResponse> {
    const draftId = draft.id;
    const resolved = this.resolve(payload, await this.candidates(payload.items));
    const lookId = crypto.randomUUID();
    try {
      await this.db.batch(this.statements(draftId, draft.inbox_id, lookId, inboxImageKey, payload, resolved, owned, substitutes));
    } catch (e) {
      // ほぼ同時に 2 回押された場合: 先に確定した側のコーデを返す
      const again = await this.inbox.findDraft(draftId);
      if (again?.status === "confirmed" && again.look_id) return { kind: "look", lookId: again.look_id };
      if (isForeignKeyError(e)) {
        throw new AppError(409, "登録案が指しているアイテムが見つからない。登録案を修正してから登録する");
      }
      throw e;
    }
    return { kind: "look", lookId };
  }

  // アイテムだけの登録案を確定する。アイテムだけを作成し、コーデは作成しない。
  // - 所有は本人が選んだもの（省いたアイテムは気になる）
  // - 絵は、取り込んだ商品画像 → 未整理のスクショの範囲 → 範囲が無ければスクショの全体
  // - 登録済みと同じ商品は作成せず、画像が無ければ画像だけを付け、所有を選んでいれば所有にする（所有は外さない）
  // - どの文も「登録案が未確定のまま」を条件にし、1 回の batch で流す。ほぼ同時に 2 回押されても、
  //   後から流れた側は何も作成しない（D1 の batch は 1 つのトランザクションで、順に流れる）
  private async confirmItems(
    draft: DraftRow,
    payload: ParsedItemsDraftPayload,
    inboxImageKey: string | null,
    owned: boolean[] | undefined,
  ): Promise<ConfirmDraftResponse> {
    const candidates = await this.candidates(payload.items);
    const statements: D1PreparedStatement[] = [];
    // 登録案の中で先に出た新しいアイテムとも照合する（同じ商品を 2 回書いた場合に 2 つ作らない）
    const created: (MatchTarget & { image_key: null })[] = [];
    const ownedIds = new Set<string>();
    // 作成したアイテムと、既存のものを使ったアイテム（操作の記録に残す）
    const touchedIds = new Set<string>();
    let reused = 0;

    payload.items.forEach((item, index) => {
      const wantsOwned = owned?.[index] === true;
      const picture = this.itemPicture(item, inboxImageKey);
      const existing = findSameItem(item, candidates);
      if (existing) {
        reused += 1;
        touchedIds.add(existing.id);
        if (existing.image_key === null && picture.key) {
          statements.push(
            this.db
              .prepare(
                `UPDATE items SET image_key = ?3, crop_x = ?4, crop_y = ?5, crop_w = ?6, crop_h = ?7
                 WHERE id = ?2 AND image_key IS NULL AND ${STILL_OPEN}`,
              )
              .bind(draft.id, existing.id, picture.key, picture.crop?.x ?? null, picture.crop?.y ?? null, picture.crop?.w ?? null, picture.crop?.h ?? null),
          );
          // 同じ登録案の中で、同じ既存のアイテムに 2 回目の画像を付けない
          existing.image_key = picture.key;
        }
        if (wantsOwned) ownedIds.add(existing.id);
        return;
      }
      const duplicate = findSameItem(item, created);
      if (duplicate) {
        if (wantsOwned) ownedIds.add(duplicate.id);
        return;
      }
      const id = crypto.randomUUID();
      created.push({ id, category: item.category, brand: item.brand, name: item.name, color: item.color, image_key: null });
      touchedIds.add(id);
      if (wantsOwned) ownedIds.add(id);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, image_key, crop_x, crop_y, crop_w, crop_h, owned)
             SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 0 WHERE ${STILL_OPEN}`,
          )
          .bind(
            draft.id, id, item.category, item.subcategory, item.brand, item.name, item.color, item.size, item.price, item.productUrl,
            picture.key, picture.crop?.x ?? null, picture.crop?.y ?? null, picture.crop?.w ?? null, picture.crop?.h ?? null,
          ),
      );
    });

    statements.push(...this.ownedStatements(draft.id, ownedIds));

    // 確定の前に流し、未確定のときだけ記録する
    statements.push(
      activityStatement(
        this.db,
        {
          type: "draft_confirmed",
          actor: "owner",
          inboxId: draft.inbox_id,
          draftId: draft.id,
          itemIds: [...touchedIds],
          detail: { kind: "items", created: created.map((c) => c.id), reused: [...touchedIds].filter((id) => !created.some((c) => c.id === id)) },
        },
        "EXISTS (SELECT 1 FROM drafts WHERE id = ?8 AND status = 'open')",
        draft.id,
      ),
    );
    const confirmIndex = statements.length;
    statements.push(
      this.db.prepare(`UPDATE drafts SET status = 'confirmed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND status = 'open'`).bind(draft.id),
      // 未確定の登録案が残っていれば「登録案あり」のまま、無ければ「登録済み」にする
      this.db.prepare(REFRESH_INBOX_SQL).bind(draft.inbox_id),
    );
    const results = await this.db.batch(statements);
    if (!results[confirmIndex]?.meta.changes) {
      // 先に確定か破棄をした側がある。この batch は何も作成していない
      const again = await this.inbox.findDraft(draft.id);
      if (again?.status === "confirmed") return this.alreadyConfirmed(again);
      throw new AppError(409, "破棄した登録案は登録できない");
    }
    return { kind: "items", created: created.length, reused, alreadyConfirmed: false };
  }

  // 既存のアイテムを所有にする文。所有の切り替え（ItemService.setOwned）と同じく、
  // そのアイテムをお手本にしている枠の代用と「手持ちのどれか」と代用の候補を解除する。どれも「登録案が未確定のまま」を条件にする
  private ownedStatements(draftId: string, ids: Iterable<string>): D1PreparedStatement[] {
    return [...ids].flatMap((id) => [
      this.db.prepare(`UPDATE items SET owned = 1 WHERE id = ?2 AND ${STILL_OPEN}`).bind(draftId, id),
      this.db
        .prepare(
          `UPDATE slots SET substitute_item_id = NULL, any_owned = 0
           WHERE item_id = ?2 AND (substitute_item_id IS NOT NULL OR any_owned = 1) AND ${STILL_OPEN}`,
        )
        .bind(draftId, id),
      // お手本そのもので揃うので、代用の候補も消す
      this.db.prepare(`UPDATE slots SET ${NO_SUGGESTION} WHERE item_id = ?2 AND suggested_substitute_id IS NOT NULL AND ${STILL_OPEN}`).bind(draftId, id),
    ]);
  }

  // アイテムだけの登録案のアイテムの絵。取り込んだ商品画像があればそれを使い、無ければ未整理のスクショを指す。
  // スクショの中の範囲が無ければ、スクショの全体（範囲は null）を絵にする
  private itemPicture(item: ParsedNewItem, inboxImageKey: string | null): { key: string | null; crop: ParsedNewItem["crop"] } {
    if (item.imageKey) return { key: item.imageKey, crop: null };
    if (!inboxImageKey) return { key: null, crop: null };
    return { key: inboxImageKey, crop: item.crop };
  }

  // 照合の相手になる登録済みのアイテム（3 つがすべて入っているもの）。照合する行が無ければ問い合わせない
  private async candidates(items: ParsedLookDraftPayload["items"] | ParsedItemsDraftPayload["items"]): Promise<CandidateRow[]> {
    const needed = items.some((item) => !("existingItemId" in item) && isIdentified(item));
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

  private resolve(payload: ParsedLookDraftPayload, candidates: CandidateRow[]): Resolved[] {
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
    payload: ParsedLookDraftPayload,
    resolved: Resolved[],
    owned: boolean[] | undefined,
    substitutes: (string | null)[],
  ): D1PreparedStatement[] {
    const statements: D1PreparedStatement[] = [];
    // 所有を選んだ既存のアイテム（登録済みを指す行と、同じ商品として既存のものを使う行）。気になるを選んでも所有は外さない
    const ownedExisting = new Set<string>();

    resolved.forEach((entry, index) => {
      const wantsOwned = owned?.[index] === true;
      if (entry.kind === "matched" && entry.imageKey) {
        statements.push(this.db.prepare("UPDATE items SET image_key = ?2 WHERE id = ?1 AND image_key IS NULL").bind(entry.id, entry.imageKey));
      }
      if (entry.kind !== "new") {
        if (wantsOwned) ownedExisting.add(entry.id);
        return;
      }
      const { item } = entry;
      // アイテムの絵は、取り込んだ商品画像があればそれを使う。無ければ、スクショの中の範囲が分かっているときだけスクショを指す
      const useShot = !item.imageKey && item.crop !== null;
      const crop = useShot ? item.crop : null;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO items (id, category, subcategory, brand, name, color, size, price, product_url, image_key, crop_x, crop_y, crop_w, crop_h, owned)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
          )
          .bind(
            entry.id, item.category, item.subcategory, item.brand, item.name, item.color, item.size, item.price, item.productUrl,
            item.imageKey ?? (useShot ? inboxImageKey : null),
            crop?.x ?? null, crop?.y ?? null, crop?.w ?? null, crop?.h ?? null,
            wantsOwned ? 1 : 0,
          ),
      );
    });
    // 登録案を確定済みにする文より前に流す（「未確定のまま」を条件にしている）
    statements.push(...this.ownedStatements(draftId, ownedExisting));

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
      const slotId = crypto.randomUUID();
      statements.push(
        this.db
          .prepare("INSERT INTO slots (id, look_id, item_id, position) VALUES (?1, ?2, ?3, ?4)")
          .bind(slotId, lookId, entry.id, position),
      );
      // 本人が使うと決めた代用を付ける。代用の割り当て（SubstituteService.assign）と同じ条件を batch の中で確かめ直し、
      // 満たさなければ（代用が手持ちでなくなった・お手本を所有にした・種類が違う・無いアイテム）付けずに進める
      const substitute = substitutes[position] ?? null;
      if (substitute !== null && substitute !== entry.id && owned?.[position] !== true) {
        statements.push(
          this.db
            .prepare(
              `UPDATE slots SET substitute_item_id = ?2
               WHERE id = ?1 AND item_id != ?2 AND any_owned = 0
                 AND EXISTS (SELECT 1 FROM items m WHERE m.id = slots.item_id AND m.owned = 0
                   AND m.category = (SELECT c.category FROM items c WHERE c.id = ?2 AND c.owned = 1))`,
            )
            .bind(slotId, substitute),
        );
      }
    });
    statements.push(
      this.db.prepare(`UPDATE drafts SET status = 'confirmed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1`).bind(draftId),
      // 未確定の登録案が残っていれば「登録案あり」のまま、無ければ「登録済み」にする
      this.db.prepare(REFRESH_INBOX_SQL).bind(inboxId),
      activityStatement(this.db, {
        type: "draft_confirmed",
        actor: "owner",
        inboxId,
        draftId,
        lookIds: [lookId],
        itemIds: resolved.map((entry) => entry.id),
        detail: { kind: "look", created: resolved.filter((entry) => entry.kind === "new").map((entry) => entry.id) },
      }),
    );
    return statements;
  }
}
