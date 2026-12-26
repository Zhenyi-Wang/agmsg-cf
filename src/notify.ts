// Pure helpers for room event notifications (generic webhooks + MCP Events).
// 房间事件通知的纯函数：签名、校验、收件人展开、退避等，方便单测。

export const EVENT_NAME = "room.messages_available";
export const MAX_IDS_PER_EVENT = 50;
export const MAX_EVENT_BYTES = 256 * 1024;
export const MAX_SUBSCRIPTIONS_PER_ROOM = 10;
export const MAX_SUBSCRIPTIONS_PER_PEER = 3;

// Generic webhook: first attempt immediate, then 4 retries (5 attempts total).
export const MAX_WEBHOOK_ATTEMPTS = 5;
export const WEBHOOK_BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000, 1_800_000];

// MCP Events: 30s, 2m, 10m, 30m, 1h, 2h then give up.
export const MAX_MCP_ATTEMPTS = 7;
export const MCP_BACKOFF_MS: readonly number[] = [
  30_000, 120_000, 600_000, 1_800_000, 3_600_000, 7_200_000,
];

export interface EventData {
  eventId: string;
  room: string;
  recipient: string;
  roomInstance: string;
  highwater: number;
  messageIds: number[];
  count: number;
  createdAt: number; // epoch ms
}

export interface EventAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
}

export interface EventMessage {
  id: number;
  from: string;
  to: string;
  ts: number;
  kind: "text" | "image" | "file";
  text: string;
  attachments?: EventAttachment[];
}

export interface WebhookPayload {
  v: 1;
  type: typeof EVENT_NAME;
  event_id: string;
  room: string;
  recipient: string;
  room_instance: string;
  highwater: number;
  message_ids: number[];
  count: number;
  created_at: string;
  messages?: EventMessage[];
  truncated?: boolean;
}

export interface McpEventPayload {
  eventId: string;
  name: typeof EVENT_NAME;
  timestamp: string;
  data: {
    room: string;
    recipient: string;
    highwater: number;
    message_ids: number[];
    count: number;
    messages?: EventMessage[];
    truncated?: boolean;
  };
  cursor: null;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// A `whsec_` secret whose base64 body decodes to 24–64 bytes, per the MCP
// Events / Standard Webhooks rules.
// `whsec_` 密钥，base64 解码后 24–64 字节。
export function isValidWebhookSecret(secret: string): boolean {
  if (!secret.startsWith("whsec_")) return false;
  const bytes = fromBase64(secret.slice("whsec_".length));
  return bytes !== null && bytes.length >= 24 && bytes.length <= 64;
}

export function generateWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${toBase64(bytes)}`;
}

async function hmacKey(secret: string): Promise<CryptoKey | null> {
  if (!secret.startsWith("whsec_")) return null;
  const raw = fromBase64(secret.slice("whsec_".length));
  if (!raw || raw.length === 0) return null;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

// Standard Webhooks signature: `v1,<base64(HMAC-SHA256(key, `${id}.${ts}.${body}`))>`
export async function signWebhook(
  secret: string,
  webhookId: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const key = await hmacKey(secret);
  if (!key) throw new Error("invalid webhook secret");
  const signed = `${webhookId}.${timestampSeconds}.${body}`;
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
  return `v1,${toBase64(new Uint8Array(mac))}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Accepts one or more space-separated signatures (key rotation friendly).
export async function verifyWebhookSignature(
  secret: string,
  webhookId: string,
  timestampSeconds: number,
  body: string,
  signatureHeader: string,
): Promise<boolean> {
  if (!signatureHeader) return false;
  let expected: string;
  try {
    expected = (await signWebhook(secret, webhookId, timestampSeconds, body)).slice("v1,".length);
  } catch {
    return false;
  }
  for (const part of signatureHeader.trim().split(/\s+/)) {
    const sig = part.startsWith("v1,") ? part.slice("v1,".length) : part;
    if (timingSafeEqualStr(sig, expected)) return true;
  }
  return false;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

// HTTPS only; reject credentials, IP-literal loopback/private hosts and
// single-label / `.local` / `.internal` names. Cloudflare Workers also block
// private destinations at fetch time; this is the first, cheap gate.
// 仅允许 https 公网域名，挡掉回环/私网/内网短名。
export function isValidWebhookUrl(raw: string, allowLocal = false): boolean {
  if (!raw || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && !(allowLocal && u.protocol === "http:")) return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!host) return false;
  if (allowLocal) return true; // dev/smoke only, gated by NOTIFY_ALLOW_LOCAL_WEBHOOKS

  if (host.startsWith("[")) return false; // IPv6 literal: not needed for v1
  if (/^[\d.]+$/.test(host)) return !isPrivateIpv4(host);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (!host.includes(".")) return false;
  return true;
}

// Collect message ids per peer that should be woken. Direct targets only wake
// that peer if subscribed; `all` expands to every subscribed peer; a peer is
// never woken by its own message.
// 收件人展开：all 展开给所有订阅者，直发只给目标，永远排除发送者。
export function collectRecipients(
  messages: readonly { id: number; from: string; to: string }[],
  subscribedPeers: Iterable<string>,
): Map<string, number[]> {
  const subs = new Set(subscribedPeers);
  const out = new Map<string, number[]>();
  for (const m of messages) {
    const targets = m.to === "all" ? [...subs] : subs.has(m.to) ? [m.to] : [];
    for (const peer of targets) {
      if (peer === m.from) continue;
      const ids = out.get(peer) ?? [];
      ids.push(m.id);
      out.set(peer, ids);
    }
  }
  return out;
}

// Merge old + new message ids, keeping order and only the newest `cap` entries.
export function mergeMessageIds(existing: readonly number[], incoming: readonly number[], cap = MAX_IDS_PER_EVENT): number[] {
  const seen = new Set<number>();
  const all: number[] = [];
  for (const id of [...existing, ...incoming]) {
    if (seen.has(id)) continue;
    seen.add(id);
    all.push(id);
  }
  return all.length > cap ? all.slice(all.length - cap) : all;
}

// Delay before the next attempt after `attempts` failures so far. Returns null
// when the delivery should be given up.
// 第 attempts 次失败后的等待时间；返回 null 表示放弃。
export function retryDelayMs(kind: "webhook" | "mcp", attempts: number, backoffOverride?: readonly number[]): number | null {
  const backoff = backoffOverride ?? (kind === "mcp" ? MCP_BACKOFF_MS : WEBHOOK_BACKOFF_MS);
  if (kind === "webhook" && attempts >= MAX_WEBHOOK_ATTEMPTS) return null;
  if (kind === "mcp" && attempts >= MAX_MCP_ATTEMPTS) return null;
  const idx = Math.min(attempts - 1, backoff.length - 1);
  return idx < 0 ? 0 : backoff[idx]!;
}

// Pointer mode (messages omitted) is the default; text mode embeds only the
// messages visible to the recipient, capped and flagged with `truncated`.
// 默认仅指针；正文模式只附目标身份可见消息，超限截断并标 truncated。
export function buildWebhookPayload(
  ev: EventData,
  messages?: EventMessage[],
  truncated?: boolean,
): WebhookPayload {
  const payload: WebhookPayload = {
    v: 1,
    type: EVENT_NAME,
    event_id: ev.eventId,
    room: ev.room,
    recipient: ev.recipient,
    room_instance: ev.roomInstance,
    highwater: ev.highwater,
    message_ids: ev.messageIds,
    count: ev.count,
    created_at: new Date(ev.createdAt).toISOString(),
  };
  if (messages !== undefined) {
    payload.messages = messages;
    payload.truncated = Boolean(truncated);
  }
  return payload;
}

export function buildMcpEventPayload(
  ev: EventData,
  messages?: EventMessage[],
  truncated?: boolean,
): McpEventPayload {
  const data: McpEventPayload["data"] = {
    room: ev.room,
    recipient: ev.recipient,
    highwater: ev.highwater,
    message_ids: ev.messageIds,
    count: ev.count,
  };
  if (messages !== undefined) {
    data.messages = messages;
    data.truncated = Boolean(truncated);
  }
  return {
    eventId: ev.eventId,
    name: EVENT_NAME,
    timestamp: new Date(ev.createdAt).toISOString(),
    data,
    cursor: null,
  };
}

// Canonical JSON for deterministic subscription ids (object key order ignored).
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function mcpSubscriptionId(principal: string, url: string, name: string, args: unknown): string {
  // Synchronous hash is not available in Workers' WebCrypto; callers pass the
  // identity string to sha256Hex() instead. Kept here as a pure canonical key.
  return `${principal}|${url}|${name}|${canonicalJson(args)}`;
}

export class McpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// Event definition advertised through `events/list`. `room` = fixed single-room
// mode (PoC connector); null = account-level connector where room is a
// subscription argument restricted to the granted rooms.
export function eventDefinition(room: string | null) {
  // Static schema on purpose: authorization is checked at events/subscribe time,
  // so the advertised schema never changes when grants change (no client refresh).
  // schema 保持静态：授权在订阅时校验，增删 grant 不需要客户端刷新连接器。
  const roomProp: Record<string, unknown> = room
    ? { type: "string", description: `Room name; must be '${room}' for this connector.` }
    : {
        type: "string",
        description:
          "Room to subscribe to. Only rooms granted to this connection are accepted (checked at subscribe time).",
      };
  const description = room
    ? `Messages addressed to a peer in the agmsg room '${room}' are waiting. By default the payload is only a wake signal: pull the room history with your own cursor to read them. Set include_text=true to also embed the recipient-visible message texts (capped, with a truncated flag).`
    : `Messages addressed to a peer in one of your granted agmsg rooms are waiting. Subscribe with room + recipient. By default the payload is only a wake signal: pull the room history with your own cursor to read them. Set include_text=true (only when the grant allows it) to also embed the recipient-visible message texts.`;
  return {
    name: EVENT_NAME,
    description,
    delivery: ["webhook"] as const,
    inputSchema: {
      type: "object",
      properties: {
        room: roomProp,
        recipient: { type: "string", description: "Peer name to wake (e.g. the agent's own room identity)." },
        include_text: {
          type: "boolean",
          description:
            "Embed recipient-visible message texts in the event payload. Default false (pointer only).",
        },
      },
      required: room ? ["recipient"] : ["room", "recipient"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        room: { type: "string" },
        recipient: { type: "string" },
        highwater: { type: "integer" },
        message_ids: { type: "array", items: { type: "integer" } },
        count: { type: "integer" },
        messages: {
          type: "array",
          description: "Present only when include_text=true; recipient-visible messages in this event.",
          items: {
            type: "object",
            properties: {
              id: { type: "integer" },
              from: { type: "string" },
              to: { type: "string" },
              ts: { type: "integer" },
              kind: { type: "string", enum: ["text", "image", "file"] },
              text: { type: "string" },
              attachments: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    mime: { type: "string" },
                    size: { type: "integer" },
                    width: { type: ["integer", "null"] },
                    height: { type: ["integer", "null"] },
                  },
                  required: ["id", "name", "mime", "size"],
                },
              },
            },
            required: ["id", "from", "to", "ts", "kind", "text"],
          },
        },
        truncated: {
          type: "boolean",
          description: "True when some message texts were dropped to fit the payload size cap; pull history for the rest.",
        },
      },
      required: ["room", "recipient", "highwater", "message_ids", "count"],
      additionalProperties: false,
    },
  };
}
