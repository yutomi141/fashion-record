import type { Category } from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { type Actor, activityStatement } from "./activityLog";

type SlotRow = { id: string; item_id: string; model_category: Category; model_owned: number };
type CandidateRow = { id: string; category: Category; owned: number };
type SuggestSlotRow = SlotRow & { look_id: string; substitute_item_id: string | null; any_owned: number };

// 代用の候補を消すときの列の値（UPDATE slots SET の後ろに置く）。
// 代用を割り当てた・「手持ちのどれか」にした・お手本を所有にした・候補のアイテムの所有を外した・アイテムを消したときに消す
export const NO_SUGGESTION = "suggested_substitute_id = NULL, suggested_at = NULL, suggested_note = NULL";

// 代用の候補の結果
export type SubstituteSuggestionResult = { slotId: string; lookId: string; modelItemId: string; itemId: string; note: string | null };

// 枠への代用の割り当てと解除。
// 代用に選べるのは「所有している」「お手本と同じ種類」「お手本そのものではない」アイテムだけ。
// 代用のアイテムを決めずに「手持ちのどれか」で合わせる印も、ここで付け外しする（代用とどちらか一方だけ）
export class SubstituteService {
  constructor(private readonly db: D1Database) {}

  async assign(slotId: string, itemId: string): Promise<void> {
    const [slotResult, candidateResult] = await this.db.batch([
      this.db
        .prepare(
          `SELECT sl.id, sl.item_id, i.category AS model_category, i.owned AS model_owned
           FROM slots sl JOIN items i ON i.id = sl.item_id WHERE sl.id = ?1`,
        )
        .bind(slotId),
      this.db.prepare("SELECT id, category, owned FROM items WHERE id = ?1").bind(itemId),
    ]);
    const slot = (slotResult?.results as SlotRow[] | undefined)?.[0];
    if (!slot) throw notFound("枠");
    const candidate = (candidateResult?.results as CandidateRow[] | undefined)?.[0];
    if (!candidate) throw notFound("代用にするアイテム");

    if (candidate.id === slot.item_id) throw new AppError(400, "お手本のアイテムそのものは代用にできない");
    if (slot.model_owned === 1) throw new AppError(409, "お手本のアイテムを所有している枠には代用を割り当てられない");
    if (candidate.owned !== 1) throw new AppError(409, "代用にできるのは所有しているアイテムだけ");
    if (candidate.category !== slot.model_category) throw new AppError(409, "代用にできるのは、お手本と同じ種類のアイテムだけ");

    // 確かめた後に所有や種類が変わった場合に備え、同じ条件を満たすときだけ書き換える
    const result = await this.db
      .prepare(
        `UPDATE slots SET substitute_item_id = ?2, any_owned = 0, ${NO_SUGGESTION}
         WHERE id = ?1 AND item_id != ?2
           AND EXISTS (SELECT 1 FROM items m WHERE m.id = slots.item_id AND m.owned = 0
             AND m.category = (SELECT c.category FROM items c WHERE c.id = ?2 AND c.owned = 1))`,
      )
      .bind(slotId, itemId)
      .run();
    if (!result.meta.changes) throw new AppError(409, "アイテムの状態が変わったため代用を割り当てられなかった。もう一度選び直す");
  }

  // 「手持ちのどれか」で合わせる。お手本を所有している枠には付けない（お手本そのもので揃うため）。
  // 代用のアイテムが割り当ててあれば外す
  async assignAnyOwned(slotId: string): Promise<void> {
    const result = await this.db
      .prepare(
        `UPDATE slots SET substitute_item_id = NULL, any_owned = 1, ${NO_SUGGESTION}
         WHERE id = ?1 AND EXISTS (SELECT 1 FROM items m WHERE m.id = slots.item_id AND m.owned = 0)`,
      )
      .bind(slotId)
      .run();
    if (result.meta.changes) return;
    const exists = await this.db.prepare("SELECT 1 AS found FROM slots WHERE id = ?1").bind(slotId).first();
    if (!exists) throw notFound("枠");
    throw new AppError(409, "お手本のアイテムを所有している枠には「手持ちのどれか」を付けられない");
  }

  // 代用の候補を出す（AI の suggest_substitute）。代用にはしない（使うかは本人が決める）。前の候補は置き換える。
  // 出せるのは、お手本を所有しておらず、代用も「手持ちのどれか」も付いていない枠に、代用の割り当てと同じ条件
  // （所有している・お手本と同じ種類・お手本そのものではない）のアイテムだけ。候補を出せたときだけ、同じ batch で記録する
  async suggest(slotId: string, itemId: string, note: string | null, actor: Actor): Promise<SubstituteSuggestionResult> {
    const [slotResult, candidateResult] = await this.db.batch([
      this.db
        .prepare(
          `SELECT sl.id, sl.look_id, sl.item_id, sl.substitute_item_id, sl.any_owned, i.category AS model_category, i.owned AS model_owned
           FROM slots sl JOIN items i ON i.id = sl.item_id WHERE sl.id = ?1`,
        )
        .bind(slotId),
      this.db.prepare("SELECT id, category, owned FROM items WHERE id = ?1").bind(itemId),
    ]);
    const slot = (slotResult?.results as SuggestSlotRow[] | undefined)?.[0];
    if (!slot) throw notFound("枠");
    const candidate = (candidateResult?.results as CandidateRow[] | undefined)?.[0];
    if (!candidate) throw notFound("代用の候補のアイテム");

    if (candidate.id === slot.item_id) throw new AppError(400, "お手本のアイテムそのものは代用の候補にできない");
    if (slot.model_owned === 1) throw new AppError(409, "お手本のアイテムを本人が所有している枠には、代用の候補は要らない");
    if (slot.substitute_item_id !== null) throw new AppError(409, "この枠にはもう代用が付いている。候補は出せない");
    if (slot.any_owned === 1) throw new AppError(409, "この枠は「手持ちのどれか」で合わせることになっている。候補は出せない");
    if (candidate.owned !== 1) throw new AppError(409, "代用の候補にできるのは、本人が所有しているアイテムだけ");
    if (candidate.category !== slot.model_category) throw new AppError(409, "代用の候補にできるのは、お手本と同じ種類のアイテムだけ");

    // 確かめた後に状態が変わった場合に備え、同じ条件を満たすときだけ書き換える。記録は書き換えた日時が一致するときだけ足す
    const at = new Date().toISOString();
    const [updated] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE slots SET suggested_substitute_id = ?2, suggested_at = ?3, suggested_note = ?4
           WHERE id = ?1 AND item_id != ?2 AND substitute_item_id IS NULL AND any_owned = 0
             AND EXISTS (SELECT 1 FROM items m WHERE m.id = slots.item_id AND m.owned = 0
               AND m.category = (SELECT c.category FROM items c WHERE c.id = ?2 AND c.owned = 1))`,
        )
        .bind(slotId, itemId, at, note),
      activityStatement(
        this.db,
        { type: "substitute_suggested", actor, lookIds: [slot.look_id], itemIds: [slot.item_id, itemId], detail: { slotId, note } },
        "(SELECT suggested_at FROM slots WHERE id = ?8) = ?9 AND (SELECT suggested_substitute_id FROM slots WHERE id = ?8) = ?10",
        slotId,
        at,
        itemId,
      ),
    ]);
    if (!updated?.meta.changes) throw new AppError(409, "アイテムか枠の状態が変わったため、候補を出せなかった。search_looks で取り直す");
    return { slotId, lookId: slot.look_id, modelItemId: slot.item_id, itemId, note };
  }

  // 代用の候補を外す（本人の「外す」）。候補が無くても、枠があれば何もせずに終える
  async dismissSuggestion(slotId: string): Promise<void> {
    const result = await this.db.prepare(`UPDATE slots SET ${NO_SUGGESTION} WHERE id = ?1`).bind(slotId).run();
    if (!result.meta.changes) throw notFound("枠");
  }

  // 代用も「手持ちのどれか」も外し、お手本だけの枠に戻す
  async clear(slotId: string): Promise<void> {
    const result = await this.db.prepare("UPDATE slots SET substitute_item_id = NULL, any_owned = 0 WHERE id = ?1").bind(slotId).run();
    if (!result.meta.changes) throw notFound("枠");
  }
}
