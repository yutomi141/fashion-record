import { LIMITS } from "../../shared/domain";
import { AppError, notFound } from "../errors";

// AI から接続するための API キー。
// キーそのものは発行時に 1 回だけ返し、サーバーには SHA-256 のハッシュだけを保存する。

export const API_KEY_PREFIX = "fklg_";
const KEY_BYTES = 32;
const MAX_ACTIVE_KEYS = 10;

export type ApiKeySummary = { id: string; name: string; createdAt: string; revokedAt: string | null };

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const base64 = btoa(String.fromCharCode(...bytes));
  return API_KEY_PREFIX + base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export class ApiKeyService {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<ApiKeySummary[]> {
    const { results } = await this.db
      .prepare("SELECT id, name, created_at, revoked_at FROM api_keys ORDER BY created_at DESC, id")
      .all<{ id: string; name: string; created_at: string; revoked_at: string | null }>();
    return results.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at, revokedAt: row.revoked_at }));
  }

  async create(rawName: unknown): Promise<ApiKeySummary & { key: string }> {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) throw new AppError(400, "キーの名前を入れる（例：Muse）");
    if (name.length > LIMITS.name) throw new AppError(400, `キーの名前は ${LIMITS.name} 文字までにする`);
    const active = await this.db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL").first<{ n: number }>();
    if ((active?.n ?? 0) >= MAX_ACTIVE_KEYS) throw new AppError(409, `有効なキーは ${MAX_ACTIVE_KEYS} 個まで。使っていないキーを失効させる`);

    const id = crypto.randomUUID();
    const key = randomKey();
    await this.db.prepare("INSERT INTO api_keys (id, name, key_hash) VALUES (?1, ?2, ?3)").bind(id, name, await sha256Hex(key)).run();
    const row = await this.db.prepare("SELECT created_at FROM api_keys WHERE id = ?1").bind(id).first<{ created_at: string }>();
    return { id, name, createdAt: row?.created_at ?? "", revokedAt: null, key };
  }

  async revoke(id: string): Promise<void> {
    const result = await this.db
      .prepare("UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND revoked_at IS NULL")
      .bind(id)
      .run();
    if (result.meta.changes === 0) {
      const exists = await this.db.prepare("SELECT 1 FROM api_keys WHERE id = ?1").bind(id).first();
      if (!exists) throw notFound("キー");
    }
  }

  // 有効なキーなら、そのキーの ID を返す
  async verify(key: string): Promise<string | null> {
    if (!key.startsWith(API_KEY_PREFIX)) return null;
    const row = await this.db
      .prepare("SELECT id FROM api_keys WHERE key_hash = ?1 AND revoked_at IS NULL")
      .bind(await sha256Hex(key))
      .first<{ id: string }>();
    return row?.id ?? null;
  }
}
