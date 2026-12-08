import type { SlotRemovalPreview } from "../../shared/domain";
import { NO_SUGGESTION } from "./substituteService";
import { AppError, notFound } from "../errors";
import { ItemService } from "./itemService";

const LAST_SLOT = "コーデには 1 点以上のアイテムが要るため、最後の 1 点は外せない。コーデごと消すときは、コーデの詳細の下の「削除」を使う";

type SlotInfo = { item_id: string; image_key: string | null; slot_count: number; deletes_item: number };

// 外したあとにアイテムも消すかの条件（items の行について、item はアイテムの id、slot は外す枠の id の式）。
// 所有しておらず、外す枠のほかに、お手本としても代用としても使っている枠が無い
const itemUnusedElsewhere = (item: string, slot: string) => `items.owned = 0 AND NOT EXISTS (
  SELECT 1 FROM slots o WHERE (o.item_id = ${item} OR o.substitute_item_id = ${item}) AND o.id != ${slot})`;

// 枠を「コーデから外す」・お手本を入れ替える。
// 外すと枠が消える（代用の割り当ても一緒に消える。代用にしていたアイテムは残す）。
// お手本のアイテムが、所有しておらず、ほかで使われていなければ、アイテムも一緒に削除する
export class SlotService {
  constructor(
    private readonly db: D1Database,
    private readonly images: R2Bucket,
  ) {}

  async preview(slotId: string): Promise<SlotRemovalPreview> {
    const info = await this.info(slotId);
    return { deletesItem: info.deletes_item === 1, lastSlot: info.slot_count <= 1 };
  }

  // 枠の削除とアイテムの削除は 1 回の batch で行う。
  // 確かめた後に状態が変わっていても、同じ条件を batch の中で確かめ直すので、使われているアイテムは消さない
  async remove(slotId: string): Promise<{ itemDeleted: boolean }> {
    const info = await this.info(slotId);
    if (info.slot_count <= 1) throw new AppError(409, LAST_SLOT);

    const [removed, deleted] = await this.db.batch([
      // 同じコーデにほかの枠が残るときだけ消す
      this.db
        .prepare("DELETE FROM slots WHERE id = ?1 AND (SELECT COUNT(*) FROM slots s WHERE s.look_id = slots.look_id) > 1")
        .bind(slotId),
      // 枠が消えたとき（同じ batch の前の文で消せたとき）だけ、アイテムを消す
      this.db
        .prepare(`DELETE FROM items WHERE id = ?1 AND ${itemUnusedElsewhere("?1", "?2")} AND NOT EXISTS (SELECT 1 FROM slots WHERE id = ?2)`)
        .bind(info.item_id, slotId),
    ]);
    const itemDeleted = (deleted?.meta.changes ?? 0) > 0;
    if (itemDeleted) await new ItemService(this.db, this.images).removeImageIfUnused(info.image_key);

    if (!removed?.meta.changes) {
      // 確かめた後に、ほかの枠が外されて最後の 1 点になった、または枠そのものが消えていた
      const still = await this.db.prepare("SELECT 1 AS found FROM slots WHERE id = ?1").bind(slotId).first();
      if (still) throw new AppError(409, LAST_SLOT);
      throw notFound("枠");
    }
    return { itemDeleted };
  }

  // 枠のお手本を、ほかの登録済みのアイテムに入れ替える。枠の位置はそのまま。
  // - 新しいお手本を所有している、または種類が違うときは、代用と「手持ちのどれか」を外す（所有のお手本には代用が要らない・代用は同じ種類だけ）
  // - AI の代用の候補は、お手本が変わるので外す
  // - 前のお手本は、「コーデから外す」と同じく、所有しておらずほかで使っていなければ削除する
  // 同じコーデにすでに入っているアイテム（お手本か代用。この枠の代用も含む）には入れ替えない。書き換えとアイテムの削除は 1 回の batch で行う
  async replace(slotId: string, itemId: string): Promise<{ itemDeleted: boolean }> {
    const info = await this.info(slotId);
    if (info.item_id === itemId) throw new AppError(400, "いまと同じアイテムには入れ替えられない");
    const next = await this.db.prepare("SELECT id FROM items WHERE id = ?1").bind(itemId).first<{ id: string }>();
    if (!next) throw notFound("入れ替えるアイテム");
    const inLook = await this.db
      .prepare(
        `SELECT 1 AS found FROM slots o
         WHERE o.look_id = (SELECT look_id FROM slots WHERE id = ?1) AND (o.item_id = ?2 OR o.substitute_item_id = ?2)`,
      )
      .bind(slotId, itemId)
      .first();
    if (inLook) throw new AppError(409, "そのアイテムは、このコーデにもう入っている");

    // ?1 枠、?2 新しいお手本、?3 前のお手本。前のお手本のままで、新しいお手本が同じコーデに入っていないときだけ書き換える
    const newOwned = "(SELECT owned FROM items WHERE id = ?2) = 1";
    const categoryChanged = "(SELECT category FROM items WHERE id = ?2) != (SELECT category FROM items WHERE id = ?3)";
    const [updated, deleted] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE slots SET
             substitute_item_id = CASE WHEN ${newOwned} OR ${categoryChanged} THEN NULL ELSE substitute_item_id END,
             any_owned = CASE WHEN ${newOwned} OR ${categoryChanged} THEN 0 ELSE any_owned END,
             item_id = ?2,
             ${NO_SUGGESTION}
           WHERE id = ?1 AND item_id = ?3
             AND NOT EXISTS (SELECT 1 FROM slots o WHERE o.look_id = slots.look_id AND (o.item_id = ?2 OR o.substitute_item_id = ?2))`,
        )
        .bind(slotId, itemId, info.item_id),
      // 書き換えられたとき（枠のお手本が新しいアイテムになったとき）だけ、前のお手本を消す
      this.db
        .prepare(
          `DELETE FROM items WHERE id = ?1 AND ${itemUnusedElsewhere("?1", "?2")}
             AND (SELECT item_id FROM slots WHERE id = ?2) = ?3
             AND NOT EXISTS (SELECT 1 FROM slots WHERE item_id = ?1 OR substitute_item_id = ?1)`,
        )
        .bind(info.item_id, slotId, itemId),
    ]);
    if (!updated?.meta.changes) throw new AppError(409, "枠かアイテムの状態が変わったため、入れ替えられなかった。もう一度選び直す");
    const itemDeleted = (deleted?.meta.changes ?? 0) > 0;
    if (itemDeleted) await new ItemService(this.db, this.images).removeImageIfUnused(info.image_key);
    return { itemDeleted };
  }

  // 枠のお手本のアイテム・その画像・同じコーデの枠の数・外すとアイテムも消えるかを、1 回の問い合わせで取る
  private async info(slotId: string): Promise<SlotInfo> {
    const row = await this.db
      .prepare(
        `SELECT sl.item_id, i.image_key,
           (SELECT COUNT(*) FROM slots s WHERE s.look_id = sl.look_id) AS slot_count,
           EXISTS (SELECT 1 FROM items WHERE items.id = sl.item_id AND ${itemUnusedElsewhere("sl.item_id", "sl.id")}) AS deletes_item
         FROM slots sl JOIN items i ON i.id = sl.item_id WHERE sl.id = ?1`,
      )
      .bind(slotId)
      .first<SlotInfo>();
    if (!row) throw notFound("枠");
    return row;
  }
}
