// Edge cases: large replay, token rotation closing sockets, room instance reset.
// 边界用例：大批量回放、轮换 token 断开连接、房间重建后实例重置。
// Usage / 用法: node tests/ws-edge.test.mjs <base-url> <master-key>

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const master = process.argv[3] ?? "dev-master";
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
  return { status: res.status, data: text ? JSON.parse(text) : null };
};

const open = (room, token, name, cursor, instance = null) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws/${room}`);
    const inbox = [];
    ws.addEventListener("message", (ev) => {
      const frame = JSON.parse(ev.data);
      if (frame.type === "ready") {
        resolve({ ws, inbox, ready: frame });
        return;
      }
      if (frame.type === "error") return reject(new Error(frame.error));
      inbox.push(frame);
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
    ws.addEventListener("open", () =>
      ws.send(JSON.stringify({ type: "hello", token, name, cursor, instance })),
    );
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const main = async () => {
  const room = `edge-${Date.now().toString(36)}`;
  const created = await api("/api/rooms", { method: "POST", token: master, body: { name: room } });
  if (created.status !== 201) fail(`create: ${created.status}`);
  const token = created.data.token;

  await api(`/api/rooms/${room}/join`, { method: "POST", token, body: { name: "bulk" } });

  // Replay must walk past the 500-row batch limit instead of dropping the middle.
  // 回放必须跨过 500 条分批上限，不能丢掉中间那段。
  const total = 520;
  for (let i = 0; i < total; i++) {
    const sent = await api(`/api/rooms/${room}/send`, {
      method: "POST",
      token,
      body: { from: "sender", to: "bulk", text: `m${i}` },
    });
    if (sent.status !== 201) fail(`bulk send ${i}: ${sent.status}`);
  }
  const bulk = await open(room, token, "bulk", 0);
  await sleep(2500);
  const received = bulk.inbox.filter((m) => m.type === "message").length;
  if (received !== total) fail(`replay delivered ${received}/${total} messages`);
  const ids = bulk.inbox.filter((m) => m.type === "message").map((m) => m.id);
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] !== ids[i - 1] + 1) fail(`replay gap at id ${ids[i - 1]} -> ${ids[i]}`);
  }
  const instance = bulk.ready.instance;
  if (!instance) fail("ready frame missing instance");

  // Rotating the token must drop existing sockets.
  // 轮换 token 必须断开已有连接。
  const closed = new Promise((resolve) => {
    bulk.ws.addEventListener("close", (ev) => resolve(ev.code));
    setTimeout(() => resolve(0), 6000);
  });
  const rotated = await api(`/api/rooms/${room}/rotate-token`, { method: "POST", token: master });
  if (rotated.status !== 200) fail(`rotate: ${rotated.status}`);
  if ((await closed) !== 1008) fail("rotate did not close the live socket");

  // Recreating the room gives a new instance; stale cursors must reset.
  // 房间重建后 instance 变化，旧游标必须重置。
  if ((await api(`/api/rooms/${room}`, { method: "DELETE", token: master })).status !== 200) {
    fail("delete failed");
  }
  const recreated = await api("/api/rooms", { method: "POST", token: master, body: { name: room } });
  if (recreated.status !== 201) fail(`recreate: ${recreated.status}`);
  const token2 = recreated.data.token;
  await api(`/api/rooms/${room}/join`, { method: "POST", token: token2, body: { name: "bulk" } });
  const again = await open(room, token2, "bulk", 999, instance);
  if (!again.ready.reset) fail("ready.reset missing after room recreate");
  again.ws.close();

  await api(`/api/rooms/${room}`, { method: "DELETE", token: master });
  console.log("WS EDGE OK");
};

main().catch((err) => fail(err.message));