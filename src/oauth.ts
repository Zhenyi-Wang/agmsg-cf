// OAuth 2.1 helpers for the unified /mcp endpoint (DCR + PKCE, pairing code).

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["agmsg"],
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_response_iss_parameter_supported: true,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    token_endpoint_auth_methods_supported: ["none"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["agmsg"],
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// PKCE S256: BASE64URL(SHA256(ASCII(code_verifier)))
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

// Redirect URIs for ChatGPT/Codex and local development clients only.
export function isValidRedirectUri(raw: string): boolean {
  if (!raw || raw.length > 1024) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
  return false;
}

export function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface AuthorizeParams {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  code_challenge_method: string;
  scope: string;
  resource: string;
}

export function hiddenFields(p: AuthorizeParams): string {
  return Object.entries(p)
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${htmlEscape(k)}" value="${htmlEscape(v)}">`,
    )
    .join("\n      ");
}

export function authorizePage(p: AuthorizeParams, error?: string): string {
  const err = error ? `<p class="err">${htmlEscape(error)}</p>` : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agmsg-cf — 授权连接</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 420px; margin: 10vh auto; padding: 0 16px; color: #222; }
  h1 { font-size: 20px; }
  p { line-height: 1.5; font-size: 14px; color: #444; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 10px; font-size: 16px; border: 1px solid #bbb; border-radius: 6px; }
  button { margin-top: 14px; width: 100%; padding: 10px; font-size: 16px; border: 0; border-radius: 6px; background: #2563eb; color: #fff; }
  .err { color: #b91c1c; font-weight: 600; }
</style>
</head>
<body>
  <h1>agmsg-cf 连接授权</h1>
  <p>请粘贴管理员给你的绑定码（pair code），以把这一个连接器绑定到对应的 agmsg 身份（principal）。绑定码一次有效，10 分钟内过期。</p>
  ${err}
  <form method="POST" action="/oauth/authorize">
      ${hiddenFields(p)}
    <input type="text" name="pair_code" placeholder="pair_..." autocomplete="off" autofocus required>
    <button type="submit">授权连接</button>
  </form>
</body>
</html>`;
}

export function parseUrlEncoded(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const params = new URLSearchParams(raw);
  for (const [k, v] of params) out[k] = v;
  return out;
}
