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
  MAX_FILE_BYTES,
  MAX_IMAGE_BATCH_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_CAPTION_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  decodeBase64Bytes,
  isValidAttachmentId,
  newAttachmentId,
  parseFileMeta,
  parseImageMeta,
  sanitizeFileFilename,
  sanitizeImageFilename,
  sniffImageMime,
  type ParsedFileMeta,
  type ParsedImageMeta,
} from "./images";
import {
  EVENT_NAME,
  McpRpcError,
  MAX_EVENT_BYTES,
  MAX_SUBSCRIPTIONS_PER_PEER,
  MAX_SUBSCRIPTIONS_PER_ROOM,
  buildMcpEventPayload,
  buildWebhookPayload,
  collectRecipients,
  eventDefinition,
  generateWebhookSecret,
  isValidWebhookSecret,
  isValidWebhookUrl,
  mcpSubscriptionId,
  mergeMessageIds,
  retryDelayMs,
  signWebhook,
  type EventAttachment,
  type EventData,
  type EventMessage,
} from "./notify";
import { avatarEmojiFor } from "./emoji";
import { APP_VERSION } from "./version";
import type {
  AppEnv,
  AttachmentMeta,
  MessageKind,
  Msg,
  PeerView,
  SubscriptionKind,
  SubscriptionView,
} from "./types";

const DEFAULT_ROOM_ATTACHMENT_CAP = 209_715_200; // 200 MiB

const MCP_SUBSCRIPTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VERIFY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function timingSafeStringEqual(a: string, b: string): boolean {
  const ae = new TextEncoder().encode(a);
  const be = new TextEncoder().encode(b);
  if (ae.length !== be.length) return false;
  let diff = 0;
  for (let i = 0; i < ae.length; i++) diff |= (ae[i] ?? 0) ^ (be[i] ?? 0);
  return diff === 0;
}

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
  attachment_ids: string | null;
};

const MSG_SELECT = `
  SELECT m.id, m.sender, m.target, m.text, m.ts, m.kind,
         m.attachment_id, m.attachment_ids
  FROM messages m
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

/** Build a safe Content-Disposition filename pair (RFC 6266/5987).
 *  生成 Content-Disposition 的 ASCII 兜底名与 RFC 5987 编码名。 */
function contentDispositionFilename(name: string): { ascii: string; encoded: string } {
  const cleaned = name.replace(/[\r\n\x00-\x1f\x7f"\\]/g, "_").trim() || "file";
  // Keep only printable ASCII for the quoted fallback; collapse to underscores
  // so the raw value can never break out of the quotes.
  // ASCII 兜底名只留可打印字符，其余压成下划线，保证引号内安全。
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_") || "file";
  return { ascii, encoded: encodeURIComponent(cleaned).replace(/'/g, "%27") };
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
          last_seen INTEGER NOT NULL DEFAULT 0,
          emoji     TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS messages (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          sender        TEXT NOT NULL,
          target        TEXT NOT NULL,
          text          TEXT NOT NULL,
          ts            INTEGER NOT NULL,
          kind          TEXT NOT NULL DEFAULT 'text',
          attachment_id TEXT,
          attachment_ids TEXT
        );
        CREATE TABLE IF NOT EXISTS attachments (
          id      TEXT PRIMARY KEY,
          name    TEXT NOT NULL,
          mime    TEXT NOT NULL,
          size    INTEGER NOT NULL,
          width   INTEGER,
          height  INTEGER,
          data    BLOB,
          created INTEGER NOT NULL,
          disp    TEXT NOT NULL DEFAULT 'inline'
        );
        CREATE TABLE IF NOT EXISTS meta (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_target ON messages (target, id);
        CREATE INDEX IF NOT EXISTS attachments_live ON attachments(created) WHERE data IS NOT NULL;
        CREATE TABLE IF NOT EXISTS subscriptions (
          id           TEXT PRIMARY KEY,
          peer         TEXT NOT NULL,
          kind         TEXT NOT NULL DEFAULT 'webhook',
          target       TEXT NOT NULL,
          secret       TEXT NOT NULL,
          created      INTEGER NOT NULL,
          expires      INTEGER NOT NULL DEFAULT 0,
          active       INTEGER NOT NULL DEFAULT 1,
          include_text INTEGER NOT NULL DEFAULT 0,
          principal    TEXT NOT NULL DEFAULT '',
          last_success INTEGER,
          last_error   TEXT
        );
        CREATE TABLE IF NOT EXISTS outbox (
          event_id        TEXT PRIMARY KEY,
          subscription_id TEXT NOT NULL,
          peer            TEXT NOT NULL,
          kind            TEXT NOT NULL,
          highwater       INTEGER NOT NULL,
          message_ids     TEXT NOT NULL,
          count           INTEGER NOT NULL,
          attempts        INTEGER NOT NULL DEFAULT 0,
          inflight        INTEGER NOT NULL DEFAULT 0,
          next_at         INTEGER NOT NULL,
          created         INTEGER NOT NULL,
          last_error      TEXT
        );
        CREATE TABLE IF NOT EXISTS callback_verified (
          url_hash TEXT PRIMARY KEY,
          at       INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS subscriptions_peer ON subscriptions (peer);
    `);
    // Rooms created before the device column existed / 早于 device 列的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE peers ADD COLUMN device TEXT NOT NULL DEFAULT ''");
    } catch {}
    // Rooms created before avatar emojis existed / 早于 emoji 头像的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE peers ADD COLUMN emoji TEXT NOT NULL DEFAULT ''");
    } catch {}
    // Rooms created before image messages existed / 早于图片消息的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
    } catch {}
    try {
      this.ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN attachment_id TEXT");
    } catch {}
    try {
      this.ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN attachment_ids TEXT");
    } catch {}
    // Rooms created before generic file attachments existed / 早于通用文件附件的老房间补列
    try {
      this.ctx.storage.sql.exec("ALTER TABLE attachments ADD COLUMN disp TEXT NOT NULL DEFAULT 'inline'");
    } catch {}
    try {
      this.ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN include_text INTEGER NOT NULL DEFAULT 0");
    } catch {}
    try {
      this.ctx.storage.sql.exec("ALTER TABLE subscriptions ADD COLUMN principal TEXT NOT NULL DEFAULT ''");
    } catch {}
  }

  private rowAttachmentIds(r: MsgRow): string[] {
    if (r.attachment_ids) {
      try {
        const parsed = JSON.parse(r.attachment_ids) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter((x): x is string => typeof x === "string" && isValidAttachmentId(x));
        }
      } catch {}
    }
    return r.attachment_id && isValidAttachmentId(r.attachment_id) ? [r.attachment_id] : [];
  }

  private hydrateRows(rows: MsgRow[]): Msg[] {
    const ids = new Set<string>();
    for (const r of rows) for (const id of this.rowAttachmentIds(r)) ids.add(id);
    const metas = new Map<string, AttachmentMeta>();
    const list = [...ids];
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      try {
        const placeholders = chunk.map(() => "?").join(",");
        const found = this.ctx.storage.sql
          .exec<{
            id: string;
            name: string;
            mime: string;
            size: number;
            width: number | null;
            height: number | null;
            expired: number;
          }>(
            `SELECT id, name, mime, size, width, height, (data IS NULL) AS expired
             FROM attachments WHERE id IN (${placeholders})`,
            ...chunk,
          )
          .toArray();
        for (const a of found) {
          metas.set(a.id, {
            id: a.id,
            name: a.name,
            mime: a.mime,
            size: a.size,
            width: a.width,
            height: a.height,
            expired: a.expired === 1,
          });
        }
      } catch {}
    }
    return rows.map((r) => {
      const kind: MessageKind = r.kind === "image" ? "image" : r.kind === "file" ? "file" : "text";
      const msg: Msg = {
        id: r.id,
        from: r.sender,
        to: r.target,
        text: r.text,
        ts: r.ts,
        kind,
      };
      if (kind === "image" || kind === "file") {
        const atts = this.rowAttachmentIds(r)
          .map((id) => metas.get(id))
          .filter((a): a is AttachmentMeta => Boolean(a));
        if (atts.length) {
          msg.attachments = atts;
          msg.attachment = atts[0];
        }
      }
      return msg;
    });
  }

  private rowToMsg(r: MsgRow): Msg {
    return this.hydrateRows([r])[0]!;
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
    // Avatar emoji: assigned once at first join, kept on rejoin. Hash start +
    // linear probe over emojis already taken in this room keeps it unique.
    // emoji 头像只在首次加入时分配并存库：哈希起点 + 线性探测避开已占用，
    // 同房间唯一；重连/重返一律沿用原值。
    const existing = this.ctx.storage.sql
      .exec<{ emoji: string }>("SELECT emoji FROM peers WHERE name = ?", name)
      .toArray()[0];
    let emoji = existing?.emoji ?? "";
    if (!emoji) {
      const taken = this.ctx.storage.sql
        .exec<{ emoji: string }>("SELECT emoji FROM peers WHERE emoji != ''")
        .toArray()
        .map((r) => r.emoji);
      emoji = avatarEmojiFor(name, taken);
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO peers (name, device, note, last_seen, emoji) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         device = CASE WHEN excluded.device != '' THEN excluded.device ELSE peers.device END,
         note = excluded.note,
         last_seen = excluded.last_seen`,
      name,
      device.slice(0, 40),
      note.slice(0, 200),
      Date.now(),
      emoji,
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
    this.queueNotifications(out);
    return out;
  }

  async sendImage(room: string, meta: ParsedImageMeta, data: ArrayBuffer): Promise<Msg[]> {
    return this.sendImageBatch(room, meta, [
      { name: meta.name, width: meta.width, height: meta.height, data },
    ]);
  }

  async sendFile(room: string, meta: ParsedFileMeta, data: ArrayBuffer): Promise<Msg[]> {
    const mime = meta.mime;
    return this.persistAttachments(room, meta.from, meta.to, meta.caption, [
      { name: sanitizeFileFilename(meta.name, mime), mime, size: data.byteLength, width: null, height: null, data },
    ], "file");
  }

  async sendImageBatch(
    room: string,
    meta: ParsedImageMeta,
    inputs: { name: string; width: number | null; height: number | null; data: ArrayBuffer }[],
  ): Promise<Msg[]> {
    if (inputs.length === 0) throw new ImageApiError(400, "empty images");
    if (inputs.length > MAX_IMAGES_PER_MESSAGE) {
      throw new ImageApiError(413, `too many images (max ${MAX_IMAGES_PER_MESSAGE})`);
    }
    const prepared = inputs.map((inp) => {
      const size = inp.data.byteLength;
      if (size === 0 || size > MAX_IMAGE_BYTES) {
        throw new ImageApiError(413, size === 0 ? "empty image" : "image too large");
      }
      const mime = sniffImageMime(inp.data);
      if (!mime) throw new ImageApiError(415, "unsupported image type");
      return {
        data: inp.data,
        size,
        mime,
        name: sanitizeImageFilename(inp.name, mime),
        width: inp.width,
        height: inp.height,
      };
    });
    return this.persistAttachments(room, meta.from, meta.to, meta.caption, prepared, "image");
  }

  /** Shared quota + insert path for image and file attachments.
   *  图片与文件附件共用的配额与落库路径。 */
  private async persistAttachments(
    room: string,
    from: string,
    rawTo: string[],
    rawCaption: string,
    prepared: { name: string; mime: string; size: number; width: number | null; height: number | null; data: ArrayBuffer }[],
    kind: "image" | "file",
  ): Promise<Msg[]> {
    if (!isValidPeerName(from)) throw new ImageApiError(400, "invalid sender name");
    const unique = rawTo.includes("all") ? ["all"] : [...new Set(rawTo)];
    if (unique.length === 0) throw new ImageApiError(400, "missing target");
    for (const t of unique) {
      if (t !== "all" && !isValidPeerName(t)) throw new ImageApiError(400, "invalid target");
    }
    const trimmedCaption = rawCaption.trim();
    if (new TextEncoder().encode(trimmedCaption).length > MAX_IMAGE_CAPTION_BYTES) {
      throw new ImageApiError(400, "caption too large");
    }
    for (const p of prepared) {
      const max = kind === "file" ? MAX_FILE_BYTES : MAX_IMAGE_BYTES;
      if (p.size === 0) throw new ImageApiError(413, kind === "file" ? "empty file" : "empty image");
      if (p.size > max) throw new ImageApiError(413, kind === "file" ? "file too large" : "image too large");
    }
    const totalSize = prepared.reduce((n, p) => n + p.size, 0);
    if (kind === "image" && totalSize > MAX_IMAGE_BATCH_BYTES) {
      throw new ImageApiError(413, "images too large");
    }
    const text = trimmedCaption || (kind === "file" ? "[file]" : "[image]");
    const roomCap = this.roomAttachmentCap();
    if (totalSize > roomCap) throw new ImageApiError(507, "storage full");

    return this.withImageWriteLock(async () => {
      const snap = await this.usageSnapshot();
      const excess = snap.bytes + totalSize - roomCap;
      if (excess > 0) this.evictLocal(excess);

      const admin = this.env.ADMIN.get(this.env.ADMIN.idFromName("admin"));
      const reserveOnce = async (allowSelfEvict: boolean) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await admin.reserveAttachment(room, totalSize, allowSelfEvict);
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

      const ts = Date.now();
      const ids = prepared.map(() => newAttachmentId());
      const disp = kind === "file" ? "attachment" : "inline";
      const attMetaList: AttachmentMeta[] = prepared.map((p, i) => ({
        id: ids[i]!,
        name: p.name,
        mime: p.mime,
        size: p.size,
        width: p.width,
        height: p.height,
        expired: false,
      }));
      const idsJson = JSON.stringify(ids);

      const insertAll = (): Msg[] =>
        this.ctx.storage.transactionSync(() => {
          for (let i = 0; i < prepared.length; i++) {
            const p = prepared[i]!;
            this.ctx.storage.sql.exec(
              "INSERT INTO attachments (id, name, mime, size, width, height, data, created, disp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
              ids[i]!,
              p.name,
              p.mime,
              p.size,
              p.width,
              p.height,
              p.data,
              ts,
              disp,
            );
          }
          const inserted: Msg[] = [];
          for (const target of unique) {
            const row = this.ctx.storage.sql
              .exec<{ id: number }>(
                "INSERT INTO messages (sender, target, text, ts, kind, attachment_id, attachment_ids) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
                from,
                target,
                text,
                ts,
                kind,
                ids[0]!,
                idsJson,
              )
              .toArray()[0];
            if (!row) continue;
            inserted.push({
              id: row.id,
              from,
              to: target,
              text,
              ts,
              kind,
              attachment: attMetaList[0],
              attachments: attMetaList,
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
        this.evictLocal(totalSize);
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
      this.upsertSenderAndPush(from, ts, out);
      this.queueNotifications(out);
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
    return this.hydrateRows(rows);
  }

  // Stateless pull for the pull tool: recipient-visible messages after `after`,
  // never includes the recipient's own messages. Does not advance any cursor.
  async mcpPull(
    peer: string,
    after: number,
    limit: number,
  ): Promise<{ messages: Msg[]; next_after: number; has_more: boolean }> {
    const n = Math.min(Math.max(1, Math.floor(limit)), 200);
    const rows = this.ctx.storage.sql
      .exec<MsgRow>(
        `${MSG_SELECT} WHERE m.id > ? AND m.sender != ? AND (m.target = ? OR m.target = 'all') ORDER BY m.id LIMIT ?`,
        after,
        peer,
        peer,
        n,
      )
      .toArray();
    const messages = this.hydrateRows(rows);
    const nextAfter = messages.length > 0 ? messages[messages.length - 1]!.id : after;
    return { messages, next_after: nextAfter, has_more: rows.length === n };
  }

  async peers(): Promise<PeerView[]> {
    return this.peerViews();
  }

  async leave(name: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM peers WHERE name = ?", name);
    this.broadcastPresence();
  }

  // ---- event subscriptions & outbox / 事件订阅与发件箱 ----

  private allowLocalWebhooks(): boolean {
    return this.env.NOTIFY_ALLOW_LOCAL_WEBHOOKS === "1";
  }

  private backoffOverride(): number[] | undefined {
    const raw = this.env.NOTIFY_BACKOFF_MS;
    if (!raw) return undefined;
    const list = raw
      .split(",")
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return list.length ? list : undefined;
  }

  private subscriptionViews(rows: {
    id: string;
    peer: string;
    kind: string;
    target: string;
    created: number;
    expires: number;
    active: number;
    include_text: number;
    last_success: number | null;
    last_error: string | null;
  }[]): SubscriptionView[] {
    return rows.map((r) => ({
      id: r.id,
      peer: r.peer,
      kind: (r.kind === "mcp" ? "mcp" : "webhook") as SubscriptionKind,
      target: r.target,
      created: r.created,
      expires: r.expires,
      active: r.active === 1,
      includeText: r.include_text === 1,
      lastSuccess: r.last_success,
      lastError: r.last_error,
    }));
  }

  private subscriptionRow(id: string) {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        peer: string;
        kind: string;
        target: string;
        created: number;
        expires: number;
        active: number;
        include_text: number;
        last_success: number | null;
        last_error: string | null;
      }>(
        "SELECT id, peer, kind, target, created, expires, active, include_text, last_success, last_error FROM subscriptions WHERE id = ?",
        id,
      )
      .toArray()[0];
  }

  async listSubscriptions(): Promise<SubscriptionView[]> {
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        peer: string;
        kind: string;
        target: string;
        created: number;
        expires: number;
        active: number;
        include_text: number;
        last_success: number | null;
        last_error: string | null;
      }>(
        "SELECT id, peer, kind, target, created, expires, active, include_text, last_success, last_error FROM subscriptions WHERE active = 1 ORDER BY created, id",
      )
      .toArray();
    return this.subscriptionViews(rows);
  }

  private canAddSubscription(peer: string, now: number): boolean {
    const row = this.ctx.storage.sql
      .exec<{ room_count: number | null; peer_count: number | null }>(
        `SELECT SUM(1) AS room_count, SUM(CASE WHEN peer = ? THEN 1 ELSE 0 END) AS peer_count
         FROM subscriptions WHERE active = 1 AND (expires = 0 OR expires > ?)`,
        peer,
        now,
      )
      .toArray()[0];
    return (row?.room_count ?? 0) < MAX_SUBSCRIPTIONS_PER_ROOM && (row?.peer_count ?? 0) < MAX_SUBSCRIPTIONS_PER_PEER;
  }

  async createSubscription(
    peer: string,
    target: string,
    includeText = false,
  ): Promise<{ view: SubscriptionView; secret: string } | { error: "limit" }> {
    const now = Date.now();
    if (!this.canAddSubscription(peer, now)) return { error: "limit" };
    const id = `sub_${newToken().slice(0, 16)}`;
    const secret = generateWebhookSecret();
    this.ctx.storage.sql.exec(
      "INSERT INTO subscriptions (id, peer, kind, target, secret, created, expires, active, include_text) VALUES (?, ?, 'webhook', ?, ?, ?, 0, 1, ?)",
      id,
      peer,
      target,
      secret,
      now,
      includeText ? 1 : 0,
    );
    const row = this.subscriptionRow(id);
    return { view: this.subscriptionViews(row ? [row] : [])[0]!, secret };
  }

  async includeTextFor(id: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ include_text: number }>("SELECT include_text FROM subscriptions WHERE id = ?", id)
      .toArray()[0];
    return row?.include_text === 1;
  }

  async deleteSubscription(id: string): Promise<boolean> {
    const res = this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM outbox WHERE subscription_id = ?", id);
    return res.rowsWritten > 0;
  }

  async rotateMcpToken(): Promise<string> {
    const token = `mcp_${newToken()}`;
    this.ctx.storage.sql.exec(
      "INSERT INTO meta (k, v) VALUES ('mcp_token_hash', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      await sha256Hex(token),
    );
    return token;
  }

  private async verifyMcpToken(token: string): Promise<boolean> {
    if (!token) return false;
    try {
      const row = this.ctx.storage.sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'mcp_token_hash'")
        .toArray()[0];
      if (!row) return false;
      return row.v === (await sha256Hex(token));
    } catch {
      return false;
    }
  }

  // An event's payload is frozen once delivery starts. Merge new messages only
  // into a row that has never been attempted; otherwise queue a fresh event.
  // 事件一旦开始投递，payload 就冻结；新消息只并入尚未尝试过的待发行，否则排下一个事件。
  private mergeOutbox(subscriptionId: string, peer: string, kind: string, ids: number[], now: number): void {
    const existing = this.ctx.storage.sql
      .exec<{ event_id: string; highwater: number; message_ids: string; count: number }>(
        "SELECT event_id, highwater, message_ids, count FROM outbox WHERE subscription_id = ? AND attempts = 0 AND inflight = 0 ORDER BY rowid LIMIT 1",
        subscriptionId,
      )
      .toArray()[0];
    const incomingMax = Math.max(...ids);
    if (existing) {
      let oldIds: number[] = [];
      try {
        const parsed = JSON.parse(existing.message_ids) as unknown;
        if (Array.isArray(parsed)) oldIds = parsed.filter((x): x is number => typeof x === "number");
      } catch {}
      this.ctx.storage.sql.exec(
        "UPDATE outbox SET highwater = ?, message_ids = ?, count = ? WHERE event_id = ?",
        Math.max(existing.highwater, incomingMax),
        JSON.stringify(mergeMessageIds(oldIds, ids)),
        existing.count + ids.length,
        existing.event_id,
      );
      return;
    }
    const eventId = `evt_${newToken().slice(0, 32)}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO outbox (event_id, subscription_id, peer, kind, highwater, message_ids, count, attempts, inflight, next_at, created, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL)`,
      eventId,
      subscriptionId,
      peer,
      kind,
      incomingMax,
      JSON.stringify(mergeMessageIds([], ids)),
      ids.length,
      now,
      now,
    );
  }

  // Hydrate recipient-visible messages for an include_text event (no binary
  // image data, only attachment metadata). Texts are untrusted data.
  // 组装正文模式下目标身份可见的消息；图片只带元数据不带内容。
  private eventMessagesFor(peer: string, ids: number[]): EventMessage[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.ctx.storage.sql
      .exec<{
        id: number;
        sender: string;
        target: string;
        text: string;
        ts: number;
        kind: string;
        attachment_ids: string | null;
      }>(
        `SELECT id, sender, target, text, ts, kind, attachment_ids FROM messages
         WHERE id IN (${placeholders}) AND (target = ? OR target = 'all') AND sender != ?
         ORDER BY id`,
        ...ids,
        peer,
        peer,
      )
      .toArray();
    const attIds = new Set<string>();
    const parsedIds = new Map<number, string[]>();
    for (const r of rows) {
      if ((r.kind !== "image" && r.kind !== "file") || !r.attachment_ids) continue;
      try {
        const parsed = JSON.parse(r.attachment_ids) as unknown;
        if (Array.isArray(parsed)) {
          const list = parsed.filter((x): x is string => typeof x === "string");
          parsedIds.set(r.id, list);
          for (const id of list) attIds.add(id);
        }
      } catch {}
    }
    const attMeta = new Map<string, EventAttachment>();
    if (attIds.size > 0) {
      const arr = [...attIds];
      const found = this.ctx.storage.sql
        .exec<{
          id: string;
          name: string;
          mime: string;
          size: number;
          width: number | null;
          height: number | null;
        }>(
          `SELECT id, name, mime, size, width, height FROM attachments WHERE id IN (${arr.map(() => "?").join(",")})`,
          ...arr,
        )
        .toArray();
      for (const a of found) attMeta.set(a.id, a);
    }
    return rows.map((r) => {
      const m: EventMessage = {
        id: r.id,
        from: r.sender,
        to: r.target,
        ts: r.ts,
        kind: r.kind === "image" ? "image" : r.kind === "file" ? "file" : "text",
        text: r.text,
      };
      if (r.kind === "image" || r.kind === "file") {
        const atts = (parsedIds.get(r.id) ?? [])
          .map((id) => attMeta.get(id))
          .filter((a): a is EventAttachment => Boolean(a));
        if (atts.length > 0) m.attachments = atts;
      }
      return m;
    });
  }

  // Coalesces new messages into one pending outbox row per subscription and
  // kicks off delivery. Never blocks the sender: the message row is committed.
  // 新消息按订阅合并进 outbox 并在后台投递，不阻塞发送。
  private queueNotifications(msgs: Msg[]): void {
    if (msgs.length === 0) return;
    let subs: { id: string; peer: string; kind: string }[];
    try {
      const now = Date.now();
      subs = this.ctx.storage.sql
        .exec<{ id: string; peer: string; kind: string }>(
          "SELECT id, peer, kind FROM subscriptions WHERE active = 1 AND (expires = 0 OR expires > ?)",
          now,
        )
        .toArray();
    } catch {
      return;
    }
    if (subs.length === 0) return;
    const recipients = collectRecipients(msgs, subs.map((s) => s.peer));
    if (recipients.size === 0) return;
    const now = Date.now();
    let touched = false;
    for (const s of subs) {
      const ids = recipients.get(s.peer);
      if (!ids || ids.length === 0) continue;
      this.mergeOutbox(s.id, s.peer, s.kind, ids, now);
      touched = true;
    }
    if (touched) this.ctx.waitUntil(this.scheduleNotificationFlush(now));
  }

  private async scheduleNotificationFlush(now: number): Promise<void> {
    try {
      const cur = await this.ctx.storage.getAlarm();
      const want = now + 1000;
      if (cur === null || cur > want) await this.ctx.storage.setAlarm(want);
    } catch {
      /* alarm unsupported in some local shims; waitUntil below still flushes */
    }
    await this.flushOutbox();
  }

  async alarm(): Promise<void> {
    await this.flushOutbox();
  }

  private notifyFlush: Promise<void> | null = null;

  private flushOutbox(): Promise<void> {
    if (!this.notifyFlush) {
      this.notifyFlush = this.doFlushOutbox().finally(() => {
        this.notifyFlush = null;
      });
    }
    return this.notifyFlush;
  }

  private async doFlushOutbox(): Promise<void> {
    const now = Date.now();
    type OutRow = {
      event_id: string;
      subscription_id: string;
      peer: string;
      kind: string;
      highwater: number;
      message_ids: string;
      count: number;
      attempts: number;
      inflight: number;
      next_at: number;
      created: number;
      target: string | null;
      secret: string | null;
      active: number | null;
      expires: number | null;
      include_text: number | null;
      principal: string | null;
    };
    let rows: OutRow[];
    try {
      // Per subscription only the oldest row may be delivered, so events keep
      // their order. Payloads are frozen once attempts > 0 (or in flight).
      // 每个订阅只投最老的一条，保证顺序；已开始投递的事件 payload 不再变化。
      rows = this.ctx.storage.sql
        .exec<OutRow>(
          `SELECT o.event_id, o.subscription_id, o.peer, o.kind, o.highwater, o.message_ids,
                  o.count, o.attempts, o.inflight, o.next_at, o.created,
                  s.target AS target, s.secret AS secret, s.active AS active, s.expires AS expires,
                  s.include_text AS include_text, s.principal AS principal
           FROM outbox o LEFT JOIN subscriptions s ON s.id = o.subscription_id
           WHERE o.next_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM outbox o2
               WHERE o2.subscription_id = o.subscription_id AND o2.rowid < o.rowid
             )
           ORDER BY o.next_at, o.rowid
           LIMIT 20`,
          now,
        )
        .toArray();
    } catch {
      return;
    }
    for (const row of rows) {
      if (!row.target || !row.secret || row.active !== 1 || ((row.expires ?? 0) > 0 && (row.expires ?? 0) <= now)) {
        this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
        continue;
      }
      let ids: number[] = [];
      try {
        const parsed = JSON.parse(row.message_ids) as unknown;
        if (Array.isArray(parsed)) ids = parsed.filter((x): x is number => typeof x === "number");
      } catch {}
      const ev: EventData = {
        eventId: row.event_id,
        room: this.ctx.id.name ?? "",
        recipient: row.peer,
        roomInstance: this.instanceId(),
        highwater: row.highwater,
        messageIds: ids,
        count: row.count,
        createdAt: row.created,
      };
      const isMcp = row.kind === "mcp";
      const includeText = row.include_text === 1;
      // Account-level subscriptions are re-authorized at delivery time so a
      // revoked grant (or a downgraded allow_text) stops delivery immediately.
      // 账号级订阅在投递时复查 grant：撤权或降级后立即停投。
      if (isMcp && row.principal) {
        let allowed = true;
        try {
          const admin = this.env.ADMIN.get(this.env.ADMIN.idFromName("admin"));
          allowed = await admin.grantActive(row.principal, this.ctx.id.name ?? "", row.peer, includeText);
        } catch {
          this.ctx.storage.sql.exec("UPDATE outbox SET next_at = ? WHERE event_id = ?", Date.now() + 60_000, row.event_id);
          continue;
        }
        if (!allowed) {
          this.ctx.storage.sql.exec("DELETE FROM outbox WHERE subscription_id = ?", row.subscription_id);
          this.ctx.storage.sql.exec(
            "UPDATE subscriptions SET active = 0, last_error = ? WHERE id = ?",
            "grant revoked",
            row.subscription_id,
          );
          continue;
        }
      }
      let messages: EventMessage[] | undefined;
      let truncated = false;
      if (includeText) {
        messages = this.eventMessagesFor(row.peer, ids);
        // Drop trailing messages until the payload fits the 256 KiB cap.
        // 超出字节上限时从后往前裁，并标 truncated。
        for (;;) {
          const candidate = isMcp
            ? buildMcpEventPayload(ev, messages, truncated)
            : buildWebhookPayload(ev, messages, truncated);
          if (new TextEncoder().encode(JSON.stringify(candidate)).length <= MAX_EVENT_BYTES || messages.length === 0) {
            break;
          }
          messages = messages.slice(0, messages.length - 1);
          truncated = true;
        }
      }
      const payload = isMcp
        ? buildMcpEventPayload(ev, messages, truncated)
        : buildWebhookPayload(ev, messages, truncated);
      const body = JSON.stringify(payload);
      if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) {
        this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
        this.ctx.storage.sql.exec(
          "UPDATE subscriptions SET last_error = ? WHERE id = ?",
          "event too large",
          row.subscription_id,
        );
        continue;
      }
      // Claim the row before the network call: from here the payload/event_id
      // is frozen, and new messages queue as a following event.
      // 先认领再联网：此后 payload 冻结，新消息排下一个事件。
      const attempts = row.attempts + 1;
      const claim = this.ctx.storage.sql.exec(
        "UPDATE outbox SET attempts = ?, inflight = 1, next_at = ? WHERE event_id = ? AND inflight = ?",
        attempts,
        now + 60_000,
        row.event_id,
        row.inflight,
      );
      if (claim.rowsWritten === 0) continue;

      const tsSec = Math.floor(Date.now() / 1000);
      let sig: string;
      try {
        sig = await signWebhook(row.secret, row.event_id, tsSec, body);
      } catch {
        this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
        this.ctx.storage.sql.exec(
          "UPDATE subscriptions SET last_error = ? WHERE id = ?",
          "invalid signing secret",
          row.subscription_id,
        );
        continue;
      }
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "agmsg-cf-notify/1",
        "webhook-id": row.event_id,
        "webhook-timestamp": String(tsSec),
        "webhook-signature": sig,
      };
      if (isMcp) headers["x-mcp-subscription-id"] = row.subscription_id;

      let status = 0;
      let errMsg = "";
      try {
        const res = await fetch(row.target, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        status = res.status;
        if (res.ok) {
          this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
          this.ctx.storage.sql.exec(
            "UPDATE subscriptions SET last_success = ?, last_error = NULL WHERE id = ?",
            Date.now(),
            row.subscription_id,
          );
          continue;
        }
        errMsg = `HTTP ${status}`;
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      if (isMcp && (status === 410 || status === 413)) {
        this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
        this.ctx.storage.sql.exec("UPDATE subscriptions SET last_error = ? WHERE id = ?", errMsg, row.subscription_id);
        if (status === 410) {
          this.ctx.storage.sql.exec("UPDATE subscriptions SET active = 0 WHERE id = ?", row.subscription_id);
        }
        continue;
      }
      const delay = retryDelayMs(isMcp ? "mcp" : "webhook", attempts, this.backoffOverride());
      if (delay === null) {
        this.ctx.storage.sql.exec("DELETE FROM outbox WHERE event_id = ?", row.event_id);
        this.ctx.storage.sql.exec(
          "UPDATE subscriptions SET last_error = ? WHERE id = ?",
          errMsg.slice(0, 200),
          row.subscription_id,
        );
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE outbox SET inflight = 0, next_at = ?, last_error = ? WHERE event_id = ?",
          Date.now() + delay,
          errMsg.slice(0, 200),
          row.event_id,
        );
      }
    }
    try {
      const next = this.ctx.storage.sql
        .exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM outbox")
        .toArray()[0];
      if (next && next.next_at !== null) {
        await this.ctx.storage.setAlarm(Math.max(next.next_at, Date.now() + 1000));
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    } catch {
      /* alarm bookkeeping is best effort */
    }
  }

  // ---- MCP Events endpoint (events-only, stateless HTTP) ----
  // 零工具的 MCP 端点：只声明 events 能力，供 ChatGPT Dot 订阅房间事件。

  async handleMcp(request: Request, token: string): Promise<Response> {
    if (request.method !== "POST") return errorResponse(405, "method not allowed");
    if (!(await this.verifyMcpToken(token))) return errorResponse(401, "invalid mcp token");
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {}
    if (!body) return errorResponse(400, "invalid json-rpc body");
    const rpcId = body.id ?? null;
    const method = typeof body.method === "string" ? body.method : "";
    if (!method) return errorResponse(400, "missing method");
    const proto = request.headers.get("mcp-protocol-version") ?? "";
    const claimed = request.headers.get("mcp-method");
    if ((proto === "2026-07-28" || claimed !== null) && claimed !== method) {
      return this.mcpError(rpcId, -32020, "Mcp-Method header missing or mismatched");
    }
    const isNotification = body.id === undefined || body.id === null;
    const params = (body.params && typeof body.params === "object" ? body.params : {}) as Record<string, unknown>;
    try {
      const result = await this.dispatchMcp(method, params);
      if (isNotification) return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result }), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    } catch (err) {
      if (err instanceof McpRpcError) return this.mcpError(rpcId, err.code, err.message, err.data);
      throw err;
    }
  }

  private mcpError(id: unknown, code: number, message: string, data?: Record<string, unknown>): Response {
    const error: Record<string, unknown> = { code, message };
    if (data) error.data = data;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error }), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  private async dispatchMcp(method: string, params: Record<string, unknown>): Promise<unknown> {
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
        return { tools: [] };
      case "events/list":
        return { events: [eventDefinition(this.ctx.id.name ?? "")] };
      case "events/subscribe":
        return this.mcpSubscribe(params);
      case "events/unsubscribe":
        return this.mcpUnsubscribe(params);
      default:
        throw new McpRpcError(-32601, "method not found");
    }
  }

  private async mcpSubscribe(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name : "";
    if (name !== EVENT_NAME) throw new McpRpcError(-32602, "unknown event");
    const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
      string,
      unknown
    >;
    for (const k of Object.keys(args)) {
      if (k !== "recipient" && k !== "room" && k !== "include_text") {
        throw new McpRpcError(-32602, `unknown argument: ${k}`);
      }
    }
    const recipient = typeof args.recipient === "string" ? args.recipient.trim() : "";
    const room = this.ctx.id.name ?? "";
    if (!isValidPeerName(recipient)) throw new McpRpcError(-32602, "invalid recipient");
    if (args.room !== undefined && args.room !== room) throw new McpRpcError(-32602, "room mismatch");
    if (args.include_text !== undefined && typeof args.include_text !== "boolean") {
      throw new McpRpcError(-32602, "include_text must be a boolean");
    }
    const includeText = args.include_text === true;
    const delivery = (params.delivery && typeof params.delivery === "object" ? params.delivery : {}) as Record<
      string,
      unknown
    >;
    if (delivery.mode !== "webhook") throw new McpRpcError(-32602, "only webhook delivery is supported");
    const url = typeof delivery.url === "string" ? delivery.url.trim() : "";
    if (!isValidWebhookUrl(url, this.allowLocalWebhooks())) throw new McpRpcError(-32602, "invalid callback url");
    const secret = typeof delivery.secret === "string" ? delivery.secret.trim() : "";
    if (!isValidWebhookSecret(secret)) throw new McpRpcError(-32602, "invalid signing secret");

    const stored = await this.subscribeMcp(`room:${room}`, recipient, url, secret, includeText);
    return { id: stored.id, refreshBefore: stored.refreshBefore, cursor: null, truncated: false };
  }

  // Shared by the room-scoped endpoint (principal "room:<name>") and the
  // account-level endpoint (OAuth principal). Verifies the callback and stores
  // the subscription; the id is deterministic on principal + URL + args.
  async subscribeMcp(
    principal: string,
    recipient: string,
    url: string,
    secret: string,
    includeText: boolean,
  ): Promise<{ id: string; refreshBefore: string }> {
    const room = this.ctx.id.name ?? "";
    const id = `sub_${(
      await sha256Hex(mcpSubscriptionId(principal, url, EVENT_NAME, { recipient, room, include_text: includeText }))
    ).slice(0, 24)}`;
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec<{ created: number }>("SELECT created FROM subscriptions WHERE id = ?", id)
      .toArray()[0];
    if (!existing && !this.canAddSubscription(recipient, now)) {
      throw new McpRpcError(-32000, "too many subscriptions");
    }
    await this.verifyMcpCallback(id, url, secret, now);
    const expires = now + MCP_SUBSCRIPTION_TTL_MS;
    const accountPrincipal = principal.startsWith("room:") ? "" : principal;
    this.ctx.storage.sql.exec(
      `INSERT INTO subscriptions (id, peer, kind, target, secret, created, expires, active, include_text, principal, last_success, last_error)
       VALUES (?, ?, 'mcp', ?, ?, ?, ?, 1, ?, ?, NULL, NULL)
       ON CONFLICT(id) DO UPDATE SET
         peer = excluded.peer, kind = 'mcp', target = excluded.target, secret = excluded.secret,
         expires = excluded.expires, active = 1, include_text = excluded.include_text,
         principal = excluded.principal, last_error = NULL`,
      id,
      recipient,
      url,
      secret,
      existing?.created ?? now,
      expires,
      includeText ? 1 : 0,
      accountPrincipal,
    );
    return { id, refreshBefore: new Date(expires).toISOString() };
  }

  private async verifyMcpCallback(subId: string, url: string, secret: string, now: number): Promise<void> {
    const cacheKey = await sha256Hex(`${subId}|${url}`);
    const cached = this.ctx.storage.sql
      .exec<{ at: number }>("SELECT at FROM callback_verified WHERE url_hash = ?", cacheKey)
      .toArray()[0];
    if (cached && cached.at > now - VERIFY_CACHE_TTL_MS) return;
    const challenge = `ch_${newToken().slice(0, 32)}`;
    const webhookId = `msg_verification_${newToken().slice(0, 16)}`;
    const body = JSON.stringify({ type: "verification", challenge });
    const ts = Math.floor(Date.now() / 1000);
    let sig: string;
    try {
      sig = await signWebhook(secret, webhookId, ts, body);
    } catch {
      throw new McpRpcError(-32015, "callback verification failed", { reason: "invalid_secret" });
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "agmsg-cf-notify/1",
          "webhook-id": webhookId,
          "webhook-timestamp": String(ts),
          "webhook-signature": sig,
          "x-mcp-subscription-id": subId,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new McpRpcError(-32015, "callback verification failed", { reason: "timeout" });
    }
    if (!res.ok) throw new McpRpcError(-32015, "callback verification failed", { reason: "http_error" });
    let echo = "";
    try {
      const parsed = (await res.json()) as { challenge?: unknown };
      if (typeof parsed.challenge === "string") echo = parsed.challenge;
    } catch {}
    if (!timingSafeStringEqual(echo, challenge)) {
      throw new McpRpcError(-32015, "callback verification failed", { reason: "challenge_failed" });
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO callback_verified (url_hash, at) VALUES (?, ?) ON CONFLICT(url_hash) DO UPDATE SET at = excluded.at",
      cacheKey,
      now,
    );
  }

  private async mcpUnsubscribe(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id =
      typeof params.id === "string"
        ? params.id
        : typeof params.subscriptionId === "string"
          ? params.subscriptionId
          : typeof params.subscription_id === "string"
            ? params.subscription_id
            : "";
    if (!id) throw new McpRpcError(-32602, "missing subscription id");
    await this.deleteSubscription(id);
    return {};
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
    try {
      await this.ctx.storage.deleteAlarm();
    } catch {
      /* no alarm scheduled */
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
      // Drain before replying so the client can actually read the 413 (see
      // handleSendFile). / 先排干再回 413，否则连接被重置读不到状态码。
      await request.arrayBuffer().catch(() => {});
      return errorResponse(413, "image too large");
    }

    const meta = parseImageMeta(request.headers.get("X-Agmsg-Meta"));
    if (!meta) {
      await request.arrayBuffer().catch(() => {});
      return errorResponse(400, "invalid metadata");
    }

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

  private async handleSendFile(request: Request, room: string): Promise<Response> {
    const token = tokenFromRequest(request);
    if (!(await this.verify(token))) return errorResponse(401, "invalid room token");

    const clHeader = request.headers.get("Content-Length");
    if (clHeader === null || !/^\d+$/.test(clHeader.trim())) {
      return errorResponse(411, "content-length required");
    }
    const contentLength = Number(clHeader.trim());
    if (!Number.isSafeInteger(contentLength) || contentLength > MAX_FILE_BYTES) {
      // Drain the body before replying, or the client's upload races the 413
      // and the connection resets before it can read the status.
      // 先把 body 排干再回 413，否则客户端还在传、连接被重置读不到状态码。
      await request.arrayBuffer().catch(() => {});
      return errorResponse(413, "file too large");
    }

    const meta = parseFileMeta(request.headers.get("X-Agmsg-Meta"));
    if (!meta) {
      await request.arrayBuffer().catch(() => {});
      return errorResponse(400, "invalid metadata");
    }

    const data = await request.arrayBuffer();
    if (data.byteLength === 0 || data.byteLength > MAX_FILE_BYTES) {
      return errorResponse(413, data.byteLength === 0 ? "empty file" : "file too large");
    }

    try {
      const messages = await this.sendFile(room, meta, data);
      return json({ messages }, 201);
    } catch (err) {
      if (err instanceof ImageApiError) return errorResponse(err.status, err.code);
      throw err;
    }
  }

  private async handleSendImages(request: Request, room: string): Promise<Response> {
    const token = tokenFromRequest(request);
    if (!(await this.verify(token))) return errorResponse(401, "invalid room token");

    let body: Record<string, unknown> | null = null;
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {}
    if (!body) return errorResponse(400, "invalid body");

    const from = typeof body.from === "string" ? body.from.trim() : "";
    const rawTo = Array.isArray(body.to) ? body.to : String(body.to ?? "").split(",");
    const to = [...new Set(rawTo.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean))];
    const caption = typeof body.text === "string" ? body.text : "";
    const rawImages = Array.isArray(body.images) ? body.images : [];
    if (rawImages.length === 0) return errorResponse(400, "empty images");
    if (rawImages.length > MAX_IMAGES_PER_MESSAGE) {
      return errorResponse(413, `too many images (max ${MAX_IMAGES_PER_MESSAGE})`);
    }
    const inputs: { name: string; width: number | null; height: number | null; data: ArrayBuffer }[] = [];
    for (const item of rawImages) {
      const obj = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
      if (!obj) return errorResponse(400, "invalid image item");
      const bytes = decodeBase64Bytes(obj.data);
      if (!bytes || bytes.byteLength === 0) return errorResponse(400, "invalid image data");
      if (bytes.byteLength > MAX_IMAGE_BYTES) return errorResponse(413, "image too large");
      const dim = (v: unknown): number | null =>
        typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 20000 ? v : null;
      const name = typeof obj.name === "string" ? obj.name : "";
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      inputs.push({ name, width: dim(obj.width), height: dim(obj.height), data: ab });
    }
    const meta: ParsedImageMeta = {
      from,
      to,
      name: inputs[0]?.name ?? "",
      width: inputs[0]?.width ?? null,
      height: inputs[0]?.height ?? null,
      caption,
    };
    if (!isValidPeerName(from)) return errorResponse(400, "invalid sender name");
    if (to.length === 0) return errorResponse(400, "missing target");
    for (const t of to) if (t !== "all" && !isValidPeerName(t)) return errorResponse(400, `invalid target: ${t}`);
    if (new TextEncoder().encode(caption.trim()).length > MAX_IMAGE_CAPTION_BYTES) {
      return errorResponse(400, "caption too large");
    }
    try {
      const messages = await this.sendImageBatch(room, meta, inputs);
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

    let row: { name: string; mime: string; size: number; data: ArrayBuffer | null; disp: string } | undefined;
    try {
      row = this.ctx.storage.sql
        .exec<{ name: string; mime: string; size: number; data: ArrayBuffer | null; disp: string }>(
          "SELECT name, mime, size, data, disp FROM attachments WHERE id = ?",
          id,
        )
        .toArray()[0];
    } catch {
      return errorResponse(404, "attachment not found");
    }
    if (!row) return errorResponse(404, "attachment not found");
    if (row.data === null) return errorResponse(410, "attachment expired");

    const headers: Record<string, string> = {
      "Content-Type": row.mime,
      "Content-Length": String(row.size),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "private, max-age=3600",
    };
    // Generic files download instead of rendering: never let stored bytes
    // become an active document in a browser.
    // 通用文件一律触发下载，不让落库内容在浏览器里当活动文档渲染。
    if (row.disp === "attachment") {
      const name = contentDispositionFilename(row.name ?? "");
      headers["Content-Disposition"] = `attachment; filename="${name.ascii}"; filename*=UTF-8''${name.encoded}`;
    }
    return new Response(row.data, { status: 200, headers });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mcpMatch = url.pathname.match(/^\/mcp\/([^/]+)\/([^/]+)$/);
    if (mcpMatch) {
      const room = decodeSegment(mcpMatch[1] ?? "");
      const token = decodeSegment(mcpMatch[2] ?? "");
      if (!room || !token) return errorResponse(400, "bad path");
      return this.handleMcp(request, token);
    }
    const sendMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/send-image$/);
    if (request.method === "POST" && sendMatch) {
      const room = decodeSegment(sendMatch[1] ?? "");
      if (!room) return errorResponse(400, "invalid room name");
      return this.handleSendImage(request, room);
    }

    const sendFileMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/send-file$/);
    if (request.method === "POST" && sendFileMatch) {
      const room = decodeSegment(sendFileMatch[1] ?? "");
      if (!room) return errorResponse(400, "invalid room name");
      return this.handleSendFile(request, room);
    }

    const sendMultiMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/send-images$/);
    if (request.method === "POST" && sendMultiMatch) {
      const room = decodeSegment(sendMultiMatch[1] ?? "");
      if (!room) return errorResponse(400, "invalid room name");
      return this.handleSendImages(request, room);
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
      const hydrated = this.hydrateRows(batch);
      for (const m of hydrated) {
        ws.send(JSON.stringify({ type: "message", ...m }));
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
        .exec<{ name: string; device: string; note: string; emoji: string }>(
          "SELECT name, device, note, emoji FROM peers ORDER BY name",
        )
        .toArray()
        .map((p) => ({
          name: p.name,
          device: p.device,
          note: p.note,
          emoji: p.emoji,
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
    const refs = new Set<string>();
    const refRows = this.ctx.storage.sql
      .exec<{ attachment_id: string | null; attachment_ids: string | null }>(
        "SELECT attachment_id, attachment_ids FROM messages WHERE attachment_id IS NOT NULL OR attachment_ids IS NOT NULL",
      )
      .toArray();
    for (const r of refRows) {
      if (r.attachment_id) refs.add(r.attachment_id);
      if (r.attachment_ids) {
        try {
          const parsed = JSON.parse(r.attachment_ids) as unknown;
          if (Array.isArray(parsed)) {
            for (const id of parsed) if (typeof id === "string") refs.add(id);
          }
        } catch {}
      }
    }
    const attRows = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM attachments").toArray();
    for (const a of attRows) {
      if (!refs.has(a.id)) this.ctx.storage.sql.exec("DELETE FROM attachments WHERE id = ?", a.id);
    }
  }
}
