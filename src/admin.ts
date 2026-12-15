import { DurableObject } from "cloudflare:workers";
import { isValidRoomName, newToken, sha256Hex } from "./auth";
import type { AppEnv, KeyView, RoomView } from "./types";

export class Admin extends DurableObject<AppEnv> {
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS keys (
          id        TEXT PRIMARY KEY,
          hash      TEXT NOT NULL UNIQUE,
          label     TEXT NOT NULL DEFAULT '',
          created   INTEGER NOT NULL,
          last_used INTEGER,
          revoked   INTEGER NOT NULL DEFAULT 0,
          expires   INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS rooms (
          name    TEXT PRIMARY KEY,
          owner   TEXT NOT NULL,
          created INTEGER NOT NULL
        );
      `);
      // Keys issued before expiry existed keep working forever / 早于有效期功能签发的 key 视为永久
      try {
        this.ctx.storage.sql.exec(
          "ALTER TABLE keys ADD COLUMN expires INTEGER NOT NULL DEFAULT 0",
        );
      } catch {}
    });
  }

  // ttlSeconds = 0 means never expires / 0 表示永不过期
  async createKey(
    label: string,
    ttlSeconds: number,
  ): Promise<{ id: string; key: string; expires: number }> {
    const id = crypto.randomUUID();
    const key = `ak_${newToken()}`;
    const hash = await sha256Hex(key);
    const expires = ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0;
    this.ctx.storage.sql.exec(
      "INSERT INTO keys (id, hash, label, created, revoked, expires) VALUES (?, ?, ?, ?, 0, ?)",
      id,
      hash,
      label.slice(0, 80),
      Date.now(),
      expires,
    );
    return { id, key, expires };
  }

  async verifyKey(token: string): Promise<{ id: string; label: string } | null> {
    const hash = await sha256Hex(token);
    const row = this.ctx.storage.sql
      .exec<{ id: string; label: string }>(
        "SELECT id, label FROM keys WHERE hash = ? AND revoked = 0 AND (expires = 0 OR expires > ?)",
        hash,
        Date.now(),
      )
      .toArray()[0];
    if (!row) return null;
    this.ctx.storage.sql.exec("UPDATE keys SET last_used = ? WHERE id = ?", Date.now(), row.id);
    return row;
  }

  async listKeys(): Promise<KeyView[]> {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        label: string;
        created: number;
        last_used: number | null;
        revoked: number;
        expires: number;
      }>("SELECT id, label, created, last_used, revoked, expires FROM keys ORDER BY created")
      .toArray()
      .map((r) => ({
        id: r.id,
        label: r.label,
        created: r.created,
        lastUsed: r.last_used,
        revoked: r.revoked === 1,
        expires: r.expires,
      }));
  }

  async revokeKey(id: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("UPDATE keys SET revoked = 1 WHERE id = ?", id).rowsWritten > 0;
  }

  async createRoom(name: string, owner: string): Promise<{ room: string; token: string } | "exists"> {
    if (!isValidRoomName(name)) return "exists";
    const token = newToken();
    const hash = await sha256Hex(token);
    try {
      this.ctx.storage.sql.exec(
        "INSERT INTO rooms (name, owner, created) VALUES (?, ?, ?)",
        name,
        owner,
        Date.now(),
      );
    } catch {
      return "exists";
    }
    try {
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(name));
      await stub.reset(hash);
    } catch (err) {
      this.ctx.storage.sql.exec("DELETE FROM rooms WHERE name = ?", name);
      throw err;
    }
    return { room: name, token };
  }

  async listRooms(owner: string | null): Promise<RoomView[]> {
    const rows = owner
      ? this.ctx.storage.sql
          .exec<{ name: string; owner: string; created: number }>(
            "SELECT name, owner, created FROM rooms WHERE owner = ? ORDER BY created",
            owner,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{ name: string; owner: string; created: number }>(
            "SELECT name, owner, created FROM rooms ORDER BY created",
          )
          .toArray();
    return rows.map((r) => ({ name: r.name, owner: r.owner, created: r.created }));
  }

  async removeRoom(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE name = ?", name);
  }

  async roomOwnerLabel(name: string): Promise<{ id: string; label: string } | null> {
    const owner = await this.roomOwner(name);
    if (owner === null) return null;
    if (owner === "master") return { id: "master", label: "master" };
    const row = this.ctx.storage.sql
      .exec<{ label: string }>("SELECT label FROM keys WHERE id = ?", owner)
      .toArray()[0];
    return { id: owner, label: row?.label ?? "unknown" };
  }

  async roomOwner(name: string): Promise<string | null> {
    const row = this.ctx.storage.sql
      .exec<{ owner: string }>("SELECT owner FROM rooms WHERE name = ?", name)
      .toArray()[0];
    return row?.owner ?? null;
  }
}