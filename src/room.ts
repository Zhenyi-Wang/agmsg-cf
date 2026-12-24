import { DurableObject } from "cloudflare:workers";
import {
  MAX_HISTORY_LIMIT,
  MAX_MESSAGES_PER_ROOM,
  errorResponse,
  isValidPeerName,
  json,
  newToken,
  sha256Hex,
  tokenFromRequest,
} from "./auth";
import {
  ImageApiError,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_CAPTION_BYTES,
  isValidAttachmentId,
  newAttachmentId,
  parseImageMeta,
  sanitizeFilename,
  sniffImageMime,
  type ImageMime,
  type ParsedImageMeta,
} from "./images";
import type { AppEnv, AttachmentMeta, MessageKind, Msg, PeerView } from "./types";

const DEFAULT_ROOM_ATTACHMENT_CAP = 209_715_200; // 200 MiB

interface Attachment {
  name: string;
  ready: boolean;
  watch: boolean;
}

type MsgRow = {
  id: number;
  sender: string;
  target: string;
  text: string;
  ts: number;
  kind: string;
  attachment_id: string | null;
  att_name: string | null;
  att_mime: string | null;
  att_size: number | null;
  att_width: number | null;
  att_height: number | null;
  att_expired: number | null;
};

const MSG_SELECT = `
  SELECT m.id, m.sender, m.target, m.text, m.ts, m.kind, m.attachment_id,
         a.name AS att_name, a.mime AS att_mime, a.size AS att_size,
         a.width AS att_width, a.height AS att_height,
         (a.data IS NULL) AS att_expired
  FROM messages m
  LEFT JOIN attachments a ON a.id = m.attachment_id
`;

function decodeSegment(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function isSqliteFull(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_FULL|database or disk is full/i.test(msg);
}

export class Room extends DurableObject<AppEnv> {
  private helloTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  // Serialize room image writes (reserve -> insert) without blocking usageSnapshot/evictOldest.
  // 串行化房间内图片写入（申请额度→落库），不阻塞只读快照与跨房间淘汰。
  private imageWriteChain: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private withImageWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.imageWriteChain.then(fn, fn);
    this.imageWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private roomAttachmentCap(): number {
    const raw = this.env.ATTACHMENT_ROOM_CAP_BYTES;
    if (raw !== undefined && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return DEFAULT_ROOM_ATTACHMENT_CAP;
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
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          sender        TEXT NOT NULL,
          target        TEXT NOT NULL,
          text          TEXT NOT NULL,
          ts            INTEGER NOT NULL,
          kind          TEXT NOT NULL DEFAULT 'text',
          attachment_id TEXT
        );
        CREATE TABLE IF NOT EXISTS attachments (
          id      TEXT PRIMARY KEY,
          name    TEXT NOT NULL,
          mime    TEXT NOT NULL,
          size    INTEGER NOT NULL,
          width   INTEGER,
          height  INTEGER,
          data    BLOB,
          created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_target ON messages (target, id);
        CREATE INDEX IF NOT EXISTS attachments_live ON attachments(created) WHERE data IS NOT NULL;
    `);
    // Rooms created before the device column existed / 早于 device 列的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE peers ADD COLUMN device TEXT NOT NULL DEFAULT ''");
    } catch {}
    // Rooms created before image messages existed / 早于图片消息的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
    } catch {}
    try {
      this.ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN attachment_id TEXT");
    } catch {}
  }

  private rowToMsg(r: MsgRow): Msg {
    const kind: MessageKind = r.kind === "image" ? "image" : "text";
    const msg: Msg = {
      id: r.id,
      from: r.sender,
      to: r.target,
      text: r.text,
      ts: r.ts,
      kind,
    };
    if (kind === "image" && r.attachment_id && r.att_mime) {
      msg.attachment = {
        id: r.attachment_id,
        name: r.att_name ?? "image",
        mime: r.att_mime as ImageMime,
        size: r.att_size ?? 0,
        width: r.att_width,
        height: r.att_height,
        expired: r.att_expired === 1,
      };
    }
    return msg;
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

  private upsertSenderAndPush(from: string, ts: number, msgs: Msg[]): void {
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
    this.prune();
    for (const msg of msgs) {
      if (msg.to === "all") this.broadcast({ type: "message", ...msg }, from);
      else {
        this.sendToPeer(msg.to, { type: "message", ...msg });
        this.sendToWatchers(msg.to, { type: "message", ...msg }, from);
      }
    }
  }

  async send(from: string, targets: string[], text: string): Promise<Msg[]> {
    const ts = Date.now();
    const unique = targets.includes("all") ? ["all"] : [...new Set(targets)];
    const out: Msg[] = [];
    for (const target of unique) {
      const row = this.ctx.storage.sql
        .exec<{ id: number }>(
          "INSERT INTO messages (sender, target, text, ts, kind) VALUES (?, ?, ?, ?, 'text') RETURNING id",
          from,
          target,
          text,
          ts,
        )
        .toArray()[0];
      if (!row) continue;
      out.push({ id: row.id, from, to: target, text, ts, kind: "text" });
    }
    this.upsertSenderAndPush(from, ts, out);
    return out;
  }

  async sendImage(room: string, meta: ParsedImageMeta, data: ArrayBuffer): Promise<Msg[]> {
    if (!isValidPeerName(meta.from)) throw new ImageApiError(400, "invalid sender name");
    const unique = meta.to.includes("all") ? ["all"] : [...new Set(meta.to)];
    if (unique.length === 0) throw new ImageApiError(400, "missing target");
    for (const t of unique) {
      if (t !== "all" && !isValidPeerName(t)) throw new ImageApiError(400, "invalid target");
    }
    const trimmedCaption = meta.caption.trim();
    if (new TextEncoder().encode(trimmedCaption).length > MAX_IMAGE_CAPTION_BYTES) {
      throw new ImageApiError(400, "caption too large");
    }
    const size = data.byteLength;
    if (size === 0 || size > MAX_IMAGE_BYTES) {
      throw new ImageApiError(413, size === 0 ? "empty image" : "image too large");
    }
    const mime = sniffImageMime(data);
    if (!mime) throw new ImageApiError(415, "unsupported image type");
    const name = sanitizeFilename(meta.name, mime);
    const text = trimmedCaption || "[image]";
    const roomCap = this.roomAttachmentCap();
    if (size > roomCap) throw new ImageApiError(507, "storage full");

    return this.withImageWriteLock(async () => {
      const snap = await this.usageSnapshot();
      const excess = snap.bytes + size - roomCap;
      if (excess > 0) this.evictLocal(excess);

      const admin = this.env.ADMIN.get(this.env.ADMIN.idFromName("admin"));
      const reserveOnce = async (allowSelfEvict: boolean) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await admin.reserveAttachment(room, size, allowSelfEvict);
          if (res.ok) return res;
          if ("status" in res && res.status === 409) {
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 200));
              continue;
            }
            throw new ImageApiError(409, res.error);
          }
          return res;
        }
        throw new ImageApiError(409, "busy");
      };

      const ensureReserved = async () => {
        let res = await reserveOnce(true);
        if (!res.ok && "action" in res && res.action === "evict_self") {
          this.evictLocal(res.bytes);
          res = await reserveOnce(false);
        }
        if (!res.ok) {
          const status = "status" in res ? res.status : 507;
          const error = "error" in res ? res.error : "storage full";
          throw new ImageApiError(status, error);
        }
      };

      const id = newAttachmentId();
      const ts = Date.now();
      const attMeta: AttachmentMeta = {
        id,
        name,
        mime,
        size,
        width: meta.width,
        height: meta.height,
        expired: false,
      };

      const insertAll = (): Msg[] =>
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "INSERT INTO attachments (id, name, mime, size, width, height, data, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            id,
            name,
            mime,
            size,
            meta.width,
            meta.height,
            data,
            ts,
          );
          const inserted: Msg[] = [];
          for (const target of unique) {
            const row = this.ctx.storage.sql
              .exec<{ id: number }>(
                "INSERT INTO messages (sender, target, text, ts, kind, attachment_id) VALUES (?, ?, ?, ?, 'image', ?) RETURNING id",
                meta.from,
                target,
                text,
                ts,
                id,
              )
              .toArray()[0];
            if (!row) continue;
            inserted.push({
              id: row.id,
              from: meta.from,
              to: target,
              text,
              ts,
              kind: "image",
              attachment: attMeta,
            });
          }
          return inserted;
        });

      await ensureReserved();
      let out: Msg[];
      try {
        out = insertAll();
      } catch (err) {
        await admin.releaseReservation(room).catch(() => {});
        if (!isSqliteFull(err)) throw err;
        this.evictLocal(size);
        await ensureReserved();
        try {
          out = insertAll();
        } catch (err2) {
          await admin.releaseReservation(room).catch(() => {});
          if (isSqliteFull(err2)) throw new ImageApiError(507, "storage full");
          throw err2;
        }
      }

      try {
        await admin.commitReservation(room);
      } catch (err) {
        console.warn("commitReservation failed", err);
        await admin.releaseReservation(room).catch(() => {});
      }
      this.upsertSenderAndPush(meta.from, ts, out);
      return out;
    });
  }

  async usageSnapshot(): Promise<{ bytes: number; oldest: number | null }> {
    try {
      const row = this.ctx.storage.sql
        .exec<{ bytes: number; oldest: number | null }>(
          "SELECT COALESCE(SUM(size), 0) AS bytes, MIN(created) AS oldest FROM attachments WHERE data IS NOT NULL",
        )
        .toArray()[0];
      return { bytes: row?.bytes ?? 0, oldest: row?.oldest ?? null };
    } catch {
      return { bytes: 0, oldest: null };
    }
  }

  async evictOldest(needBytes: number): Promise<{ freed: number; bytes: number; oldest: number | null }> {
    const freed = this.evictLocal(needBytes);
    const snap = await this.usageSnapshot();
    return { freed, ...snap };
  }

  private evictLocal(needBytes: number): number {
    if (needBytes <= 0) return 0;
    let freed = 0;
    try {
      const rows = this.ctx.storage.sql
        .exec<{ id: string; size: number }>(
          "SELECT id, size FROM attachments WHERE data IS NOT NULL ORDER BY created, id",
        )
        .toArray();
      for (const r of rows) {
        if (freed >= needBytes) break;
        this.ctx.storage.sql.exec("UPDATE attachments SET data = NULL WHERE id = ?", r.id);
        freed += r.size;
      }
    } catch {
      return 0;
    }
    return freed;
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
    const filter = opts.all ? "" : " AND (m.target = ? OR m.target = 'all')";
    const scope = opts.all ? [] : [opts.me];

    let rows: MsgRow[];
    if (opts.tail) {
      rows = this.ctx.storage.sql
        .exec<MsgRow>(`${MSG_SELECT} WHERE 1 = 1${filter} ORDER BY m.id DESC LIMIT ?`, ...scope, n)
        .toArray()
        .reverse();
    } else if ((opts.before ?? 0) > 0) {
      rows = this.ctx.storage.sql
        .exec<MsgRow>(
          `${MSG_SELECT} WHERE m.id < ?${filter} ORDER BY m.id DESC LIMIT ?`,
          opts.before,
          ...scope,
          n,
        )
        .toArray()
        .reverse();
    } else {
      rows = this.ctx.storage.sql
        .exec<MsgRow>(
          `${MSG_SELECT} WHERE m.id > ?${filter} ORDER BY m.id LIMIT ?`,
          opts.after ?? 0,
          ...scope,
          n,
        )
        .toArray();
    }
    return rows.map((r) => this.rowToMsg(r));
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

  private async handleSendImage(request: Request, room: string): Promise<Response> {
    const token = tokenFromRequest(request);
    if (!(await this.verify(token))) return errorResponse(401, "invalid room token");

    const clHeader = request.headers.get("Content-Length");
    if (clHeader === null || !/^\d+$/.test(clHeader.trim())) {
      return errorResponse(411, "content-length required");
    }
    const contentLength = Number(clHeader.trim());
    if (!Number.isSafeInteger(contentLength) || contentLength > MAX_IMAGE_BYTES) {
      return errorResponse(413, "image too large");
    }

    const meta = parseImageMeta(request.headers.get("X-Agmsg-Meta"));
    if (!meta) return errorResponse(400, "invalid metadata");

    const data = await request.arrayBuffer();
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) {
      return errorResponse(413, data.byteLength === 0 ? "empty image" : "image too large");
    }

    try {
      const messages = await this.sendImage(room, meta, data);
      return json({ messages }, 201);
    } catch (err) {
      if (err instanceof ImageApiError) return errorResponse(err.status, err.code);
      throw err;
    }
  }

  private async handleGetAttachment(request: Request, id: string): Promise<Response> {
    const token = tokenFromRequest(request);
    if (!(await this.verify(token))) return errorResponse(401, "invalid room token");
    if (!id || !isValidAttachmentId(id)) return errorResponse(400, "invalid attachment id");

    let row: { mime: string; size: number; data: ArrayBuffer | null } | undefined;
    try {
      row = this.ctx.storage.sql
        .exec<{ mime: string; size: number; data: ArrayBuffer | null }>(
          "SELECT mime, size, data FROM attachments WHERE id = ?",
          id,
        )
        .toArray()[0];
    } catch {
      return errorResponse(404, "attachment not found");
    }
    if (!row) return errorResponse(404, "attachment not found");
    if (row.data === null) return errorResponse(410, "attachment expired");

    return new Response(row.data, {
      status: 200,
      headers: {
        "Content-Type": row.mime,
        "Content-Length": String(row.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sendMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/send-image$/);
    if (request.method === "POST" && sendMatch) {
      const room = decodeSegment(sendMatch[1] ?? "");
      if (!room) return errorResponse(400, "invalid room name");
      return this.handleSendImage(request, room);
    }

    const getMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/attachments\/([^/]+)$/);
    if (request.method === "GET" && getMatch) {
      const id = decodeSegment(getMatch[2] ?? "");
      if (!id) return errorResponse(400, "invalid attachment id");
      return this.handleGetAttachment(request, id);
    }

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
        .exec<MsgRow>(
          `${MSG_SELECT}
           WHERE m.id > ? AND m.id <= ? AND m.sender != ?${watch ? "" : " AND (m.target = ? OR m.target = 'all')"}
           ORDER BY m.id LIMIT ?`,
          ...(watch ? [after, maxId, name, MAX_HISTORY_LIMIT] : [after, maxId, name, name, MAX_HISTORY_LIMIT]),
        )
        .toArray();
      if (batch.length === 0) break;
      for (const m of batch) {
        ws.send(JSON.stringify({ type: "message", ...this.rowToMsg(m) }));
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
    this.ctx.storage.sql.exec(
      "DELETE FROM attachments WHERE id NOT IN (SELECT attachment_id FROM messages WHERE attachment_id IS NOT NULL)",
    );
  }
}
