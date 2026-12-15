// WebSocket behavior check for agmsg-cf.
// agmsg-cf 的 WebSocket 行为检查。
// Usage / 用法: node tests/ws.test.mjs <base-url> <master-key>
// Creates a throwaway room, asserts delivery/replay rules, then deletes it.
// 建一个临时房间，验证投递与回放规则，然后删掉。

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const master = process.argv[3] ?? "dev-master";
const room = `wstest-${Date.now().toString(36)}`;
const wsBase = base.replace(/^http/, "ws");

const fail = (msg) => {
  console.error("FAIL:", msg);
  process.exit(1);
};

const api = async (path, { method = "GET", token, body } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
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

const open = (token, name, cursor = 0, watch = undefined) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws/${room}`);
    const inbox = [];
    const waiters = [];
    ws.addEventListener("message", (ev) => {
      const frame = JSON.parse(ev.data);
      if (frame.type === "ready") {
        ws.readyFrame = frame;
        resolve({ ws, inbox });
        return;
      }
      if (frame.type === "error") return reject(new Error(frame.error));
      inbox.push(frame);
      for (const w of [...waiters]) w();
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
    ws.addEventListener("open", () =>
      ws.send(JSON.stringify({ type: "hello", token, name, cursor, watch })),
    );
  });

const waitFor = (inbox, pred, ms = 3000) =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      const hit = inbox.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() > deadline) return reject(new Error("timeout waiting for frame"));
      setTimeout(tick, 50);
    };
    tick();
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const main = async () => {
  const created = await api("/api/rooms", { method: "POST", token: master, body: { name: room } });
  if (created.status !== 201) fail(`create room: ${created.status}`);
  const token = created.data.token;

  const joined = await api(`/api/rooms/${room}/join`, {
    method: "POST",
    token,
    body: { name: "tester", note: "ws" },
  });
  if (joined.status !== 200) fail(`join: ${joined.status}`);

  const a = await open(token, "peer-a", 0);
  const b = await open(token, "peer-b", 0);

  const sent = await api(`/api/rooms/${room}/send`, {
    method: "POST",
    token,
    body: { from: "peer-a", to: "all", text: "broadcast-1" },
  });
  if (sent.status !== 201) fail(`send: ${sent.status}`);
  const msgId = sent.data.messages[0].id;

  await waitFor(b.inbox, (m) => m.type === "message" && m.id === msgId);
  await sleep(400);
  if (a.inbox.some((m) => m.type === "message" && m.id === msgId)) {
    fail("sender received its own broadcast");
  }

  const direct = await api(`/api/rooms/${room}/send`, {
    method: "POST",
    token,
    body: { from: "peer-a", to: "peer-b", text: "direct-1" },
  });
  if (direct.status !== 201) fail(`direct send: ${direct.status}`);
  const directId = direct.data.messages[0].id;
  await waitFor(b.inbox, (m) => m.type === "message" && m.id === directId);
  await sleep(300);
  if (a.inbox.some((m) => m.type === "message" && m.id === directId)) {
    fail("direct message leaked to the sender");
  }

  // A watcher receives direct messages it is not addressed in; a normal peer does not.
  // 监控连接能收到别人的私聊，普通成员收不到。
  const watcher = await open(token, "watcher", 0, "all");
  const outsider = await open(token, "outsider", 0);
  const direct2 = await api(`/api/rooms/${room}/send`, {
    method: "POST",
    token,
    body: { from: "peer-a", to: "peer-b", text: "direct-2" },
  });
  const direct2Id = direct2.data.messages[0].id;
  await waitFor(watcher.inbox, (m) => m.type === "message" && m.id === direct2Id);
  await sleep(400);
  if (outsider.inbox.some((m) => m.type === "message" && m.id === direct2Id)) {
    fail("direct message leaked to an unrelated peer");
  }
  watcher.ws.close();
  outsider.ws.close();

  // Offline replay: b disconnects, a sends, b reconnects with a cursor.
  // 离线补投：B 断开，A 发送，B 带游标重连。
  b.ws.close();
  await sleep(300);
  const offline = await api(`/api/rooms/${room}/send`, {
    method: "POST",
    token,
    body: { from: "peer-a", to: "all", text: "while-offline" },
  });
  const offlineId = offline.data.messages[0].id;
  const b2 = await open(token, "peer-b", directId);
  await waitFor(b2.inbox, (m) => m.type === "message" && m.id === offlineId);

  // A socket that never sends hello must be closed by the server.
  // 不发送 hello 的连接必须被服务端关闭。
  // Local workerd delivers the close ~10s late (workerd#7566), so allow 25s.
  // 本地 workerd 的关闭通知会晚 ~10 秒（workerd#7566），所以放宽到 25 秒。
  const silent = new WebSocket(`${wsBase}/ws/${room}`);
  const silentCode = await new Promise((resolve) => {
    silent.addEventListener("close", (ev) => resolve(ev.code));
    setTimeout(() => resolve(0), 25000);
  });
  silent.close();
  if (silentCode !== 1008) fail(`no-hello socket closed with code ${silentCode}`);

  a.ws.close();
  b2.ws.close();

  // Deleting a room that still has a live socket must close it cleanly.
  // 删除还有在线连接的房间时，必须干净地关闭连接。
  const c = await open(token, "peer-c", 0);
  const closedOnDelete = new Promise((resolve) => {
    c.ws.addEventListener("close", (ev) => resolve(ev.code));
    setTimeout(() => resolve(0), 6000);
  });
  const deleted = await api(`/api/rooms/${room}`, { method: "DELETE", token: master });
  if (deleted.status !== 200) fail(`delete: ${deleted.status}`);
  const code = await closedOnDelete;
  if (code === 0) fail("live socket survived room deletion");
  if (!c.inbox.some((m) => m.type === "closed")) fail("no closed frame before disconnect");
  console.log("WS OK");
};

main().catch((err) => fail(err.message));