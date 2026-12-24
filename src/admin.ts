import { DurableObject } from "cloudflare:workers";
import { isValidRoomName, newToken, sha256Hex } from "./auth";
import type { AppEnv, KeyView, RoomView } from "./types";

const DEFAULT_GLOBAL_ATTACHMENT_CAP = 3_758_096_384; // 3.5 GiB
const PENDING_TTL_MS = 60_000;

export type ReserveResult =
  | { ok: true }
  | { ok: false; action: "evict_self"; bytes: number }
  | { ok: false; status: 409 | 503 | 507; error: string };

export class Admin extends DurableObject<AppEnv> {
  // Serialize quota snapshots/evictions/commits so concurrent uploads cannot oversubscribe.
  // 用内存互斥锁串行化配额快照、淘汰与提交，避免并发超卖。
  private quotaChain: Promise<void> = Promise.resolve();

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
        CREATE TABLE IF NOT EXISTS pending_reservations (
          room       TEXT PRIMARY KEY,
          bytes      INTEGER NOT NULL,
          base_bytes INTEGER NOT NULL DEFAULT 0,
          at         INTEGER NOT NULL
        );
      `);
      // Keys issued before expiry existed keep working forever / 早于有效期功能签发的 key 视为永久
      try {
        this.ctx.storage.sql.exec(
          "ALTER TABLE keys ADD COLUMN expires INTEGER NOT NULL DEFAULT 0",
        );
      } catch {}
      try {
        this.ctx.storage.sql.exec(
          "ALTER TABLE pending_reservations ADD COLUMN base_bytes INTEGER NOT NULL DEFAULT 0",
        );
      } catch {}
    });
  }

  private withQuotaLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.quotaChain.then(fn, fn);
    this.quotaChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private globalAttachmentCap(): number {
    const raw = this.env.ATTACHMENT_GLOBAL_CAP_BYTES;
    if (raw !== undefined && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return DEFAULT_GLOBAL_ATTACHMENT_CAP;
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
      await this.withQuotaLock(async () => {
        this.ctx.storage.sql.exec("DELETE FROM pending_reservations WHERE room = ?", name);
      });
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
    await this.withQuotaLock(async () => {
      this.ctx.storage.sql.exec("DELETE FROM rooms WHERE name = ?", name);
      this.ctx.storage.sql.exec("DELETE FROM pending_reservations WHERE room = ?", name);
    });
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

  async reserveAttachment(
    room: string,
    incomingBytes: number,
    allowSelfEvict: boolean,
  ): Promise<ReserveResult> {
    return this.withQuotaLock(async () => {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "DELETE FROM pending_reservations WHERE at < ?",
        now - PENDING_TTL_MS,
      );

      const active = this.ctx.storage.sql
        .exec<{ bytes: number }>("SELECT bytes FROM pending_reservations WHERE room = ?", room)
        .toArray()[0];
      if (active) {
        return { ok: false, status: 409, error: "busy" };
      }

      const roomRows = this.ctx.storage.sql
        .exec<{ name: string }>("SELECT name FROM rooms")
        .toArray();

      const snapWithRetry = async (
        name: string,
      ): Promise<{ name: string; bytes: number; oldest: number | null }> => {
        const stub = this.env.ROOM.get(this.env.ROOM.idFromName(name));
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const snap = await stub.usageSnapshot();
            return { name, bytes: snap.bytes, oldest: snap.oldest };
          } catch {
            if (attempt === 1) throw new Error("snapshot failed");
          }
        }
        throw new Error("snapshot failed");
      };

      let snaps: { name: string; bytes: number; oldest: number | null }[];
      try {
        snaps = await Promise.all(roomRows.map((r) => snapWithRetry(r.name)));
      } catch {
        return { ok: false, status: 503, error: "storage check failed" };
      }

      const pendingRows = this.ctx.storage.sql
        .exec<{ room: string; bytes: number; base_bytes: number }>(
          "SELECT room, bytes, base_bytes FROM pending_reservations",
        )
        .toArray();
      const pendingMap = new Map<string, { bytes: number; baseBytes: number }>();
      for (const p of pendingRows) {
        pendingMap.set(p.room, { bytes: p.bytes, baseBytes: p.base_bytes });
      }

      const cap = this.globalAttachmentCap();
      const totalBytes = () => {
        let sum = 0;
        const seen = new Set<string>();
        for (const s of snaps) {
          seen.add(s.name);
          const pend = pendingMap.get(s.name);
          // For rooms with active pending, use base_bytes + pending.bytes to prevent double-counting
          // after the Room inserts its attachment but before commitReservation runs.
          // 有未提交预留的房间用 base_bytes + pending.bytes，避免插入后到提交前的重复计算。
          sum += pend ? pend.baseBytes + pend.bytes : s.bytes;
        }
        for (const [pRoom, pend] of pendingMap) {
          if (!seen.has(pRoom)) sum += pend.baseBytes + pend.bytes;
        }
        return sum;
      };

      const skipped = new Set<string>();
      while (totalBytes() + incomingBytes > cap) {
        const deficit = totalBytes() + incomingBytes - cap;
        const candidates = snaps
          .filter(
            (s) =>
              s.bytes > 0 &&
              s.oldest !== null &&
              !pendingMap.has(s.name) &&
              !skipped.has(s.name),
          )
          .sort((a, b) => (a.oldest! - b.oldest!) || a.name.localeCompare(b.name));

        const cand = candidates[0];
        if (!cand) {
          return { ok: false, status: 507, error: "storage full" };
        }
        if (cand.name === room) {
          if (allowSelfEvict) {
            return { ok: false, action: "evict_self", bytes: deficit };
          }
          skipped.add(cand.name);
          continue;
        }
        try {
          const prevBytes = cand.bytes;
          const evicted = await this.env.ROOM.get(this.env.ROOM.idFromName(cand.name)).evictOldest(
            deficit,
          );
          // Always update snapshot before skip check so concurrent local trims reduce totalBytes().
          // 无论是否跳过都先更新快照，确保并发本地淘汰能反映到总用量中。
          cand.bytes = evicted.bytes;
          cand.oldest = evicted.oldest;
          if (evicted.freed <= 0 || evicted.bytes >= prevBytes) {
            skipped.add(cand.name);
          }
        } catch {
          skipped.add(cand.name);
        }
      }

      const requesterSnap = snaps.find((s) => s.name === room);
      const baseBytes = requesterSnap ? requesterSnap.bytes : (await snapWithRetry(room)).bytes;
      this.ctx.storage.sql.exec(
        "INSERT INTO pending_reservations (room, bytes, base_bytes, at) VALUES (?, ?, ?, ?)",
        room,
        incomingBytes,
        baseBytes,
        Date.now(),
      );
      return { ok: true };
    });
  }

  async commitReservation(room: string): Promise<void> {
    await this.withQuotaLock(async () => {
      this.ctx.storage.sql.exec("DELETE FROM pending_reservations WHERE room = ?", room);
    });
  }

  async releaseReservation(room: string): Promise<void> {
    await this.withQuotaLock(async () => {
      this.ctx.storage.sql.exec("DELETE FROM pending_reservations WHERE room = ?", room);
    });
  }
}
