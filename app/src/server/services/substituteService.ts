import type { Category } from "../../shared/domain";
import { AppError, notFound } from "../errors";

type SlotRow = { id: string; item_id: string; model_category: Category; model_owned: number };
type CandidateRow = { id: string; category: Category; owned: number };

// 枠への代用の割り当てと解除。
// 代用に選べるのは「所有している」「お手本と同じ種類」「お手本そのものではない」アイテムだけ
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
        `UPDATE slots SET substitute_item_id = ?2
         WHERE id = ?1 AND item_id != ?2
           AND EXISTS (SELECT 1 FROM items m WHERE m.id = slots.item_id AND m.owned = 0
             AND m.category = (SELECT c.category FROM items c WHERE c.id = ?2 AND c.owned = 1))`,
      )
      .bind(slotId, itemId)
      .run();
    if (!result.meta.changes) throw new AppError(409, "アイテムの状態が変わったため代用を割り当てられなかった。もう一度選び直す");
  }

  async clear(slotId: string): Promise<void> {
    const result = await this.db.prepare("UPDATE slots SET substitute_item_id = NULL WHERE id = ?1").bind(slotId).run();
    if (!result.meta.changes) throw notFound("枠");
  }
}
