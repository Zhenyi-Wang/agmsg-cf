import { DurableObject } from "cloudflare:workers";
import {
  MAX_HISTORY_LIMIT,
  MAX_MESSAGES_PER_ROOM,
  isValidPeerName,
  newToken,
  sha256Hex,
} from "./auth";
import type { AppEnv, Msg, PeerView } from "./types";

interface Attachment {
  name: string;
  ready: boolean;
  watch: boolean;
}

export class Room extends DurableObject<AppEnv> {
  private helloTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS peers (
          name      TEXT PRIMARY KEY,
          device    TEXT NOT NULL DEFAULT '',
          note      TEXT NOT NULL DEFAULT '',
          last_seen INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS messages (
          id     INTEGER PRIMARY KEY AUTOINCREMENT,
          sender TEXT NOT NULL,
          target TEXT NOT NULL,
          text   TEXT NOT NULL,
          ts     INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_target ON messages (target, id);
    `);
    // Rooms created before the device column existed / 早于 device 列的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE peers ADD COLUMN device TEXT NOT NULL DEFAULT ''");
    } catch {}
  }

  async reset(tokenHash: string): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.ensureSchema();
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('token_hash', ?), ('created', ?), ('instance', ?)",
      tokenHash,
      String(Date.now()),
      newToken(),
    );
  }

  private instanceId(): string {
    return (
      this.ctx.storage.sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'instance'")
        .toArray()[0]?.v ?? ""
    );
  }

  async verify(token: string): Promise<boolean> {
    if (!token) return false;
    try {
      const row = this.ctx.storage.sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'token_hash'")
        .toArray()[0];
      if (!row) return false;
      return row.v === (await sha256Hex(token));
    } catch {
      return false; // Destroyed room: schema is gone / 房间已删除，表结构不存在
    }
  }

  async join(
    name: string,
    note: string,
    device: string,
  ): Promise<{ maxId: number; instance: string; peers: PeerView[] }> {
    if (!isValidPeerName(name)) throw new Error("invalid peer name");
    this.ctx.storage.sql.exec(
      `INSERT INTO peers (name, device, note, last_seen) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         device = CASE WHEN excluded.device != '' THEN excluded.device ELSE peers.device END,
         note = excluded.note,
         last_seen = excluded.last_seen`,
      name,
      device.slice(0, 40),
      note.slice(0, 200),
      Date.now(),
    );
    return { maxId: this.maxId(), instance: this.instanceId(), peers: this.peerViews() };
  }

  async send(from: string, targets: string[], text: string): Promise<Msg[]> {
    const ts = Date.now();
    const unique = targets.includes("all") ? ["all"] : [...new Set(targets)];
    const wasKnown =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM peers WHERE name = ?", from)
        .toArray().length > 0;
    this.ctx.storage.sql.exec(
      "INSERT INTO peers (name, last_seen) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen",
      from,
      ts,
    );
    if (!wasKnown) this.broadcastPresence();
    const out: Msg[] = [];
    for (const target of unique) {
      const row = this.ctx.storage.sql
        .exec<{ id: number }>(
          "INSERT INTO messages (sender, target, text, ts) VALUES (?, ?, ?, ?) RETURNING id",
          from,
          target,
          text,
          ts,
        )
        .toArray()[0];
      if (!row) continue;
      out.push({ id: row.id, from, to: target, text, ts });
    }
    this.prune();
    for (const msg of out) {
      if (msg.to === "all") this.broadcast({ type: "message", ...msg }, from);
      else {
        this.sendToPeer(msg.to, { type: "message", ...msg });
        this.sendToWatchers(msg.to, { type: "message", ...msg }, from);
      }
    }
    return out;
  }

  async history(opts: {
    after?: number;
    before?: number;
    limit?: number;
    me: string;
    all?: boolean;
    tail?: boolean;
  }): Promise<Msg[]> {
    const n = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), MAX_HISTORY_LIMIT);
    const filter = opts.all ? "" : " AND (target = ? OR target = 'all')";
    const scope = opts.all ? [] : [opts.me];
    const cols = "SELECT id, sender, target, text, ts FROM messages";
    type Row = { id: number; sender: string; target: string; text: string; ts: number };

    let rows: Row[];
    if (opts.tail) {
      rows = this.ctx.storage.sql
        .exec<Row>(`${cols} WHERE 1 = 1${filter} ORDER BY id DESC LIMIT ?`, ...scope, n)
        .toArray()
        .reverse();
    } else if ((opts.before ?? 0) > 0) {
      rows = this.ctx.storage.sql
        .exec<Row>(`${cols} WHERE id < ?${filter} ORDER BY id DESC LIMIT ?`, opts.before, ...scope, n)
        .toArray()
        .reverse();
    } else {
      rows = this.ctx.storage.sql
        .exec<Row>(`${cols} WHERE id > ?${filter} ORDER BY id LIMIT ?`, opts.after ?? 0, ...scope, n)
        .toArray();
    }
    return rows.map((r) => ({ id: r.id, from: r.sender, to: r.target, text: r.text, ts: r.ts }));
  }

  async peers(): Promise<PeerView[]> {
    return this.peerViews();
  }

  async leave(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM peers WHERE name = ?", name);
    this.broadcastPresence();
  }

  async rotateToken(): Promise<string> {
    const token = newToken();
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('token_hash', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      await sha256Hex(token),
    );
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1008, "token rotated");
      } catch {
        /* already closed */
      }
    }
    return token;
  }

  async destroy(): Promise<void> {
    const notice = JSON.stringify({ type: "closed", reason: "room closed" });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(notice);
        ws.close(1001, "room closed");
      } catch {
        /* already closed */
      }
    }
    await this.ctx.storage.deleteAll();
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    this.helloTimers.set(
      server,
      setTimeout(() => {
        this.helloTimers.delete(server);
        if (!server.deserializeAttachment()) {
          try {
            server.close(1008, "hello timeout");
          } catch {
            /* already closed */
          }
        }
      }, 10_000),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let frame: unknown;
    try {
      frame = JSON.parse(message);
    } catch {
      return;
    }
    const f = frame as Record<string, unknown>;
    if (f.type !== "hello") return;

    const token = typeof f.token === "string" ? f.token : "";
    const name = typeof f.name === "string" ? f.name : "";
    if (!isValidPeerName(name) || !(await this.verify(token))) {
      ws.send(JSON.stringify({ type: "error", error: "bad token or name" }));
      ws.close(1008, "unauthorized");
      return;
    }

    const cursor = typeof f.cursor === "number" && Number.isFinite(f.cursor) ? f.cursor : 0;
    const watch = f.watch === "all";
    const timer = this.helloTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.helloTimers.delete(ws);
    }
    ws.serializeAttachment({ name, ready: false, watch } satisfies Attachment);
    this.ctx.storage.sql.exec(
      "INSERT INTO peers (name, last_seen) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen",
      name,
      Date.now(),
    );

    const instance = this.instanceId();
    const sameInstance = !f.instance || f.instance === instance;
    const maxId = this.maxId();
    const oldest =
      this.ctx.storage.sql.exec<{ id: number | null }>("SELECT MIN(id) AS id FROM messages").toArray()[0]?.id ??
      maxId;
    let after = sameInstance ? cursor : maxId;

    ws.send(
      JSON.stringify({
        type: "ready",
        room: this.ctx.id.name ?? "",
        maxId,
        instance,
        reset: !sameInstance,
        truncated: after > 0 && oldest > 0 && after < oldest - 1,
        peers: this.peerViews(),
      }),
    );

    // Replay in bounded batches until caught up; the DO is single-threaded, so no
    // live message can slip between batches.
    // 分批回放直到追平；DO 单线程执行，实时消息插不进批次之间。
    for (;;) {
      const batch = this.ctx.storage.sql
        .exec<{ id: number; sender: string; target: string; text: string; ts: number }>(
          `SELECT id, sender, target, text, ts FROM messages
           WHERE id > ? AND id <= ? AND sender != ?${watch ? "" : " AND (target = ? OR target = 'all')"}
           ORDER BY id LIMIT ?`,
          ...(watch ? [after, maxId, name, MAX_HISTORY_LIMIT] : [after, maxId, name, name, MAX_HISTORY_LIMIT]),
        )
        .toArray();
      if (batch.length === 0) break;
      for (const m of batch) {
        ws.send(JSON.stringify({ type: "message", id: m.id, from: m.sender, to: m.target, text: m.text, ts: m.ts }));
      }
      after = batch[batch.length - 1]?.id ?? after;
      if (batch.length < MAX_HISTORY_LIMIT) break;
    }
    ws.serializeAttachment({ name, ready: true, watch } satisfies Attachment);
    this.broadcastPresence();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const timer = this.helloTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      this.helloTimers.delete(ws);
    }
    this.broadcastPresence();
  }

  private maxId(): number {
    const row = this.ctx.storage.sql
      .exec<{ id: number | null }>("SELECT MAX(id) AS id FROM messages")
      .toArray()[0];
    return row?.id ?? 0;
  }

  private onlineNames(): Set<string> {
    const names = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.name) names.add(att.name);
    }
    return names;
  }

  private peerViews(): PeerView[] {
    const online = this.onlineNames();
    try {
      return this.ctx.storage.sql
        .exec<{ name: string; device: string; note: string }>(
          "SELECT name, device, note FROM peers ORDER BY name",
        )
        .toArray()
        .map((p) => ({
          name: p.name,
          device: p.device,
          note: p.note,
          online: online.has(p.name),
        }));
    } catch {
      return []; // Room destroyed: tables are gone, sockets are closing / 房间已删除：表没了，连接正在关闭
    }
  }

  private broadcastPresence(): void {
    this.broadcast({ type: "presence", peers: this.peerViews() });
  }

  private broadcast(event: unknown, excludeName?: string): void {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.name || !att.ready) continue;
      if (excludeName && att.name === excludeName) continue;
      try {
        ws.send(data);
      } catch {
        /* closed mid-send */
      }
    }
  }

  private sendToWatchers(target: string, event: unknown, from: string): void {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.ready || !att.watch) continue;
      if (att.name === from || att.name === target) continue;
      try {
        ws.send(data);
      } catch {
        /* closed mid-send */
      }
    }
  }

  private sendToPeer(name: string, event: unknown): void {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.name !== name || !att.ready) continue;
      try {
        ws.send(data);
      } catch {
        /* closed mid-send */
      }
    }
  }

  private prune(): void {
    const row = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages")
      .toArray()[0];
    const count = row?.n ?? 0;
    if (count <= MAX_MESSAGES_PER_ROOM) return;
    const excess = count - MAX_MESSAGES_PER_ROOM;
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY id LIMIT ?)",
      excess,
    );
  }
}