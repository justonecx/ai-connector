import { DurableObject } from "cloudflare:workers";
import { WINDOW_SECONDS } from "./verify";

export type Admission = "ok" | "replay" | "daily_limit";

/**
 * One instance per connector. Remembers each nonce for as long as its request could still pass the time check, and
 * counts today's (UTC) requests. Stores nothing else: no messages, no keys.
 */
export class Guard extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, total INTEGER NOT NULL)");
  }

  async admit(nonce: string, dailyLimit: number): Promise<Admission> {
    const sql = this.ctx.storage.sql;
    const now = Math.floor(Date.now() / 1000);
    sql.exec("DELETE FROM nonces WHERE expires < ?", now);
    if (sql.exec("SELECT 1 FROM nonces WHERE nonce = ?", nonce).toArray().length) return "replay";
    // A request may be signed up to one window in the future, so it stays usable for two windows.
    sql.exec("INSERT INTO nonces (nonce, expires) VALUES (?, ?)", nonce, now + WINDOW_SECONDS * 2 + 5);
    const day = new Date().toISOString().slice(0, 10);
    sql.exec("DELETE FROM days WHERE day <> ?", day);
    const { total } = sql.exec<{ total: number }>("INSERT INTO days (day, total) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET total = total + 1 RETURNING total", day).one();
    return total > dailyLimit ? "daily_limit" : "ok";
  }
}
