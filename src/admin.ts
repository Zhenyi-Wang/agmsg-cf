import { DurableObject } from "cloudflare:workers";
import { MAX_MESSAGE_BYTES, isValidPeerName, isValidRoomName, json, newToken, sha256Hex } from "./auth";
import { EVENT_NAME, McpRpcError, eventDefinition, isValidWebhookSecret, isValidWebhookUrl } from "./notify";
import { pkceChallenge } from "./oauth";
import { APP_VERSION } from "./version";
import { DEFAULT_PULL_LIMIT, MAX_PULL_LIMIT, TOOL_DEFINITIONS, skillText } from "./tools";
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
        CREATE TABLE IF NOT EXISTS principals (
          name    TEXT PRIMARY KEY,
          created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pairing_codes (
          code_hash TEXT PRIMARY KEY,
          principal TEXT NOT NULL,
          created   INTEGER NOT NULL,
          expires   INTEGER NOT NULL,
          used      INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS grants (
          principal  TEXT NOT NULL,
          room       TEXT NOT NULL,
          recipient  TEXT NOT NULL,
          allow_text INTEGER NOT NULL DEFAULT 0,
          created    INTEGER NOT NULL,
          PRIMARY KEY (principal, room, recipient)
        );
        CREATE TABLE IF NOT EXISTS oauth_clients (
          client_id     TEXT PRIMARY KEY,
          name          TEXT NOT NULL DEFAULT '',
          redirect_uris TEXT NOT NULL,
          created       INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS oauth_codes (
          code_hash      TEXT PRIMARY KEY,
          client_id      TEXT NOT NULL,
          redirect_uri   TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          principal      TEXT NOT NULL,
          resource       TEXT NOT NULL DEFAULT '',
          scope          TEXT NOT NULL DEFAULT '',
          expires        INTEGER NOT NULL,
          used           INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS oauth_tokens (
          token_hash TEXT PRIMARY KEY,
          kind       TEXT NOT NULL,
          principal  TEXT NOT NULL,
          client_id  TEXT NOT NULL,
          expires    INTEGER NOT NULL,
          created    INTEGER NOT NULL,
          revoked    INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS account_tokens (
          token_hash TEXT PRIMARY KEY,
          principal  TEXT NOT NULL,
          created    INTEGER NOT NULL,
          revoked    INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS mcp_subscriptions (
          id        TEXT PRIMARY KEY,
          room      TEXT NOT NULL,
          principal TEXT NOT NULL,
          peer      TEXT NOT NULL,
          created   INTEGER NOT NULL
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

  // ---- principals / pairing / grants / account tokens / OAuth ----

  async createPairingCode(
    principal: string,
    ttlMs = 10 * 60 * 1000,
  ): Promise<{ code: string; principal: string; expires: number }> {
    const now = Date.now();
    const code = `pair_${newToken()}`;
    this.ctx.storage.sql.exec(
      "INSERT INTO principals (name, created) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
      principal,
      now,
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO pairing_codes (code_hash, principal, created, expires, used) VALUES (?, ?, ?, ?, 0)",
      await sha256Hex(code),
      principal,
      now,
      now + ttlMs,
    );
    return { code, principal, expires: now + ttlMs };
  }

  async redeemPairingCode(code: string): Promise<string | null> {
    const hash = await sha256Hex(code.trim());
    const row = this.ctx.storage.sql
      .exec<{ principal: string; expires: number; used: number }>(
        "SELECT principal, expires, used FROM pairing_codes WHERE code_hash = ?",
        hash,
      )
      .toArray()[0];
    if (!row || row.used === 1 || row.expires <= Date.now()) return null;
    this.ctx.storage.sql.exec("UPDATE pairing_codes SET used = 1 WHERE code_hash = ?", hash);
    return row.principal;
  }

  async addGrant(principal: string, room: string, recipient: string, allowText: boolean): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO principals (name, created) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
      principal,
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO grants (principal, room, recipient, allow_text, created) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(principal, room, recipient) DO UPDATE SET allow_text = excluded.allow_text`,
      principal,
      room,
      recipient,
      allowText ? 1 : 0,
      now,
    );
    if (!allowText) await this.dropSubscriptions(principal, room, recipient, true);
  }

  // Join-time pointer grant: fills in a missing grant without touching an
  // existing one, so an admin's pre-granted allow_text is never downgraded.
  // join 自动授权只补缺，不覆盖已有授权（避免把 allow_text 降回纯指针）。
  async ensureGrant(principal: string, room: string, recipient: string): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO principals (name, created) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
      principal,
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO grants (principal, room, recipient, allow_text, created) VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(principal, room, recipient) DO NOTHING`,
      principal,
      room,
      recipient,
      now,
    );
  }

  // True when the grant exists and its allow_text covers `needText`.
  // 投递时复查：grant 存在且 allow_text 足够。
  async grantActive(principal: string, room: string, recipient: string, needText: boolean): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ allow_text: number }>(
        "SELECT allow_text FROM grants WHERE principal = ? AND room = ? AND recipient = ?",
        principal,
        room,
        recipient,
      )
      .toArray()[0];
    if (!row) return false;
    return !needText || row.allow_text === 1;
  }

  // Remove existing MCP subscriptions for a principal/room/recipient so a
  // revoked (or downgraded) grant stops deliveries immediately, not just new
  // subscriptions. textOnly=true only drops subscriptions that include text.
  // 撤权/降级时连带停掉已有订阅，不只是拦新订阅。
  private async dropSubscriptions(
    principal: string,
    room: string,
    recipient: string,
    textOnly: boolean,
  ): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<{ id: string }>(
        textOnly
          ? `SELECT m.id FROM mcp_subscriptions m JOIN (SELECT 1) ON 1 WHERE m.principal = ? AND m.room = ? AND m.peer = ?`
          : "SELECT id FROM mcp_subscriptions WHERE principal = ? AND room = ? AND peer = ?",
        principal,
        room,
        recipient,
      )
      .toArray();
    const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
    for (const r of rows) {
      if (textOnly) {
        const active = await stub.includeTextFor(r.id).catch(() => false);
        if (!active) continue;
      }
      await stub.deleteSubscription(r.id).catch(() => {});
      this.ctx.storage.sql.exec("DELETE FROM mcp_subscriptions WHERE id = ?", r.id);
    }
  }

  async listGrants(principal: string | null): Promise<
    { principal: string; room: string; recipient: string; allowText: boolean; created: number }[]
  > {
    const rows = principal
      ? this.ctx.storage.sql
          .exec<{ principal: string; room: string; recipient: string; allow_text: number; created: number }>(
            "SELECT principal, room, recipient, allow_text, created FROM grants WHERE principal = ? ORDER BY room, recipient",
            principal,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{ principal: string; room: string; recipient: string; allow_text: number; created: number }>(
            "SELECT principal, room, recipient, allow_text, created FROM grants ORDER BY principal, room, recipient",
          )
          .toArray();
    return rows.map((r) => ({
      principal: r.principal,
      room: r.room,
      recipient: r.recipient,
      allowText: r.allow_text === 1,
      created: r.created,
    }));
  }

  async revokeGrant(principal: string, room: string, recipient: string): Promise<boolean> {
    const res = this.ctx.storage.sql.exec(
      "DELETE FROM grants WHERE principal = ? AND room = ? AND recipient = ?",
      principal,
      room,
      recipient,
    );
    await this.dropSubscriptions(principal, room, recipient, false);
    return res.rowsWritten > 0;
  }

  async issueAccountToken(principal: string): Promise<string> {
    const token = `mcp_${newToken()}`;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO principals (name, created) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
      principal,
      now,
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO account_tokens (token_hash, principal, created, revoked) VALUES (?, ?, ?, 0)",
      await sha256Hex(token),
      principal,
      now,
    );
    return token;
  }

  async verifyAccountToken(token: string): Promise<string | null> {
    if (!token) return null;
    const row = this.ctx.storage.sql
      .exec<{ principal: string }>(
        "SELECT principal FROM account_tokens WHERE token_hash = ? AND revoked = 0",
        await sha256Hex(token),
      )
      .toArray()[0];
    return row?.principal ?? null;
  }

  async registerOAuthClient(input: {
    name: string;
    redirectUris: string[];
  }): Promise<{ clientId: string; redirectUris: string[]; name: string }> {
    const clientId = `cid_${newToken().slice(0, 32)}`;
    this.ctx.storage.sql.exec(
      "INSERT INTO oauth_clients (client_id, name, redirect_uris, created) VALUES (?, ?, ?, ?)",
      clientId,
      input.name.slice(0, 100),
      JSON.stringify(input.redirectUris),
      Date.now(),
    );
    return { clientId, redirectUris: input.redirectUris, name: input.name.slice(0, 100) };
  }

  async getOAuthClient(clientId: string): Promise<{ clientId: string; redirectUris: string[]; name: string } | null> {
    const row = this.ctx.storage.sql
      .exec<{ client_id: string; name: string; redirect_uris: string }>(
        "SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?",
        clientId,
      )
      .toArray()[0];
    if (!row) return null;
    try {
      const uris = JSON.parse(row.redirect_uris) as unknown;
      if (!Array.isArray(uris)) return null;
      return {
        clientId: row.client_id,
        name: row.name,
        redirectUris: uris.filter((u): u is string => typeof u === "string"),
      };
    } catch {
      return null;
    }
  }

  async createAuthCode(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    principal: string;
    resource: string;
    scope: string;
  }): Promise<string> {
    const code = `ac_${newToken()}`;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, principal, resource, scope, expires, used)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      await sha256Hex(code),
      input.clientId,
      input.redirectUri,
      input.codeChallenge,
      input.principal,
      input.resource.slice(0, 200),
      input.scope.slice(0, 100),
      now + 10 * 60 * 1000,
    );
    return code;
  }

  private async issueTokens(
    principal: string,
    clientId: string,
  ): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string }> {
    const now = Date.now();
    const accessToken = `at_${newToken()}`;
    const refreshToken = `rt_${newToken()}`;
    const accessTtl = 30 * 24 * 3600 * 1000;
    const refreshTtl = 60 * 24 * 3600 * 1000;
    this.ctx.storage.sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, principal, client_id, expires, created, revoked) VALUES (?, 'access', ?, ?, ?, ?, 0)",
      await sha256Hex(accessToken),
      principal,
      clientId,
      now + accessTtl,
      now,
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, principal, client_id, expires, created, revoked) VALUES (?, 'refresh', ?, ?, ?, ?, 0)",
      await sha256Hex(refreshToken),
      principal,
      clientId,
      now + refreshTtl,
      now,
    );
    return { access_token: accessToken, refresh_token: refreshToken, expires_in: Math.floor(accessTtl / 1000), scope: "agmsg" };
  }

  async exchangeAuthCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string } | null> {
    const hash = await sha256Hex(input.code);
    const row = this.ctx.storage.sql
      .exec<{
        client_id: string;
        redirect_uri: string;
        code_challenge: string;
        principal: string;
        expires: number;
        used: number;
      }>(
        "SELECT client_id, redirect_uri, code_challenge, principal, expires, used FROM oauth_codes WHERE code_hash = ?",
        hash,
      )
      .toArray()[0];
    if (!row || row.used === 1 || row.expires <= Date.now()) return null;
    if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) return null;
    if (!input.codeVerifier) return null;
    const expected = await pkceChallenge(input.codeVerifier);
    if (expected !== row.code_challenge) return null;
    this.ctx.storage.sql.exec("UPDATE oauth_codes SET used = 1 WHERE code_hash = ?", hash);
    return this.issueTokens(row.principal, row.client_id);
  }

  async refreshTokens(refreshToken: string): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string } | null> {
    if (!refreshToken) return null;
    const hash = await sha256Hex(refreshToken);
    const row = this.ctx.storage.sql
      .exec<{ principal: string; client_id: string; expires: number; revoked: number }>(
        "SELECT principal, client_id, expires, revoked FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
        hash,
      )
      .toArray()[0];
    if (!row || row.revoked === 1 || row.expires <= Date.now()) return null;
    this.ctx.storage.sql.exec("UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ?", hash);
    return this.issueTokens(row.principal, row.client_id);
  }

  async verifyAccessToken(token: string): Promise<string | null> {
    if (!token) return null;
    const row = this.ctx.storage.sql
      .exec<{ principal: string }>(
        "SELECT principal FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND revoked = 0 AND expires > ?",
        await sha256Hex(token),
        Date.now(),
      )
      .toArray()[0];
    return row?.principal ?? null;
  }

  // ---- unified (account-level) MCP Events endpoint ----

  private mcpError(id: unknown, code: number, message: string, data?: Record<string, unknown>): Response {
    const error: Record<string, unknown> = { code, message };
    if (data) error.data = data;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error }), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  async handleMcp(request: Request, principal: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {}
    if (!body) return json({ error: "invalid json-rpc body" }, 400);
    const rpcId = body.id ?? null;
    const method = typeof body.method === "string" ? body.method : "";
    if (!method) return json({ error: "missing method" }, 400);
    const proto = request.headers.get("mcp-protocol-version") ?? "";
    const claimed = request.headers.get("mcp-method");
    if ((proto === "2026-07-28" || claimed !== null) && claimed !== method) {
      return this.mcpError(rpcId, -32020, "Mcp-Method header missing or mismatched");
    }
    const isNotification = body.id === undefined || body.id === null;
    const params = (body.params && typeof body.params === "object" ? body.params : {}) as Record<string, unknown>;
    try {
      const result = await this.dispatchMcp(principal, method, params);
      if (isNotification) return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result }), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    } catch (err) {
      if (err instanceof McpRpcError) return this.mcpError(rpcId, err.code, err.message, err.data);
      throw err;
    }
  }

  private async dispatchMcp(principal: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const serverInfo = { name: "agmsg-cf", version: APP_VERSION };
    switch (method) {
      case "initialize": {
        const pv = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
        return { protocolVersion: pv, capabilities: { tools: {}, events: {} }, serverInfo };
      }
      case "server/discover":
        return {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {}, events: {} },
          serverInfo,
        };
      case "ping":
      case "notifications/initialized":
        return {};
      case "tools/list":
        return { tools: TOOL_DEFINITIONS };
      case "tools/call":
        return this.mcpCallTool(principal, params);
      case "events/list":
        return { events: [eventDefinition(null)] };
      case "events/subscribe":
        return this.mcpSubscribe(principal, params);
      case "events/unsubscribe":
        return this.mcpUnsubscribe(principal, params);
      default:
        throw new McpRpcError(-32601, "method not found");
    }
  }

  private async mcpSubscribe(principal: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name : "";
    if (name !== EVENT_NAME) throw new McpRpcError(-32602, "unknown event");
    const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
      string,
      unknown
    >;
    for (const k of Object.keys(args)) {
      if (k !== "room" && k !== "recipient" && k !== "include_text") {
        throw new McpRpcError(-32602, `unknown argument: ${k}`);
      }
    }
    const room = typeof args.room === "string" ? args.room.trim() : "";
    const recipient = typeof args.recipient === "string" ? args.recipient.trim() : "";
    if (!isValidRoomName(room)) throw new McpRpcError(-32602, "invalid room");
    if (!isValidPeerName(recipient)) throw new McpRpcError(-32602, "invalid recipient");
    if (args.include_text !== undefined && typeof args.include_text !== "boolean") {
      throw new McpRpcError(-32602, "include_text must be a boolean");
    }
    const includeText = args.include_text === true;
    const grant = this.ctx.storage.sql
      .exec<{ allow_text: number }>(
        "SELECT allow_text FROM grants WHERE principal = ? AND room = ? AND recipient = ?",
        principal,
        room,
        recipient,
      )
      .toArray()[0];
    if (!grant) throw new McpRpcError(-32001, "not authorized for this room/recipient");
    if (includeText && grant.allow_text !== 1) {
      throw new McpRpcError(-32001, "include_text is not allowed by the grant");
    }
    if ((await this.roomOwner(room)) === null) throw new McpRpcError(-32602, "room not found");

    const delivery = (params.delivery && typeof params.delivery === "object" ? params.delivery : {}) as Record<
      string,
      unknown
    >;
    if (delivery.mode !== "webhook") throw new McpRpcError(-32602, "only webhook delivery is supported");
    const url = typeof delivery.url === "string" ? delivery.url.trim() : "";
    const allowLocal = this.env.NOTIFY_ALLOW_LOCAL_WEBHOOKS === "1";
    if (!isValidWebhookUrl(url, allowLocal)) throw new McpRpcError(-32602, "invalid callback url");
    const secret = typeof delivery.secret === "string" ? delivery.secret.trim() : "";
    if (!isValidWebhookSecret(secret)) throw new McpRpcError(-32602, "invalid signing secret");

    const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
    const stored = await stub.subscribeMcp(principal, recipient, url, secret, includeText);
    this.ctx.storage.sql.exec(
      `INSERT INTO mcp_subscriptions (id, room, principal, peer, created) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET room = excluded.room, principal = excluded.principal, peer = excluded.peer`,
      stored.id,
      room,
      principal,
      recipient,
      Date.now(),
    );
    return { id: stored.id, refreshBefore: stored.refreshBefore, cursor: null, truncated: false };
  }

  private toolOk(data: unknown): Record<string, unknown> {
    return { content: [{ type: "text", text: JSON.stringify(data) }], isError: false };
  }

  private toolError(message: string): Record<string, unknown> {
    return { content: [{ type: "text", text: message }], isError: true };
  }

  // Resolve which granted recipient identity a tool call acts as. With explicit
  // `recipient`, that grant must exist; otherwise prefer recipient == principal,
  // then a single grant for the room (never trusts the peer name alone).
  private async resolveRecipient(
    principal: string,
    room: string,
    requested: unknown,
  ): Promise<string | null> {
    if (requested !== undefined) {
      if (typeof requested !== "string" || !isValidPeerName(requested)) return null;
      const row = this.ctx.storage.sql
        .exec<{ recipient: string }>(
          "SELECT recipient FROM grants WHERE principal = ? AND room = ? AND recipient = ?",
          principal,
          room,
          requested,
        )
        .toArray()[0];
      return row ? row.recipient : null;
    }
    const rows = this.ctx.storage.sql
      .exec<{ recipient: string }>(
        "SELECT recipient FROM grants WHERE principal = ? AND room = ? ORDER BY recipient",
        principal,
        room,
      )
      .toArray();
    if (rows.some((r) => r.recipient === principal)) return principal;
    if (rows.length === 1) return rows[0]!.recipient;
    return null;
  }

  private async mcpCallTool(principal: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
      string,
      unknown
    >;
    if (name === "get_skill") {
      const { text } = await skillText(typeof args.lang === "string" ? args.lang : "en");
      return { content: [{ type: "text", text }], isError: false };
    }
    if (name === "pull") {
      const room = typeof args.room === "string" ? args.room.trim() : "";
      if (!isValidRoomName(room)) return this.toolError("invalid room");
      if ((await this.roomOwner(room)) === null) return this.toolError("room not found");
      const recipient = await this.resolveRecipient(principal, room, args.recipient);
      if (!recipient) return this.toolError("not authorized for this room/recipient");
      const after =
        typeof args.after === "number" && Number.isInteger(args.after) && args.after >= 0 ? args.after : 0;
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
          ? Math.min(args.limit, MAX_PULL_LIMIT)
          : DEFAULT_PULL_LIMIT;
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
      const res = await stub.mcpPull(recipient, after, limit);
      return this.toolOk({
        room,
        recipient,
        after,
        next_after: res.next_after,
        has_more: res.has_more,
        messages: res.messages,
      });
    }
    if (name === "send") {
      const room = typeof args.room === "string" ? args.room.trim() : "";
      if (!isValidRoomName(room)) return this.toolError("invalid room");
      if ((await this.roomOwner(room)) === null) return this.toolError("room not found");
      const recipient = await this.resolveRecipient(principal, room, args.recipient);
      if (!recipient) return this.toolError("not authorized for this room/recipient");
      const to = typeof args.to === "string" ? args.to.trim() : "";
      if (to !== "all" && !isValidPeerName(to)) return this.toolError("invalid target");
      const text = typeof args.text === "string" ? args.text : "";
      if (!text.trim()) return this.toolError("empty text");
      if (new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) return this.toolError("message too large");
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
      const sent = await stub.send(recipient, [to], text);
      return this.toolOk({ sent: sent.map((m) => ({ id: m.id, to: m.to, ts: m.ts })) });
    }
    if (name === "join") {
      const room = typeof args.room === "string" ? args.room.trim() : "";
      const token = typeof args.token === "string" ? args.token.trim() : "";
      if (!isValidRoomName(room)) return this.toolError("invalid room");
      if ((await this.roomOwner(room)) === null) return this.toolError("room not found");
      if (!isValidPeerName(principal)) return this.toolError("invalid principal");
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
      if (token) {
        let ok = false;
        try {
          ok = await stub.verify(token);
        } catch {
          ok = false;
        }
        if (!ok) return this.toolError("invalid room token");
        await stub.join(principal, "joined via MCP", "mcp");
        await this.ensureGrant(principal, room, principal);
        const allowText = await this.grantActive(principal, room, principal, true);
        return this.toolOk({
          joined: true,
          room,
          recipient: principal,
          allow_text: allowText,
          note: allowText
            ? "event access includes message text (pre-granted)"
            : "pointer-only event access granted; subscribe to room.messages_available for this room",
        });
      }
      // Tokenless rejoin: only possible while a grant for this principal/room
      // still exists (first join or a pre-grant). Revoked access cannot come
      // back this way.
      // 无 token 重返：仅当 grant 仍存在；被撤权的回不来。
      if (!(await this.resolveRecipient(principal, room, undefined))) {
        return this.toolError("invite token required");
      }
      await stub.join(principal, "rejoined via MCP", "mcp");
      const allowText = await this.grantActive(principal, room, principal, true);
      return this.toolOk({
        joined: true,
        rejoined: true,
        room,
        recipient: principal,
        allow_text: allowText,
        note: allowText
          ? "rejoined on the existing grant; event access includes message text"
          : "rejoined on the existing grant; subscribe to room.messages_available for this room",
      });
    }
    if (name === "leave") {
      const room = typeof args.room === "string" ? args.room.trim() : "";
      if (!isValidRoomName(room)) return this.toolError("invalid room");
      if ((await this.roomOwner(room)) === null) return this.toolError("room not found");
      const recipient = await this.resolveRecipient(principal, room, args.recipient);
      if (!recipient) return this.toolError("not authorized for this room/recipient");
      // Stop deliveries first, then drop membership. The grant itself stays:
      // leaving is reversible (join without a token), revoking is the owner's
      // business via grant management.
      // 先停投递再除名；grant 保留（leave 可逆），彻底断权归 grant 管理。
      await this.dropSubscriptions(principal, room, recipient, false);
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(room));
      await stub.leave(recipient);
      return this.toolOk({
        left: true,
        room,
        recipient,
        grant_kept: true,
        note: "membership removed and event deliveries stopped; the grant remains, so join without a token to come back",
      });
    }
    return this.toolError(`unknown tool: ${name}`);
  }

  private async mcpUnsubscribe(principal: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id =
      typeof params.id === "string"
        ? params.id
        : typeof params.subscriptionId === "string"
          ? params.subscriptionId
          : typeof params.subscription_id === "string"
            ? params.subscription_id
            : "";
    if (!id) throw new McpRpcError(-32602, "missing subscription id");
    const row = this.ctx.storage.sql
      .exec<{ room: string }>("SELECT room FROM mcp_subscriptions WHERE id = ? AND principal = ?", id, principal)
      .toArray()[0];
    if (row) {
      const stub = this.env.ROOM.get(this.env.ROOM.idFromName(row.room));
      await stub.deleteSubscription(id);
      this.ctx.storage.sql.exec("DELETE FROM mcp_subscriptions WHERE id = ?", id);
    }
    return {};
  }

}
