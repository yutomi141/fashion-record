import type { Season } from "../../shared/domain";
import { AppError, notFound } from "../errors";
import { isForeignKeyError } from "../http";
import type { ParsedLookUpdate, ParsedNewLook } from "../validation";

const MISSING_ITEMS = "選んだアイテムの中に、見つからないものがある。選び直してから保存する";

// コーデの作成・更新・削除。どれも 1 回の batch（1 つのトランザクション）で行い、途中で失敗したら何も変えない
export class LookService {
  constructor(private readonly db: D1Database) {}

  // 「自分で組む」コーデを作る。写真と出どころは持たない
  async create(input: ParsedNewLook): Promise<{ id: string }> {
    await this.assertItemsExist(input.itemIds);
    const id = crypto.randomUUID();
    const statements = [
      this.db.prepare("INSERT INTO looks (id, title) VALUES (?1, ?2)").bind(id, input.title),
      ...this.seasonStatements(id, input.seasons),
      ...input.itemIds.map((itemId, position) =>
        this.db
          .prepare("INSERT INTO slots (id, look_id, item_id, position) VALUES (?1, ?2, ?3, ?4)")
          .bind(crypto.randomUUID(), id, itemId, position),
      ),
    ];
    await this.runBatch(statements);
    return { id };
  }

  // 名前・季節・出どころ・枠の並びを置き換える。
  // 枠はアイテムで対応づけ、残るアイテムの枠はそのまま使う（代用を保つ）。外したアイテムの枠は消し、足したアイテムの枠を作る
  async update(id: string, input: ParsedLookUpdate): Promise<void> {
    await this.assertLookExists(id);
    await this.assertItemsExist(input.itemIds);
    const itemIdsJson = JSON.stringify(input.itemIds);
    const statements = [
      this.db
        .prepare("UPDATE looks SET title = ?2, source_account = ?3, source_url = ?4 WHERE id = ?1")
        .bind(id, input.title, input.sourceAccount, input.sourceUrl),
      this.db.prepare("DELETE FROM look_seasons WHERE look_id = ?1").bind(id),
      ...this.seasonStatements(id, input.seasons),
      this.db
        .prepare("DELETE FROM slots WHERE look_id = ?1 AND item_id NOT IN (SELECT value FROM json_each(?2))")
        .bind(id, itemIdsJson),
    ];
    input.itemIds.forEach((itemId, position) => {
      statements.push(
        this.db.prepare("UPDATE slots SET position = ?3 WHERE look_id = ?1 AND item_id = ?2").bind(id, itemId, position),
        this.db
          .prepare(
            `INSERT INTO slots (id, look_id, item_id, position)
             SELECT ?4, ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM slots WHERE look_id = ?1 AND item_id = ?2)`,
          )
          .bind(id, itemId, position, crypto.randomUUID()),
      );
    });
    await this.runBatch(statements);
  }

  // コーデと、その枠・季節・着た写真の行を消す。アイテムは消さない
  async delete(id: string): Promise<void> {
    await this.assertLookExists(id);
    await this.db.batch([
      this.db.prepare("DELETE FROM worn_photos WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM slots WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM look_seasons WHERE look_id = ?1").bind(id),
      this.db.prepare("DELETE FROM looks WHERE id = ?1").bind(id),
    ]);
  }

  private seasonStatements(lookId: string, seasons: Season[]): D1PreparedStatement[] {
    return seasons.map((season) =>
      this.db.prepare("INSERT INTO look_seasons (look_id, season) VALUES (?1, ?2)").bind(lookId, season),
    );
  }

  private async assertLookExists(id: string): Promise<void> {
    const look = await this.db.prepare("SELECT 1 AS found FROM looks WHERE id = ?1").bind(id).first();
    if (!look) throw notFound("コーデ");
  }

  // 選んだアイテムがすべて登録済みであることを、1 回の問い合わせで確かめる
  private async assertItemsExist(itemIds: string[]): Promise<void> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM items WHERE id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(itemIds))
      .first<{ n: number }>();
    if ((row?.n ?? 0) !== itemIds.length) throw new AppError(400, MISSING_ITEMS);
  }

  // 確かめた後にアイテムが消された場合は、外部キーの違反として batch 全体が取り消される
  private async runBatch(statements: D1PreparedStatement[]): Promise<void> {
    try {
      await this.db.batch(statements);
    } catch (e) {
      if (isForeignKeyError(e)) throw new AppError(409, MISSING_ITEMS);
      throw e;
    }
  }
}
