// WebSocket image message check for agmsg-cf.
// agmsg-cf 的 WebSocket 图片消息检查。
// Usage / 用法: node tests/ws-image.test.mjs <base-url> <master-key>

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const master = process.argv[3] ?? "dev-master";
const room = `wsimg-${Date.now().toString(36)}`;
const wsBase = base.replace(/^http/, "ws");

const fail = (msg) => {
  console.error("FAIL:", msg);
  process.exit(1);
};

const api = async (path, { method = "GET", token, body, headers } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? (body instanceof Uint8Array ? body : JSON.stringify(body)) : undefined,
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
      ws.send(JSON.stringify({ type: "hello", token, name, cursor, watch })),
    );
  });

const waitFor = (inbox, pred, ms = 4000) =>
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

const encodeMeta = (obj) =>
  Buffer.from(JSON.stringify(obj), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const main = async () => {
  const created = await api("/api/rooms", { method: "POST", token: master, body: { name: room } });
  if (created.status !== 201) fail(`create room: ${created.status}`);
  const token = created.data.token;

  const watcher = await open(token, "watcher", 0, "all");

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04]);
  const meta = encodeMeta({
    from: "alice",
    to: "all",
    name: "ws-pic.jpg",
    width: 64,
    height: 48,
    caption: "ws-cap",
  });

  const sent = await api(`/api/rooms/${room}/send-image`, {
    method: "POST",
    token,
    headers: {
      "Content-Length": String(jpeg.byteLength),
      "X-Agmsg-Meta": meta,
    },
    body: jpeg,
  });
  if (sent.status !== 201) fail(`send-image: ${sent.status} ${JSON.stringify(sent.data)}`);
  const sentMsg = sent.data.messages[0];
  if (!sentMsg || sentMsg.kind !== "image" || !sentMsg.attachment?.id) {
    fail(`unexpected send-image response: ${JSON.stringify(sent.data)}`);
  }

  const liveFrame = await waitFor(
    watcher.inbox,
    (m) => m.type === "message" && m.id === sentMsg.id,
  );
  if (liveFrame.kind !== "image" || liveFrame.attachment?.id !== sentMsg.attachment.id) {
    fail(`live frame mismatch: ${JSON.stringify(liveFrame)}`);
  }
  if ("data" in liveFrame || "data" in liveFrame.attachment) {
    fail("live frame leaked raw data");
  }
  watcher.ws.close();

  // Second WS connects with cursor=0 to verify LEFT JOIN offline replay.
  const replayer = await open(token, "bob", 0);
  const replayFrame = await waitFor(
    replayer.inbox,
    (m) => m.type === "message" && m.id === sentMsg.id,
  );
  if (
    replayFrame.kind !== "image" ||
    replayFrame.attachment?.id !== sentMsg.attachment.id ||
    replayFrame.attachment?.mime !== "image/jpeg" ||
    replayFrame.attachment?.expired !== false
  ) {
    fail(`replay frame mismatch: ${JSON.stringify(replayFrame)}`);
  }
  replayer.ws.close();

  const deleted = await api(`/api/rooms/${room}`, { method: "DELETE", token: master });
  if (deleted.status !== 200) fail(`delete room: ${deleted.status}`);
  console.log("WS IMAGE OK");
};

main().catch((err) => fail(err.message));
