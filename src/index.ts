import page from "../web/index.html";
import vendorJs from "../web/vendor/markdown.min.js.txt";
import { initText, skillTarball } from "./install";
import { MIN_CLIENT, SKILL_VERSION } from "./version";
import { Admin } from "./admin";
import { Room } from "./room";
import {
  MAX_MESSAGE_BYTES,
  errorResponse,
  isValidPeerName,
  isValidRoomName,
  json,
  tokenFromRequest,
} from "./auth";
import { isValidAttachmentId } from "./images";
import type { AppEnv } from "./types";

export { Admin, Room };

type Auth = { kind: "master" } | { kind: "key"; id: string };

function timingSafeEqual(a: string, b: string): boolean {
  const ae = new TextEncoder().encode(a);
  const be = new TextEncoder().encode(b);
  if (ae.length !== be.length) return false;
  let diff = 0;
  for (let i = 0; i < ae.length; i++) diff |= (ae[i] ?? 0) ^ (be[i] ?? 0);
  return diff === 0;
}

function decodePath(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function adminStub(env: AppEnv) {
  return env.ADMIN.get(env.ADMIN.idFromName("admin"));
}

function roomStub(env: AppEnv, name: string) {
  return env.ROOM.get(env.ROOM.idFromName(name));
}

async function authenticate(req: Request, env: AppEnv, body?: Record<string, unknown>): Promise<Auth | null> {
  const token = tokenFromRequest(req, body);
  if (!token) return null;
  if (env.MASTER_KEY && timingSafeEqual(token, env.MASTER_KEY)) return { kind: "master" };
  const key = await adminStub(env).verifyKey(token);
  return key ? { kind: "key", id: key.id } : null;
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const PAGE = page.replace(
  "<!--VENDOR-->",
  () => `<script>${vendorJs.replace(/<\/script/gi, "<\\/script")}</script>`,
);

function html(): Response {
  return new Response(PAGE, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export default {
  async fetch(req: Request, env: AppEnv): Promise<Response> {
    try {
      return await route(req, env);
    } catch (err) {
      console.error("unhandled", err);
      return errorResponse(500, "internal error");
    }
  },
};

async function route(req: Request, env: AppEnv): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path.startsWith("/r/")) return html();

    if (path === "/version") {
      const meta = (env as { CF_VERSION_METADATA?: { id?: string } })
        .CF_VERSION_METADATA;
      return new Response(
        JSON.stringify({
          version: SKILL_VERSION,
          minClient: MIN_CLIENT,
          build: meta?.id ?? null,
        }),
        {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-cache",
          },
        },
      );
    }

    if (path === "/init") {
      return new Response(initText(url.origin, url.searchParams.get("room"), url.searchParams.get("lang")), {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" },
      });
    }

    if (path === "/install.tar.gz") {
      return new Response(await skillTarball(), {
        headers: {
          "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="agmsg-cf.tar.gz"',
          "cache-control": "public, max-age=60",
        },
      });
    }

    if (path.startsWith("/ws/")) {
      const room = decodePath(path.slice(4));
      if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
      if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
      return roomStub(env, room).fetch(req);
    }

    const sendImageMatch = path.match(/^\/api\/rooms\/([^/]+)\/send-images?$/);
    if (req.method === "POST" && sendImageMatch) {
      const room = decodePath(sendImageMatch[1] ?? "");
      if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
      if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
      return roomStub(env, room).fetch(req);
    }

    const attachmentMatch = path.match(/^\/api\/rooms\/([^/]+)\/attachments\/([^/]+)$/);
    if (req.method === "GET" && attachmentMatch) {
      const room = decodePath(attachmentMatch[1] ?? "");
      if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
      if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
      const id = decodePath(attachmentMatch[2] ?? "");
      if (!id || !isValidAttachmentId(id)) return errorResponse(400, "invalid attachment id");
      return roomStub(env, room).fetch(req);
    }

    if (!path.startsWith("/api/")) return errorResponse(404, "not found");
    return handleApi(req, env, url);
}

// Key lifetime in seconds. Default one day, 0 = never, max one year.
// 授权 key 有效期（秒）：默认 1 天，0 表示永久，上限 1 年。
const DEFAULT_KEY_TTL = 86400;
const MAX_KEY_TTL = 366 * 86400;
function keyTtl(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return DEFAULT_KEY_TTL;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_KEY_TTL) return null;
  return n;
}

async function handleApi(req: Request, env: AppEnv, url: URL): Promise<Response> {
  const path = url.pathname.slice(4); // Drop "/api" / 去掉 /api 前缀
  const method = req.method;

  // ---- admin keys / 授权 key ----
  if (path === "/admin/keys") {
    const earlyBody = method === "POST" ? await readBody(req) : undefined;
    const auth = await authenticate(req, env, earlyBody ?? undefined);
    if (!auth || auth.kind !== "master") return errorResponse(401, "master key required");
    if (method === "GET") return json({ keys: await adminStub(env).listKeys() });
    if (method === "POST") {
      if (!earlyBody) return errorResponse(400, "invalid body");
      const label = str(earlyBody.label) || "unnamed";
      const ttl = keyTtl(earlyBody.ttl);
      if (ttl === null) return errorResponse(400, "invalid ttl");
      const created = await adminStub(env).createKey(label, ttl);
      return json({ id: created.id, key: created.key, expires: created.expires }, 201);
    }
    return errorResponse(405, "method not allowed");
  }

  const keyRevoke = path.match(/^\/admin\/keys\/([^/]+)$/);
  if (keyRevoke && method === "DELETE") {
    const auth = await authenticate(req, env);
    if (!auth || auth.kind !== "master") return errorResponse(401, "master key required");
    const keyId = decodePath(keyRevoke[1] ?? "");
    if (!keyId) return errorResponse(400, "invalid key id");
    const ok = await adminStub(env).revokeKey(keyId);
    return ok ? json({ ok: true }) : errorResponse(404, "key not found");
  }

  // ---- rooms collection / 房间集合 ----
  if (path === "/rooms") {
    const earlyBody = method === "POST" ? await readBody(req) : undefined;
    if (method === "POST" && !earlyBody) return errorResponse(400, "invalid body");
    const auth = await authenticate(req, env, earlyBody ?? undefined);
    if (!auth) return errorResponse(401, "invalid key");
    if (method === "GET") {
      const rooms = await adminStub(env).listRooms(auth.kind === "master" ? null : auth.id);
      return json({ rooms });
    }
    if (method === "POST") {
      const body = earlyBody as Record<string, unknown>;
      const name = str(body.name);
      if (!isValidRoomName(name)) return errorResponse(400, "invalid room name");
      const owner = auth.kind === "master" ? "master" : auth.id;
      const result = await adminStub(env).createRoom(name, owner);
      if (result === "exists") return errorResponse(409, "room already exists");
      return json({ room: result.room, token: result.token }, 201);
    }
    return errorResponse(405, "method not allowed");
  }

  // ---- single room / 单个房间 ----
  const m = path.match(/^\/rooms\/([^/]+)(?:\/([a-z-]+))?$/);
  if (!m) return errorResponse(404, "not found");
  const room = decodePath(m[1] ?? "");
  const action = m[2] ?? "";
  if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
  const owner = await adminStub(env).roomOwner(room);
  if (owner === null) return errorResponse(404, "room not found");

  if (method === "DELETE" && action === "") {
    const auth = await authenticate(req, env);
    if (!auth) return errorResponse(401, "invalid key");
    if (auth.kind !== "master" && auth.id !== owner) return errorResponse(403, "not room owner");
    await roomStub(env, room).destroy();
    await adminStub(env).removeRoom(room);
    return json({ ok: true });
  }

  if (method === "POST" && action === "rotate-token") {
    const auth = await authenticate(req, env);
    if (!auth) return errorResponse(401, "invalid key");
    if (auth.kind !== "master" && auth.id !== owner) return errorResponse(403, "not room owner");
    const token = await roomStub(env, room).rotateToken();
    return json({ room, token });
  }

  if (method === "GET" && action === "peers") {
    const token = tokenFromRequest(req);
    const stub = roomStub(env, room);
    if (!(await stub.verify(token))) return errorResponse(401, "invalid room token");
    const owner = await adminStub(env).roomOwnerLabel(room);
    return json({ peers: await stub.peers(), owner });
  }

  if (method === "GET" && action === "history") {
    const token = tokenFromRequest(req);
    const stub = roomStub(env, room);
    if (!(await stub.verify(token))) return errorResponse(401, "invalid room token");
    const me = url.searchParams.get("me") ?? "";
    if (!isValidPeerName(me)) return errorResponse(400, "invalid peer name");
    const afterRaw = Number(url.searchParams.get("after") ?? "0");
    const beforeRaw = Number(url.searchParams.get("before") ?? "0");
    const limitRaw = Number(url.searchParams.get("limit") ?? "100");
    const messages = await stub.history({
      after: Number.isFinite(afterRaw) ? afterRaw : 0,
      before: Number.isFinite(beforeRaw) ? beforeRaw : 0,
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      me,
      all: url.searchParams.get("all") === "1",
      tail: url.searchParams.get("tail") === "1",
    });
    return json({ messages });
  }

  if (method === "POST" && action) {
    const body = await readBody(req);
    if (!body) return errorResponse(400, "invalid body");
    const stub = roomStub(env, room);
    if (!(await stub.verify(tokenFromRequest(req, body)))) {
      return errorResponse(401, "invalid room token");
    }

    if (action === "join") {
      const name = str(body.name);
      if (!isValidPeerName(name)) return errorResponse(400, "invalid peer name");
      const device = str(body.device);
      if (device && !isValidPeerName(device)) return errorResponse(400, "invalid device name");
      return json(await stub.join(name, str(body.note), device));
    }

    if (action === "leave") {
      const name = str(body.name);
      if (!isValidPeerName(name)) return errorResponse(400, "invalid peer name");
      await stub.leave(name);
      return json({ ok: true });
    }

    if (action === "send") {
      const from = str(body.from);
      const text = str(body.text);
      if (!isValidPeerName(from)) return errorResponse(400, "invalid sender name");
      if (!text) return errorResponse(400, "empty text");
      if (new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) {
        return errorResponse(413, "message too large");
      }
      const raw = Array.isArray(body.to) ? body.to : String(body.to ?? "").split(",");
      const targets = [...new Set(raw.map((t) => str(t)).filter(Boolean))];
      if (targets.length === 0) return errorResponse(400, "missing target");
      for (const t of targets) {
        if (t !== "all" && !isValidPeerName(t)) return errorResponse(400, `invalid target: ${t}`);
      }
      const messages = await stub.send(from, targets, text);
      return json({ messages }, 201);
    }

    return errorResponse(404, "not found");
  }

  return errorResponse(405, "method not allowed");
}