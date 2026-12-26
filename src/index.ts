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
import { isValidWebhookUrl } from "./notify";
import {
  authorizationServerMetadata,
  authorizePage,
  isValidRedirectUri,
  parseUrlEncoded,
  protectedResourceMetadata,
  type AuthorizeParams,
} from "./oauth";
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

    const origin = url.origin;

    // ---- OAuth 2.1 discovery / flow for the unified /mcp endpoint ----
    if (
      path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return json(protectedResourceMetadata(origin));
    }
    if (
      path === "/.well-known/oauth-authorization-server" ||
      path === "/.well-known/oauth-authorization-server/mcp"
    ) {
      return json(authorizationServerMetadata(origin));
    }
    if (path === "/oauth/register") {
      if (req.method !== "POST") return errorResponse(405, "method not allowed");
      const b = await readBody(req);
      if (!b) return errorResponse(400, "invalid body");
      const rawUris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      const uris = rawUris.filter((u): u is string => typeof u === "string" && isValidRedirectUri(u));
      if (uris.length === 0 || uris.length !== rawUris.length) {
        return json(
          { error: "invalid_client_metadata", error_description: "redirect_uris must be https (or localhost http)" },
          400,
        );
      }
      const client = await adminStub(env).registerOAuthClient({
        name: typeof b.client_name === "string" ? b.client_name : "",
        redirectUris: uris,
      });
      return json(
        {
          client_id: client.clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        201,
      );
    }
    if (path === "/oauth/authorize") {
      const ct = req.headers.get("content-type") ?? "";
      let raw: Record<string, unknown>;
      if (req.method === "POST") {
        raw = ct.includes("application/x-www-form-urlencoded")
          ? parseUrlEncoded(await req.text())
          : ((await readBody(req)) ?? {});
      } else {
        raw = Object.fromEntries(url.searchParams.entries());
      }
      const params: AuthorizeParams = {
        client_id: str(raw.client_id),
        redirect_uri: str(raw.redirect_uri),
        state: str(raw.state),
        code_challenge: str(raw.code_challenge),
        code_challenge_method: str(raw.code_challenge_method),
        scope: str(raw.scope),
        resource: str(raw.resource),
      };
      const admin = adminStub(env);
      const client = params.client_id ? await admin.getOAuthClient(params.client_id) : null;
      const redirectOk = Boolean(client && client.redirectUris.includes(params.redirect_uri));
      if (!client || !redirectOk) return errorResponse(400, "invalid client_id or redirect_uri");
      const redirectError = (error: string, description: string): Response => {
        const dest = new URL(params.redirect_uri);
        dest.searchParams.set("error", error);
        dest.searchParams.set("error_description", description);
        if (params.state) dest.searchParams.set("state", params.state);
        dest.searchParams.set("iss", origin);
        return Response.redirect(dest.toString(), 302);
      };
      if (params.code_challenge_method !== "S256" || !params.code_challenge) {
        return redirectError("invalid_request", "PKCE with code_challenge_method=S256 is required");
      }
      const htmlHeaders = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      };
      if (req.method !== "POST") {
        return new Response(authorizePage(params), { status: 200, headers: htmlHeaders });
      }
      const principal = await admin.redeemPairingCode(str(raw.pair_code));
      if (!principal) {
        return new Response(authorizePage(params, "绑定码无效、已用过或已过期（invalid / used / expired pair code）"), {
          status: 400,
          headers: htmlHeaders,
        });
      }
      const code = await admin.createAuthCode({
        clientId: client.clientId,
        redirectUri: params.redirect_uri,
        codeChallenge: params.code_challenge,
        principal,
        resource: params.resource,
        scope: params.scope,
      });
      const dest = new URL(params.redirect_uri);
      dest.searchParams.set("code", code);
      if (params.state) dest.searchParams.set("state", params.state);
      if (params.resource) dest.searchParams.set("resource", params.resource);
      dest.searchParams.set("iss", origin);
      return Response.redirect(dest.toString(), 302);
    }
    if (path === "/oauth/token") {
      if (req.method !== "POST") return errorResponse(405, "method not allowed");
      const ct = req.headers.get("content-type") ?? "";
      const p: Record<string, unknown> = ct.includes("application/x-www-form-urlencoded")
        ? parseUrlEncoded(await req.text())
        : ((await readBody(req)) ?? {});
      const grantType = str(p.grant_type);
      const admin = adminStub(env);
      if (grantType === "authorization_code") {
        const tokens = await admin.exchangeAuthCode({
          code: str(p.code),
          clientId: str(p.client_id),
          redirectUri: str(p.redirect_uri),
          codeVerifier: str(p.code_verifier),
        });
        if (!tokens) {
          return json({ error: "invalid_grant", error_description: "code, client, redirect_uri or PKCE verifier invalid" }, 400);
        }
        return json({ token_type: "Bearer", ...tokens }, 200);
      }
      if (grantType === "refresh_token") {
        const tokens = await admin.refreshTokens(str(p.refresh_token));
        if (!tokens) return json({ error: "invalid_grant", error_description: "refresh token invalid or expired" }, 400);
        return json({ token_type: "Bearer", ...tokens }, 200);
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }

    // ---- unified MCP endpoint (OAuth bearer or account capability token) ----
    if (path === "/mcp") {
      if (req.method !== "POST") return errorResponse(405, "method not allowed");
      const header = req.headers.get("Authorization") ?? "";
      const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      const admin = adminStub(env);
      const principal = bearer ? await admin.verifyAccessToken(bearer) : null;
      if (!principal) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="agmsg"`,
          },
        });
      }
      return admin.handleMcp(req, principal);
    }
    if (path.startsWith("/mcp/")) {
      const segs = path.split("/").filter((x) => x.length > 0);
      if (segs.length === 2) {
        const token = decodePath(segs[1] ?? "");
        const admin = adminStub(env);
        const principal = token ? await admin.verifyAccountToken(token) : null;
        if (!principal) return errorResponse(401, "invalid mcp token");
        return admin.handleMcp(req, principal);
      }
      if (segs.length === 3) {
        const room = decodePath(segs[1] ?? "");
        if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
        if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
        return roomStub(env, room).fetch(req);
      }
      return errorResponse(404, "not found");
    }

    if (path.startsWith("/ws/")) {
      const room = decodePath(path.slice(4));
      if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
      if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
      return roomStub(env, room).fetch(req);
    }

    const sendImageMatch = path.match(/^\/api\/rooms\/([^/]+)\/send-(?:image|images|file)$/);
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

  // ---- pairing codes / grants / account tokens / 账号级授权 ----
  if (path === "/pairing-codes" && method === "POST") {
    const body = await readBody(req);
    if (!body) return errorResponse(400, "invalid body");
    if (!(await authenticate(req, env, body))) return errorResponse(401, "invalid key");
    const principal = str(body.principal);
    if (!isValidPeerName(principal)) return errorResponse(400, "invalid principal name");
    const created = await adminStub(env).createPairingCode(principal);
    return json(created, 201);
  }

  if (path === "/grants") {
    const earlyBody = method === "POST" || method === "DELETE" ? await readBody(req) : undefined;
    if (method !== "GET" && !earlyBody) return errorResponse(400, "invalid body");
    if (!(await authenticate(req, env, earlyBody ?? undefined))) return errorResponse(401, "invalid key");
    if (method === "GET") {
      const principal = url.searchParams.get("principal");
      return json({ grants: await adminStub(env).listGrants(principal || null) });
    }
    const body = earlyBody as Record<string, unknown>;
    const principal = str(body.principal);
    const room = str(body.room);
    const recipient = str(body.recipient);
    if (!isValidPeerName(principal) || !isValidPeerName(recipient) || !isValidRoomName(room)) {
      return errorResponse(400, "invalid principal/room/recipient");
    }
    if (method === "POST") {
      if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
      const allowText = body.allow_text === true;
      await adminStub(env).addGrant(principal, room, recipient, allowText);
      return json({ principal, room, recipient, allow_text: allowText }, 201);
    }
    if (method === "DELETE") {
      const ok = await adminStub(env).revokeGrant(principal, room, recipient);
      return ok ? json({ ok: true }) : errorResponse(404, "grant not found");
    }
    return errorResponse(405, "method not allowed");
  }

  if (path === "/account-tokens" && method === "POST") {
    const body = await readBody(req);
    if (!body) return errorResponse(400, "invalid body");
    if (!(await authenticate(req, env, body))) return errorResponse(401, "invalid key");
    const principal = str(body.principal);
    if (!isValidPeerName(principal)) return errorResponse(400, "invalid principal name");
    const token = await adminStub(env).issueAccountToken(principal);
    return json({ principal, token, path: `/mcp/${token}` }, 201);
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

  // ---- room event subscriptions / subscription tokens / 房间事件订阅 ----
  const mcpTokenMatch = path.match(/^\/rooms\/([^/]+)\/mcp-token$/);
  if (mcpTokenMatch && method === "POST") {
    const room = decodePath(mcpTokenMatch[1] ?? "");
    if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
    if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
    const stub = roomStub(env, room);
    if (!(await stub.verify(tokenFromRequest(req)))) return errorResponse(401, "invalid room token");
    const token = await stub.rotateMcpToken();
    return json({ room, token, path: `/mcp/${room}/${token}` });
  }

  const subsMatch = path.match(/^\/rooms\/([^/]+)\/subscriptions(?:\/([^/]+))?$/);
  if (subsMatch) {
    const room = decodePath(subsMatch[1] ?? "");
    const subId = subsMatch[2] !== undefined ? decodePath(subsMatch[2]) : null;
    if (!room || !isValidRoomName(room)) return errorResponse(404, "room not found");
    if ((await adminStub(env).roomOwner(room)) === null) return errorResponse(404, "room not found");
    const stub = roomStub(env, room);
    const earlyBody = method === "POST" ? await readBody(req) : undefined;
    if (method === "POST" && !earlyBody) return errorResponse(400, "invalid body");
    if (!(await stub.verify(tokenFromRequest(req, earlyBody ?? undefined)))) {
      return errorResponse(401, "invalid room token");
    }
    if (method === "POST" && subId === null) {
      const body = earlyBody as Record<string, unknown>;
      const peer = str(body.peer);
      if (!isValidPeerName(peer)) return errorResponse(400, "invalid peer name");
      const channel = (body.channel && typeof body.channel === "object" ? body.channel : {}) as Record<
        string,
        unknown
      >;
      const type = str(channel.type) || "webhook";
      if (type !== "webhook") return errorResponse(400, "unsupported channel type");
      const target = str(channel.url);
      if (!isValidWebhookUrl(target, env.NOTIFY_ALLOW_LOCAL_WEBHOOKS === "1")) {
        return errorResponse(400, "invalid webhook url");
      }
      const includeText = body.include_text === true;
      const result = await stub.createSubscription(peer, target, includeText);
      if ("error" in result) return errorResponse(429, "subscription limit reached");
      return json(
        {
          id: result.view.id,
          peer: result.view.peer,
          channel: { type: "webhook", url: result.view.target },
          include_text: result.view.includeText,
          secret: result.secret,
          created: result.view.created,
        },
        201,
      );
    }
    if (method === "GET" && subId === null) {
      return json({ subscriptions: await stub.listSubscriptions() });
    }
    if (method === "DELETE" && subId !== null) {
      const ok = await stub.deleteSubscription(subId);
      return ok ? json({ ok: true }) : errorResponse(404, "subscription not found");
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