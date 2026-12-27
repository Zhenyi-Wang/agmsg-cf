// End-to-end tests for event notifications: REST webhook subscriptions,
// outbox retry / frozen payload, and the MCP Events endpoint.
// 事件通知端到端测试：REST webhook 订阅、outbox 重试/冻结 payload、MCP Events 端点。
// Usage / 用法: node tests/notify-edge.test.mjs <base-url> <master-key>

import http from "node:http";
import crypto from "node:crypto";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const master = process.argv[3] ?? "dev-master";

const fail = (msg) => {
  console.error("FAIL:", msg);
  process.exit(1);
};
const assert = (cond, msg) => {
  if (!cond) fail(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = async (path, { method = "GET", token, body, headers = {} } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
};

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(100);
  }
  fail(`timeout waiting for ${label}`);
}

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const newSecret = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;

function verifySignature(headers, raw, secret) {
  const id = headers["webhook-id"];
  const ts = headers["webhook-timestamp"];
  const sigHeader = headers["webhook-signature"] ?? "";
  const expected = crypto
    .createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64"))
    .update(`${id}.${ts}.${raw}`)
    .digest("base64");
  return sigHeader.split(/\s+/).some((part) => part === `v1,${expected}`);
}

// ---- local receiver / 本地接收端 ----
const received = { hook: [], mcp: [] };
let hookMode = "ok"; // ok | fail-once | always-500
let badChallenge = false;
let hookSecret = null;
let mcpSecret = null;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {}
    if (req.url === "/hook") {
      const entry = { headers: req.headers, raw, body, sigOk: verifySignature(req.headers, raw, hookSecret ?? "") };
      received.hook.push(entry);
      if (hookMode === "fail-once") {
        hookMode = "ok";
        res.writeHead(500);
        res.end("fail once");
        return;
      }
      if (hookMode === "always-500") {
        res.writeHead(500);
        res.end("fail");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === "/mcp") {
      if (body && body.type === "verification") {
        const ok = verifySignature(req.headers, raw, mcpSecret ?? "");
        res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: badChallenge ? "wrong" : body.challenge }));
        return;
      }
      received.mcp.push({
        headers: req.headers,
        raw,
        body,
        sigOk: verifySignature(req.headers, raw, mcpSecret ?? ""),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const hookUrl = `http://127.0.0.1:${port}/hook`;
const mcpUrl = `http://127.0.0.1:${port}/mcp`;

try {
  // ---- room setup ----
  await api("/api/rooms/notifytest", { method: "DELETE", token: master }); // ignore leftovers from a failed run
  const created = await api("/api/rooms", { method: "POST", token: master, body: { name: "notifytest" } });
  assert(created.status === 201, `create room: ${created.status}`);
  const token = created.data.token;
  for (const name of ["cc", "dot", "other"]) {
    const joined = await api("/api/rooms/notifytest/join", { method: "POST", token, body: { name } });
    assert(joined.status === 200, `join ${name}`);
  }
  const send = async (from, to, text) => {
    const res = await api("/api/rooms/notifytest/send", { method: "POST", token, body: { from, to, text } });
    assert(res.status === 201, `send ${text}: ${res.status}`);
    return res.data.messages[0];
  };

  // ---- REST webhook subscription ----
  const unauth = await api("/api/rooms/notifytest/subscriptions", {
    method: "POST",
    body: { peer: "dot", channel: { type: "webhook", url: hookUrl } },
  });
  assert(unauth.status === 401, `subscribe without token should be 401, got ${unauth.status}`);

  const badUrl = await api("/api/rooms/notifytest/subscriptions", {
    method: "POST",
    token,
    body: { peer: "dot", channel: { type: "webhook", url: "http://user:pass@example.com/hook" } },
  });
  assert(badUrl.status === 400, `webhook url with credentials should be 400, got ${badUrl.status}`);

  const sub = await api("/api/rooms/notifytest/subscriptions", {
    method: "POST",
    token,
    body: { peer: "dot", channel: { type: "webhook", url: hookUrl } },
  });
  assert(sub.status === 201, `subscribe: ${sub.status} ${JSON.stringify(sub.data)}`);
  const subId = sub.data.id;
  hookSecret = sub.data.secret;
  assert(subId.startsWith("sub_"), "subscription id prefix");
  assert(hookSecret.startsWith("whsec_"), "secret prefix");

  const listed = await api("/api/rooms/notifytest/subscriptions", { token });
  assert(listed.status === 200, "list subscriptions");
  const row = listed.data.subscriptions.find((s) => s.id === subId);
  assert(row, "subscription missing from list");
  assert(row.peer === "dot" && row.kind === "webhook" && row.target === hookUrl, "subscription view fields");
  assert(!("secret" in row), "list must not leak secret");

  // Direct message wakes the subscriber.
  const m1 = await send("cc", "dot", "hello-1");
  await waitFor(() => received.hook.length === 1, "first webhook delivery");
  const first = received.hook[0];
  assert(first.sigOk, "first webhook signature invalid");
  assert(first.headers["webhook-id"] === first.body.event_id, "webhook-id must equal event_id");
  assert(first.body.type === "room.messages_available", "event type");
  assert(first.body.room === "notifytest" && first.body.recipient === "dot", "event room/recipient");
  assert(first.body.highwater === m1.id, `highwater ${first.body.highwater} != ${m1.id}`);
  assert(first.body.message_ids.includes(m1.id), "message_ids missing id");
  assert(first.body.v === 1 && typeof first.body.created_at === "string", "payload shape");
  assert(!first.raw.includes("hello-1") && !("text" in first.body), "payload must not carry message text");

  // Self message and unsubscribed targets do not wake.
  await send("dot", "dot", "self-note");
  await send("cc", "other", "other-note");
  await sleep(1200);
  assert(received.hook.length === 1, `self/other messages must not deliver (got ${received.hook.length})`);

  // Broadcast reaches the subscriber.
  const allMsg = await send("cc", "all", "broadcast");
  await waitFor(() => received.hook.length === 2, "broadcast webhook delivery");
  assert(received.hook[1].body.message_ids.includes(allMsg.id), "broadcast message id");

  // ---- frozen payload + retry ----
  hookMode = "fail-once";
  const freeze1 = await send("cc", "dot", "freeze-1");
  await waitFor(() => received.hook.length === 3, "first attempt of freeze-1");
  const failedAttempt = received.hook[2];
  const evA = failedAttempt.body.event_id;
  const frozenRaw = failedAttempt.raw;
  assert(failedAttempt.body.highwater === freeze1.id, "freeze-1 highwater");
  // New message arrives while event A is waiting for retry: must not alter A's payload.
  const freeze2 = await send("cc", "dot", "freeze-2");
  await waitFor(
    () => received.hook.filter((h) => h.body.event_id === evA).length >= 2,
    "retry of frozen event A",
  );
  const attemptsA = received.hook.filter((h) => h.body.event_id === evA);
  for (const a of attemptsA) {
    assert(a.raw === frozenRaw, "retried event payload must stay byte-identical");
  }
  await waitFor(() => received.hook.some((h) => h.body.event_id !== evA && h.body.highwater >= freeze2.id), "second event B");
  const evB = received.hook.find((h) => h.body.event_id !== evA && h.body.highwater >= freeze2.id);
  assert(evB.body.event_id !== evA, "B must use a fresh event_id");
  assert(evB.body.message_ids.includes(freeze2.id), "B carries the newer message");
  assert(evB.sigOk, "event B signature invalid");

  // ---- unsubscribe ----
  const del = await api(`/api/rooms/notifytest/subscriptions/${subId}`, { method: "DELETE", token });
  assert(del.status === 200, `unsubscribe: ${del.status}`);
  const countBefore = received.hook.length;
  await send("cc", "dot", "after-unsub");
  await sleep(1500);
  assert(received.hook.length === countBefore, "unsubscribed peer still got a webhook");

  // ---- MCP Events endpoint ----
  const badToken = await api("/api/rooms/notifytest/mcp-token", { method: "POST", body: {} });
  assert(badToken.status === 401, `mcp-token without room token should be 401, got ${badToken.status}`);
  const tok = await api("/api/rooms/notifytest/mcp-token", { method: "POST", token });
  assert(tok.status === 200 && tok.data.path.startsWith("/mcp/notifytest/mcp_"), "mcp-token response");
  const mcpPath = tok.data.path;

  const mcpPost = async (payload, headers = {}) => {
    const res = await fetch(`${base}${mcpPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": payload.method,
        ...headers,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };

  const wrongTok = await fetch(`${base}/mcp/notifytest/mcp_bogus`, {
    method: "POST",
    headers: { "content-type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
  });
  assert(wrongTok.status === 401, `bad mcp token should be 401, got ${wrongTok.status}`);

  const discover = await mcpPost({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} });
  assert(discover.status === 200 && discover.data.result, "server/discover result");
  assert(discover.data.result.supportedVersions.includes("2026-07-28"), "supportedVersions");
  assert(discover.data.result.capabilities && discover.data.result.capabilities.events, "events capability advertised");

  // Legacy initialize handshake (no protocol header / no Mcp-Method required).
  const legacy = await fetch(`${base}${mcpPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
  });
  const legacyData = await legacy.json();
  assert(legacyData.result.capabilities.events, "initialize advertises events");

  // Mcp-Method header mismatch is rejected with -32020.
  const mismatch = await mcpPost(
    { jsonrpc: "2.0", id: 3, method: "events/list", params: {} },
    { "Mcp-Method": "events/subscribe" },
  );
  assert(mismatch.data.error && mismatch.data.error.code === -32020, "Mcp-Method mismatch should be -32020");

  const tools = await mcpPost({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
  assert(Array.isArray(tools.data.result.tools) && tools.data.result.tools.length === 0, "events-only: no tools");

  const list = await mcpPost({ jsonrpc: "2.0", id: 5, method: "events/list", params: {} });
  assert(list.data.result.events.length === 1, "one event advertised");
  assert(list.data.result.events[0].name === "room.messages_available", "event name");
  assert(list.data.result.events[0].delivery.includes("webhook"), "event delivery webhook");

  // Challenge failure then success.
  mcpSecret = newSecret();
  badChallenge = true;
  const subscribeParams = {
    name: "room.messages_available",
    arguments: { recipient: "dot", room: "notifytest" },
    delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
    cursor: null,
  };
  const badSub = await mcpPost({ jsonrpc: "2.0", id: 6, method: "events/subscribe", params: subscribeParams });
  assert(badSub.data.error && badSub.data.error.code === -32015, "bad challenge should be -32015");
  assert(badSub.data.error.data.reason === "challenge_failed", "challenge_failed reason");
  badChallenge = false;

  const subRes = await mcpPost({ jsonrpc: "2.0", id: 7, method: "events/subscribe", params: subscribeParams });
  assert(subRes.data.result && subRes.data.result.id, `mcp subscribe: ${JSON.stringify(subRes.data)}`);
  const mcpSubId = subRes.data.result.id;
  assert(!Number.isNaN(Date.parse(subRes.data.result.refreshBefore)), "refreshBefore ISO");

  const mcpMsg = await send("cc", "dot", "mcp-1");
  await waitFor(() => received.mcp.length === 1, "mcp event delivery");
  const mcpEv = received.mcp[0];
  assert(mcpEv.sigOk, "mcp event signature invalid");
  assert(mcpEv.headers["x-mcp-subscription-id"] === mcpSubId, "X-MCP-Subscription-Id header");
  assert(mcpEv.headers["webhook-id"] === mcpEv.body.eventId, "webhook-id equals eventId");
  assert(mcpEv.body.name === "room.messages_available", "mcp event name");
  assert(mcpEv.body.data.recipient === "dot" && mcpEv.body.data.highwater === mcpMsg.id, "mcp event data");
  assert(!("text" in mcpEv.body.data) && !mcpEv.raw.includes("mcp-1"), "mcp event must not carry text");
  assert(!("messages" in mcpEv.body.data), "pointer mode must not embed messages");

  const unsub = await mcpPost({ jsonrpc: "2.0", id: 8, method: "events/unsubscribe", params: { id: mcpSubId } });
  assert(unsub.status === 200 && !unsub.data.error, "events/unsubscribe");
  await send("cc", "dot", "mcp-2");
  await sleep(1500);
  assert(received.mcp.length === 1, "unsubscribed mcp peer still got an event");

  // ---- MCP Events include_text mode (subtest B) ----
  const sub2 = await mcpPost({
    jsonrpc: "2.0",
    id: 20,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { recipient: "dot", room: "notifytest", include_text: true },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(sub2.data.result && sub2.data.result.id, `include_text subscribe: ${JSON.stringify(sub2.data)}`);
  const sub2Id = sub2.data.result.id;
  assert(sub2Id !== mcpSubId, "include_text subscription uses its own id");
  const synth = `SYNTH-${crypto.randomBytes(6).toString("hex")}`;
  const textMsg = await send("cc", "dot", synth);
  await waitFor(() => received.mcp.length === 2, "include_text mcp event");
  const textEv = received.mcp[1];
  assert(textEv.sigOk, "include_text event signature invalid");
  assert(textEv.headers["x-mcp-subscription-id"] === sub2Id, "include_text subscription header");
  assert(Array.isArray(textEv.body.data.messages), "include_text must embed messages");
  assert(textEv.body.data.messages.length === 1, "only recipient-visible message embedded");
  assert(textEv.body.data.messages[0].id === textMsg.id, "embedded message id");
  assert(textEv.body.data.messages[0].text === synth, "embedded message text matches original");
  assert(textEv.body.data.truncated === false, "truncated flag");
  await mcpPost({ jsonrpc: "2.0", id: 21, method: "events/unsubscribe", params: { id: sub2Id } });

  // Unknown method -> -32601
  const unknown = await mcpPost({ jsonrpc: "2.0", id: 9, method: "events/nope", params: {} });
  assert(unknown.data.error && unknown.data.error.code === -32601, "unknown method should be -32601");

  // ---- unified /mcp: OAuth 2.1 + pairing + grants + multi-room ----
  // wrangler dev builds request URLs from the configured route host, so derive
  // the expected OAuth origin from the metadata itself.
  const prm = await api("/.well-known/oauth-protected-resource");
  assert(prm.status === 200 && typeof prm.data.resource === "string" && prm.data.resource.endsWith("/mcp"), "protected resource metadata");
  const oauthOrigin = new URL(prm.data.resource).origin;
  assert(prm.data.authorization_servers[0] === oauthOrigin, "authorization_servers");
  const asm = await api("/.well-known/oauth-authorization-server");
  assert(asm.status === 200 && asm.data.issuer === oauthOrigin, "auth server metadata issuer");
  assert(asm.data.authorization_endpoint === `${oauthOrigin}/oauth/authorize`, "authorize endpoint");
  assert(asm.data.token_endpoint === `${oauthOrigin}/oauth/token`, "token endpoint");
  assert(asm.data.code_challenge_methods_supported.includes("S256"), "S256 advertised");

  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const reg = await api("/oauth/register", {
    method: "POST",
    body: { client_name: "test-client", redirect_uris: [redirectUri] },
  });
  assert(reg.status === 201 && reg.data.client_id, `oauth register: ${reg.status} ${JSON.stringify(reg.data)}`);
  assert(reg.data.token_endpoint_auth_method === "none", "register auth method none");
  const clientId = reg.data.client_id;

  const pair = await api("/api/pairing-codes", { method: "POST", token: master, body: { principal: "agent1" } });
  assert(pair.status === 201 && pair.data.code.startsWith("pair_"), "pairing code");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const authParams = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "st1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "agmsg",
    resource: `${base}/mcp`,
  });
  const page = await fetch(`${base}/oauth/authorize?${authParams}`);
  assert(page.status === 200 && (await page.text()).includes("pair_code"), "authorize page");

  const form = new URLSearchParams(authParams);
  form.set("pair_code", "pair_wrong");
  const badAuth = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert(badAuth.status === 400, `wrong pair code should be 400, got ${badAuth.status}`);
  form.set("pair_code", pair.data.code);
  const goodAuth = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert(goodAuth.status === 302, `authorize should be 302, got ${goodAuth.status}`);
  const loc = new URL(goodAuth.headers.get("location"));
  assert(loc.origin + loc.pathname === redirectUri, "redirect location");
  assert(loc.searchParams.get("state") === "st1", "state echoed");
  assert(loc.searchParams.get("iss") === oauthOrigin, "iss echoed");
  const authCode = loc.searchParams.get("code");
  assert(authCode && authCode.startsWith("ac_"), "auth code issued");
  const reuse = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert(reuse.status === 400, "pairing code must be single-use");

  const tokenBody = (verifierValue) =>
    new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifierValue,
    }).toString();
  const badTok = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenBody("wrong-verifier"),
  });
  assert(badTok.status === 400, `wrong PKCE verifier should be 400, got ${badTok.status}`);
  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenBody(verifier),
  });
  const tokens = await tokRes.json();
  assert(
    tokRes.status === 200 && tokens.access_token && tokens.refresh_token && tokens.token_type === "Bearer",
    `token exchange: ${JSON.stringify(tokens)}`,
  );
  const access = tokens.access_token;

  const noAuth = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
  });
  assert(noAuth.status === 401, "mcp without bearer should be 401");
  assert((noAuth.headers.get("www-authenticate") ?? "").includes("resource_metadata="), "WWW-Authenticate challenge");

  const unified = async (payload, token = access) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": payload.method,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  const disc = await unified({ jsonrpc: "2.0", id: 30, method: "server/discover", params: {} });
  assert(disc.status === 200 && disc.data.result.capabilities.events, "unified server/discover");
  const listBefore = await unified({ jsonrpc: "2.0", id: 31, method: "events/list", params: {} });
  const defBefore = listBefore.data.result.events[0];
  assert(defBefore.name === "room.messages_available", "unified events/list name");
  assert(defBefore.inputSchema.required.includes("room"), "unified requires room argument");

  const subNoGrant = await unified({
    jsonrpc: "2.0",
    id: 32,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifytest", recipient: "dot" },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(subNoGrant.data.error && subNoGrant.data.error.code === -32001, "subscribe without grant must be -32001");

  const g1 = await api("/api/grants", {
    method: "POST",
    token: master,
    body: { principal: "agent1", room: "notifytest", recipient: "dot" },
  });
  assert(g1.status === 201 && g1.data.allow_text === false, `grant create: ${g1.status}`);
  const glist = await api("/api/grants?principal=agent1", { token: master });
  assert(glist.data.grants.length === 1 && glist.data.grants[0].room === "notifytest", "grant list");

  const subNoText = await unified({
    jsonrpc: "2.0",
    id: 33,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifytest", recipient: "dot", include_text: true },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(subNoText.data.error && subNoText.data.error.code === -32001, "include_text needs allow_text");

  received.mcp.length = 0;
  const usub = await unified({
    jsonrpc: "2.0",
    id: 34,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifytest", recipient: "dot" },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(usub.data.result && usub.data.result.id, `unified subscribe: ${JSON.stringify(usub.data)}`);
  const unifiedSubId = usub.data.result.id;
  const uMsg = await send("cc", "dot", "unified-1");
  await waitFor(() => received.mcp.length === 1, "unified pointer event");
  assert(received.mcp[0].sigOk && received.mcp[0].body.data.highwater === uMsg.id, "unified event payload");
  assert(received.mcp[0].headers["x-mcp-subscription-id"] === unifiedSubId, "unified subscription header");
  assert(!("messages" in received.mcp[0].body.data), "unified pointer event has no messages");

  // Multi-room: one token, second room with allow_text grant.
  await api("/api/rooms/notifytest2", { method: "DELETE", token: master });
  const room2 = await api("/api/rooms", { method: "POST", token: master, body: { name: "notifytest2" } });
  assert(room2.status === 201, "create room2");
  const tok2 = room2.data.token;
  await api("/api/rooms/notifytest2/join", { method: "POST", token: tok2, body: { name: "dot" } });
  const g2 = await api("/api/grants", {
    method: "POST",
    token: master,
    body: { principal: "agent1", room: "notifytest2", recipient: "dot", allow_text: true },
  });
  assert(g2.status === 201 && g2.data.allow_text === true, "grant room2 allow_text");
  const listAfter = await unified({ jsonrpc: "2.0", id: 35, method: "events/list", params: {} });
  const roomProp = listAfter.data.result.events[0].inputSchema.properties.room;
  assert(roomProp.enum === undefined, "room schema stays static (no dynamic enum)");
  const usub2 = await unified({
    jsonrpc: "2.0",
    id: 36,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifytest2", recipient: "dot", include_text: true },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(usub2.data.result && usub2.data.result.id, `unified subscribe room2: ${JSON.stringify(usub2.data)}`);
  const send2 = await api("/api/rooms/notifytest2/send", {
    method: "POST",
    token: tok2,
    body: { from: "cc", to: "dot", text: "room2-hello" },
  });
  assert(send2.status === 201, "send room2");
  await waitFor(() => received.mcp.length === 2, "unified room2 event");
  const ev2 = received.mcp[1];
  assert(ev2.body.data.room === "notifytest2" && ev2.body.data.highwater === send2.data.messages[0].id, "room2 event room/highwater");
  assert(ev2.body.data.messages && ev2.body.data.messages[0].text === "room2-hello", "allow_text grant delivers text");

  // ---- tools: pull / send / join / leave ----
  const toolsRes = await unified({ jsonrpc: "2.0", id: 50, method: "tools/list", params: {} });
  const toolNames = toolsRes.data.result.tools.map((t) => t.name).sort();
  assert(
    JSON.stringify(toolNames) === JSON.stringify(["get_skill", "join", "leave", "pull", "send"]),
    `tools/list: ${JSON.stringify(toolNames)}`,
  );

  const skillRes = await unified({ jsonrpc: "2.0", id: 49, method: "tools/call", params: { name: "get_skill", arguments: {} } });
  const skillText = skillRes.data.result.content[0].text;
  assert(skillRes.data.result.isError === false, "get_skill ok");
  assert(skillText.includes("agmsg-cf skill version:"), "get_skill header with version/sha");
  assert(skillText.includes("agmsg-cf"), "get_skill returns SKILL.md content");
  const zhRes = await unified({ jsonrpc: "2.0", id: 48, method: "tools/call", params: { name: "get_skill", arguments: { lang: "zh" } } });
  assert(zhRes.data.result.content[0].text.includes("AI CLI 异步聊天室"), "get_skill zh returns SKILL-CN.md");

  const toolCall = async (name, args, id = 51) => {
    const res = await unified({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const result = res.data.result;
    let payload = null;
    try {
      payload = JSON.parse(result.content[0].text);
    } catch {}
    return { result, payload };
  };

  const pulled = await toolCall("pull", { room: "notifytest", after: 0, limit: 100 });
  assert(pulled.result.isError === false, `pull tool failed: ${JSON.stringify(pulled.result)}`);
  assert(pulled.payload.messages.some((m) => m.text === "unified-1"), "pull returns recipient-visible message");
  assert(!pulled.payload.messages.some((m) => m.from === "dot"), "pull never returns own messages");
  assert(!pulled.payload.messages.some((m) => m.text === "other-note"), "pull hides messages to other peers");
  assert(pulled.payload.next_after === pulled.payload.messages[pulled.payload.messages.length - 1].id, "next_after");
  const pulledAgain = await toolCall("pull", { room: "notifytest", after: pulled.payload.next_after });
  assert(pulledAgain.payload.messages.length === 0 && pulledAgain.payload.next_after === pulled.payload.next_after, "pull is stateless by after");

  const sent = await toolCall("send", { room: "notifytest", to: "cc", text: "tool-reply" });
  assert(sent.result.isError === false && sent.payload.sent.length === 1, `send tool failed: ${JSON.stringify(sent.result)}`);
  const hist = await api("/api/rooms/notifytest/history?me=cc&after=0&limit=200", { token });
  assert(hist.data.messages.some((m) => m.from === "dot" && m.to === "cc" && m.text === "tool-reply"), "send tool posts as granted recipient");

  // join tool: bad token rejected; good invite token self-grants pointer-only access.
  await api("/api/rooms/notifyjoin", { method: "DELETE", token: master });
  const jRoom = await api("/api/rooms", { method: "POST", token: master, body: { name: "notifyjoin" } });
  assert(jRoom.status === 201, "create notifyjoin");
  const jToken = jRoom.data.token;
  const jBad = await toolCall("join", { room: "notifyjoin", token: "deadbeef" });
  assert(jBad.result.isError === true, "join with bad token must fail");
  const jSubBefore = await unified({
    jsonrpc: "2.0",
    id: 52,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifyjoin", recipient: "agent1" },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(jSubBefore.data.error && jSubBefore.data.error.code === -32001, "no grant before join");
  const jGood = await toolCall("join", { room: "notifyjoin", token: jToken });
  assert(jGood.result.isError === false && jGood.payload.joined === true && jGood.payload.allow_text === false, `join tool failed: ${JSON.stringify(jGood.result)}`);
  const jSubAfter = await unified({
    jsonrpc: "2.0",
    id: 53,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifyjoin", recipient: "agent1" },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(jSubAfter.data.result && jSubAfter.data.result.id, `subscribe after join: ${JSON.stringify(jSubAfter.data)}`);
  const jPull = await toolCall("pull", { room: "notifyjoin", after: 0 });
  assert(jPull.result.isError === false && jPull.payload.recipient === "agent1", "pull after join uses principal identity");
  await unified({ jsonrpc: "2.0", id: 54, method: "events/unsubscribe", params: { id: jSubAfter.data.result.id } });

  // Regression: a pre-granted allow_text must survive a later join (no downgrade).
  const pre = await api("/api/grants", {
    method: "POST",
    token: master,
    body: { principal: "agent1", room: "notifyjoin", recipient: "agent1", allow_text: true },
  });
  assert(pre.status === 201 && pre.data.allow_text === true, "pre-grant allow_text");
  const jAgain = await toolCall("join", { room: "notifyjoin", token: jToken }, 55);
  assert(
    jAgain.result.isError === false && jAgain.payload.allow_text === true,
    `join must keep pre-granted allow_text: ${JSON.stringify(jAgain.result)}`,
  );
  const glistJoin = await api("/api/grants?principal=agent1", { token: master });
  const gJoin = glistJoin.data.grants.find((g) => g.room === "notifyjoin" && g.recipient === "agent1");
  assert(gJoin && (gJoin.allowText === true || gJoin.allow_text === true), "allow_text stays true after join");
  const jSubText = await unified({
    jsonrpc: "2.0",
    id: 56,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifyjoin", recipient: "agent1", include_text: true },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(jSubText.data.result && jSubText.data.result.id, `include_text subscribe after pre-granted join: ${JSON.stringify(jSubText.data)}`);
  await unified({ jsonrpc: "2.0", id: 57, method: "events/unsubscribe", params: { id: jSubText.data.result.id } });

  // Revoking a grant must stop an already-active subscription without unsubscribe.
  const rev2 = await api("/api/grants", {
    method: "DELETE",
    token: master,
    body: { principal: "agent1", room: "notifytest2", recipient: "dot" },
  });
  assert(rev2.status === 200, "revoke room2 grant");
  const countBeforeRevoke = received.mcp.length;
  const sendAfterRevoke = await api("/api/rooms/notifytest2/send", {
    method: "POST",
    token: tok2,
    body: { from: "cc", to: "dot", text: "after-revoke" },
  });
  assert(sendAfterRevoke.status === 201, "send after revoke");
  await sleep(1500);
  assert(received.mcp.length === countBeforeRevoke, "revoked grant must stop active subscription delivery");
  const pullRevoked = await toolCall("pull", { room: "notifytest2", after: 0 });
  assert(pullRevoked.result.isError === true, "pull after grant revoke must be denied");

  await unified({ jsonrpc: "2.0", id: 37, method: "events/unsubscribe", params: { id: unifiedSubId } });
  const countBefore2 = received.mcp.length;
  await send("cc", "dot", "unified-after-unsub");
  await sleep(1200);
  assert(received.mcp.length === countBefore2, "unified unsubscribe stops delivery");

  const gdel = await api("/api/grants", {
    method: "DELETE",
    token: master,
    body: { principal: "agent1", room: "notifytest", recipient: "dot" },
  });
  assert(gdel.status === 200, "grant revoke");
  const subAfterRevoke = await unified({
    jsonrpc: "2.0",
    id: 38,
    method: "events/subscribe",
    params: {
      name: "room.messages_available",
      arguments: { room: "notifytest", recipient: "dot" },
      delivery: { mode: "webhook", url: mcpUrl, secret: mcpSecret },
      cursor: null,
    },
  });
  assert(subAfterRevoke.data.error && subAfterRevoke.data.error.code === -32001, "revoked grant must reject");

  const refRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
  });
  const refTokens = await refRes.json();
  assert(refRes.status === 200 && refTokens.access_token && refTokens.access_token !== tokens.access_token, "refresh token");
  const oldRef = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
  });
  assert(oldRef.status === 400, "old refresh token must be rejected");

  const acct = await api("/api/account-tokens", { method: "POST", token: master, body: { principal: "agent1" } });
  assert(acct.status === 201 && acct.data.path.startsWith("/mcp/mcp_"), "account capability token");
  const capRes = await fetch(`${base}${acct.data.path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 40, method: "server/discover", params: {} }),
  });
  const capData = await capRes.json();
  assert(capRes.status === 200 && capData.result.capabilities.events, "capability token MCP");

  // ---- cleanup ----
  await api("/api/rooms/notifyjoin", { method: "DELETE", token: master });
  await api("/api/rooms/notifytest2", { method: "DELETE", token: master });
  await api("/api/rooms/notifytest", { method: "DELETE", token: master });
  console.log("NOTIFY OK");
} finally {
  server.close();
}
