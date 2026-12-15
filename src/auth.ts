const ROOM_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;
const PEER_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

export function isValidRoomName(name: string): boolean {
  return ROOM_NAME_RE.test(name);
}

export function isValidPeerName(name: string): boolean {
  return name !== "all" && PEER_NAME_RE.test(name);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

export function newToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

export function tokenFromRequest(req: Request, body?: Record<string, unknown>): string {
  const header = req.headers.get("Authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  const fromBody = body?.token;
  return typeof fromBody === "string" ? fromBody.trim() : "";
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function errorResponse(status: number, message: string): Response {
  return json({ error: message }, status);
}

export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_MESSAGES_PER_ROOM = 5000;
export const MAX_HISTORY_LIMIT = 500;