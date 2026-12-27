// Exercises agmsg-cf Web UI shell, landing page, in-place i18n, notice bar, overflow menu, and dead-code removal in jsdom.
// 在 jsdom 中测试网页端外壳、首页引导、无刷新 i18n、通知条、更多菜单与死代码清理。
// Usage / 用法: node tests/web-ui.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rawHtml = readFileSync(join(root, "web/index.html"), "utf8");
const vendorJs = readFileSync(join(root, "web/vendor/markdown.min.js.txt"), "utf8");
const pageHtml = rawHtml.replace(
  "<!--VENDOR-->",
  () => `<script>${vendorJs.replace(/<\/script/gi, "<\\/script")}</script>`,
);

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    console.error(new Error().stack);
    process.exit(1);
  }
}

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([["content-type", "application/json"]]),
    async json() {
      return body;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(JSON.stringify(body)).buffer;
    },
  };
}

async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 8));
  }
}

export function createAppDom({
  url = "https://msg.test/r/demo",
  lang = "zh",
  token = "tok_ui_secret",
  name = "bob",
  history = [],
  peers = [],
  owner = null,
  onFetch = null,
  clipboard = null,
  hasIntersectionObserver = true,
} = {}) {
  const roomMatch = new URL(url).pathname.match(/^\/r\/([^/]+)\/?$/);
  const room = roomMatch ? decodeURIComponent(roomMatch[1]) : null;
  let wsInstance = null;
  let reloadCalls = 0;
  let blobCounter = 0;
  const revokedUrls = [];
  const fetchCalls = [];

  let dom = null;
  dom = new JSDOM(pageHtml, {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      if (lang) window.localStorage.setItem("agmsg-cf:lang", lang);
      if (room && token) window.localStorage.setItem(`agmsg-cf:token:${room}`, token);
      if (room && name) window.localStorage.setItem(`agmsg-cf:name:${room}`, name);

      if (window.HTMLDialogElement && !window.HTMLDialogElement.prototype.showModal) {
        window.HTMLDialogElement.prototype.showModal = function () {
          if (this.open) {
            const err = new window.DOMException("The element already has an 'open' attribute.", "InvalidStateError");
            throw err;
          }
          this.open = true;
        };
        window.HTMLDialogElement.prototype.close = function () {
          this.open = false;
        };
      }

      try {
        Object.defineProperty(window.location, "reload", {
          configurable: true,
          value() {
            reloadCalls += 1;
          },
        });
      } catch {
        // jsdom Location may be non-configurable in some versions
      }

      if (clipboard) {
        Object.defineProperty(window.navigator, "clipboard", {
          configurable: true,
          value: clipboard,
        });
      }

      window.WebSocket = class FakeWebSocket {
        constructor(wsUrl) {
          this.url = wsUrl;
          this.sent = [];
          this.readyState = 1;
          wsInstance = this;
          queueMicrotask(() => {
            if (this.onopen) this.onopen({});
          });
        }
        send(data) {
          this.sent.push(data);
        }
        close() {
          this.readyState = 3;
        }
      };

      if (hasIntersectionObserver) {
        window.IntersectionObserver = class FakeIntersectionObserver {
          constructor(cb) {
            this.cb = cb;
          }
          observe(target) {
            queueMicrotask(() => {
              this.cb([{ isIntersecting: true, target }], this);
            });
          }
          unobserve() {}
          disconnect() {}
        };
      } else {
        window.IntersectionObserver = undefined;
      }

      window.URL.createObjectURL = () => {
        blobCounter += 1;
        return `blob:https://msg.test/${blobCounter}`;
      };
      window.URL.revokeObjectURL = (u) => {
        revokedUrls.push(u);
      };

      window.fetch = async (fetchUrl, init = {}) => {
        const u = String(fetchUrl);
        fetchCalls.push({ url: u, init });
        if (onFetch) {
          const custom = await onFetch(u, init, { dom, makeJsonResponse });
          if (custom !== undefined) return custom;
        }
        if (u.endsWith("/join")) {
          return makeJsonResponse(200, { maxId: history.length, instance: "inst-ui" });
        }
        if (u.endsWith("/peers")) {
          return makeJsonResponse(200, { owner, peers });
        }
        if (u.includes("/history")) {
          return makeJsonResponse(200, { messages: history });
        }
        if (u.endsWith("/send")) {
          const body = JSON.parse(init.body || "{}");
          return makeJsonResponse(201, {
            messages: [
              {
                id: 99,
                from: body.from,
                to: body.to,
                ts: Date.now(),
                text: body.text,
                kind: "text",
              },
            ],
          });
        }
        return makeJsonResponse(404, { error: "not found" });
      };
    },
  });

  return {
    dom,
    win: dom.window,
    doc: dom.window.document,
    get ws() {
      return wsInstance;
    },
    get reloadCalls() {
      return reloadCalls;
    },
    revokedUrls,
    fetchCalls,
    sendWs(frame) {
      assert(
        wsInstance && typeof wsInstance.onmessage === "function",
        `WebSocket not connected (ws=${Boolean(wsInstance)}, fetches=${fetchCalls.map((c) => c.url).join(",")})`,
      );
      wsInstance.onmessage({ data: JSON.stringify(frame) });
    },
  };
}

async function testRootLandingPage() {
  const ctx = createAppDom({ url: "https://msg.test/", lang: "zh", token: "", name: "" });
  await flush();
  const { doc } = ctx;
  const landing = doc.getElementById("landing");
  const appMain = doc.getElementById("app-main");
  assert(landing && landing.hidden === false, "#landing must be visible on /");
  assert(appMain && appMain.hidden === true, "#app-main must be hidden on /");
  assert(landing.querySelector("#landing-form"), "#landing must contain #landing-form");
  assert(landing.querySelector("#landing-room"), "#landing must contain #landing-room");
  assert(landing.querySelector('a[href="/init"]'), '#landing must contain a[href="/init"]');
  const bodyText = doc.body.textContent || "";
  assert(!bodyText.includes("/r/."), "landing text must not contain broken '/r/.'");
  assert(!bodyText.includes("<room>"), "landing text must not contain literal '<room>'");

  const landingLang = doc.getElementById("landing-lang");
  assert(landingLang, "#landing-lang must exist");
  const zhText = landing.textContent;
  landingLang.click();
  assert(doc.documentElement.lang === "en", "landing language switch must set lang='en'");
  assert(ctx.reloadCalls === 0, "landing language switch must not reload page");
  const enText = landing.textContent;
  assert(enText !== zhText, "landing text must update between zh and en");
  assert(!/[\u4e00-\u9fff]/.test(landing.textContent.replace(/中/g, "")), "landing in en mode should not leak Chinese");
  landingLang.click();
  assert(doc.documentElement.lang === "zh-CN", "landing language switch back to zh must set lang='zh-CN'");
  assert(ctx.reloadCalls === 0, "landing language switch back must not reload page");
}

async function testInPlaceLangSwitchPreservesDraft() {
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", peers: [{ name: "alice", online: true }] });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();
  const { doc } = ctx;
  const input = doc.getElementById("input");
  const sendBtn = doc.getElementById("send");
  const langBtn = doc.getElementById("lang");
  assert(input && sendBtn && langBtn, "expected #input, #send, #lang");
  input.value = "保留草稿";
  langBtn.click();
  assert(doc.documentElement.lang === "en", "expected document.documentElement.lang === 'en'");
  assert(input.value === "保留草稿", "draft text must be preserved across language switch");
  assert(sendBtn.textContent.trim() === "Send", `expected #send text 'Send', got '${sendBtn.textContent}'`);
  assert(ctx.reloadCalls === 0, "language switch must not call location.reload()");
}

async function testStatusAndTruncatedNoticeDecoupled() {
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    onFetch: (u) => {
      if (u.endsWith("/send")) {
        return makeJsonResponse(500, { error: "boom" });
      }
      return undefined;
    },
  });
  await flush();
  const { doc } = ctx;
  ctx.sendWs({ type: "ready", maxId: 5, truncated: true, peers: [] });
  await flush();

  const status = doc.getElementById("status");
  const noticeBar = doc.getElementById("notice-bar");
  const noticeText = doc.getElementById("notice-text");
  assert(status && status.classList.contains("on"), "#status must have class 'on' on ready");
  assert(status.textContent.trim() === "已连接", `expected #status '已连接', got '${status.textContent}'`);
  assert(!status.textContent.includes("bob"), "#status must not display username");
  assert(noticeBar && noticeBar.hidden === false, "#notice-bar must be visible when truncated is true");
  assert(
    noticeText && noticeText.textContent.includes("部分历史已清理"),
    `expected truncated notice text, got '${noticeText?.textContent}'`,
  );

  // Trigger send failure and ensure #status remains connected ("on").
  const input = doc.getElementById("input");
  const sendBtn = doc.getElementById("send");
  input.value = "hello";
  sendBtn.click();
  await flush();
  assert(status.classList.contains("on"), "#status must stay 'on' after send failure");
  assert(!status.classList.contains("off"), "#status must not flip to 'off' after send failure");
  assert(noticeBar.hidden === false, "#notice-bar must stay visible after send failure");
  assert(noticeText.textContent.includes("boom"), `expected error detail in #notice-text, got '${noticeText.textContent}'`);
  assert(input.value === "hello", "failed send must restore input value");

  // Switching language re-translates #status and #notice-bar in place.
  doc.getElementById("lang").click();
  assert(status.textContent.trim() === "Connected", `expected translated #status 'Connected', got '${status.textContent}'`);
  assert(noticeText.textContent.includes("Send failed:"), `expected translated notice, got '${noticeText.textContent}'`);

  doc.getElementById("notice-close").click();
  assert(noticeBar.hidden === true, "#notice-close must hide #notice-bar");
}

async function testOverflowMenuAndCloseRoomPlacement() {
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh" });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();
  const { doc } = ctx;
  const header = doc.querySelector("header");
  const menuBtn = doc.getElementById("menu-btn");
  const menuPanel = doc.getElementById("menu-panel");
  assert(menuBtn && menuPanel, "expected #menu-btn and #menu-panel");
  for (const id of ["close-room", "relogin", "lang", "menu-copy-link"]) {
    const el = doc.getElementById(id);
    assert(el, `missing #${id}`);
    assert(menuPanel.contains(el), `#${id} must live inside #menu-panel`);
    assert(el.parentElement !== header, `#${id} must not be a direct child of <header>`);
  }
  assert(doc.getElementById("relogin").hidden === false, "#relogin must remain visible inside #menu-panel after ready");
  assert(doc.getElementById("close-room").hidden === false, "#close-room must be visible inside #menu-panel after ready");

  assert(menuPanel.hidden === true, "#menu-panel must start hidden");
  menuBtn.click();
  assert(menuPanel.hidden === false, "clicking #menu-btn must open #menu-panel");
  doc.dispatchEvent(new ctx.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert(menuPanel.hidden === true, "pressing Escape must close #menu-panel");
  menuBtn.click();
  assert(menuPanel.hidden === false, "clicking #menu-btn again must re-open #menu-panel");
  menuBtn.click();
  assert(menuPanel.hidden === true, "clicking #menu-btn when open must close #menu-panel");

  // Outside click closes menu.
  menuBtn.click();
  assert(menuPanel.hidden === false, "menu should be open before outside click");
  doc.getElementById("log").click();
  assert(menuPanel.hidden === true, "clicking outside must close #menu-panel");
}

async function testEnglishModeZeroChineseLeaks() {
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "en",
    owner: { id: "master", label: "OwnerBot" },
    peers: [
      { name: "alice", online: true, device: "mac", note: "reviewer" },
      { name: "bob", online: true, device: "web", note: "human" },
    ],
    history: [
      { id: 1, from: "alice", to: "bob", ts: Date.now(), text: "Hello Bob", kind: "text" },
    ],
  });
  await flush();
  ctx.sendWs({
    type: "ready",
    maxId: 1,
    peers: [
      { name: "alice", online: true, device: "mac", note: "reviewer" },
      { name: "bob", online: true, device: "web", note: "human" },
    ],
  });
  ctx.sendWs({
    type: "message",
    id: 2,
    from: "alice",
    to: "bob",
    ts: Date.now() + 1000,
    text: "Secret update",
    kind: "text",
  });
  ctx.sendWs({ type: "error", error: "bad token" });
  await flush();

  const { doc } = ctx;
  const forbidden = ["收件人", "消息 id", "点击插入", "鉴权失败", "未登录", "失败：", "私聊"];
  // Ignore <script>/<style> and the deliberate language switch button text ("中文").
  const clone = doc.body.cloneNode(true);
  for (const el of clone.querySelectorAll("script, style")) el.remove();
  for (const id of ["lang", "setup-lang", "landing-lang"]) {
    const el = clone.getElementById ? clone.getElementById(id) : clone.querySelector(`#${id}`);
    if (el) el.remove();
  }
  const text = clone.textContent || "";
  for (const bad of forbidden) {
    assert(!text.includes(bad), `en mode leaked forbidden Chinese text '${bad}'`);
  }
  for (const el of doc.querySelectorAll("[title], [aria-label], [placeholder]")) {
    for (const attr of ["title", "aria-label", "placeholder"]) {
      const val = el.getAttribute(attr) || "";
      for (const bad of forbidden) {
        assert(!val.includes(bad), `en mode ${attr} leaked forbidden Chinese '${bad}': ${val}`);
      }
      assert(!/[\u4e00-\u9fff]/.test(val), `en mode ${attr} contains Chinese chars: ${val}`);
    }
  }
}

async function testDeadCodeRemoved() {
  assert(!rawHtml.includes(".msg.direct"), "dead CSS '.msg.direct' must be removed");
  assert(!rawHtml.includes("optimisticSeq"), "dead var 'optimisticSeq' must be removed");
  assert(!rawHtml.includes("setFigurePlaceholder"), "dead helper 'setFigurePlaceholder' must be removed");
  assert(rawHtml.includes("agmsg-cf"), "web/index.html must contain 'agmsg-cf'");
  assert(rawHtml.includes("renderMarkdown"), "web/index.html must contain 'renderMarkdown'");
}

async function testPeerDmButtonSyncsWithRecipientsChips() {
  const peers = [
    { name: "alice", online: true },
    { name: "bob", online: true },
  ];
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", peers });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers });
  await flush();
  const { doc } = ctx;
  const aliceDmBtn = doc.querySelector('#peers .peer-dm[data-peer="alice"]');
  assert(aliceDmBtn, "expected sidebar DM button with data-peer='alice'");
  assert(!aliceDmBtn.classList.contains("on"), "DM button should start inactive");
  assert(aliceDmBtn.getAttribute("aria-pressed") === "false", "DM button should start aria-pressed='false'");

  const aliceChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  assert(aliceChip, "expected alice recipient chip");
  aliceChip.click();
  assert(aliceDmBtn.classList.contains("on"), "clicking recipient chip must activate sidebar DM button");
  assert(aliceDmBtn.getAttribute("aria-pressed") === "true", "clicking recipient chip must set aria-pressed='true'");

  const allChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "全体");
  assert(allChip, "expected Everyone recipient chip");
  allChip.click();
  assert(!aliceDmBtn.classList.contains("on"), "clicking Everyone chip must deactivate sidebar DM button");
  assert(aliceDmBtn.getAttribute("aria-pressed") === "false", "clicking Everyone chip must reset aria-pressed='false'");
}

async function testMenuCloseSeparatorMatchesCloseRoom() {
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh" });
  await flush();
  const { doc } = ctx;
  const sep = doc.getElementById("menu-close-sep");
  const closeRoom = doc.getElementById("close-room");
  assert(sep && closeRoom, "expected #menu-close-sep and #close-room");
  assert(sep.hidden === true && closeRoom.hidden === true, "separator and #close-room should start hidden");
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();
  assert(sep.hidden === false && closeRoom.hidden === false, "separator should show when #close-room shows");
  ctx.sendWs({ type: "closed" });
  await flush();
  assert(sep.hidden === true && closeRoom.hidden === true, "separator should hide when room closes");
}

async function testAuthErrorNoticeClearedOnRelogin() {
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh" });
  await flush();
  ctx.sendWs({ type: "error", error: "bad token" });
  await flush();
  const { doc } = ctx;
  const noticeBar = doc.getElementById("notice-bar");
  assert(noticeBar.hidden === false, "auth error notice should be visible");

  doc.getElementById("f-name").value = "bob";
  doc.getElementById("f-token").value = "tok_new_valid";
  doc.getElementById("setup-form").dispatchEvent(new ctx.win.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  assert(noticeBar.hidden === true, "stale auth error notice must clear after successful /join");

  ctx.sendWs({ type: "ready", maxId: 0, truncated: true, peers: [] });
  await flush();
  assert(
    noticeBar.hidden === false && doc.getElementById("notice-text").textContent.includes("部分历史已清理"),
    "truncated warning on subsequent ready must still appear",
  );
}

async function testOptimisticImageMetaPreservedOnLangSwitch() {
  let resolveUpload;
  const uploadPromise = new Promise((r) => { resolveUpload = r; });
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    peers: [{ name: "alice", online: true }],
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/send-image")) return uploadPromise.then(() => makeJsonResponse(201, { messages: [] }));
      return undefined;
    },
  });
  ctx.win.Image = class FakeImage {
    constructor() {
      this.naturalWidth = 100;
      this.naturalHeight = 100;
      this.width = 100;
      this.height = 100;
    }
    set src(val) {
      if (val && typeof this.onload === "function") queueMicrotask(() => this.onload({}));
    }
  };
  if (ctx.win.HTMLCanvasElement) {
    ctx.win.HTMLCanvasElement.prototype.getContext = () => ({
      drawImage() {},
      getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
    });
    ctx.win.HTMLCanvasElement.prototype.toDataURL = (m) => (m === "image/webp" ? "data:image/webp;base64,AAAA" : "data:image/png;base64,AAAA");
    ctx.win.HTMLCanvasElement.prototype.toBlob = (cb, m) => queueMicrotask(() => cb(new ctx.win.Blob([new Uint8Array([1, 2, 3, 4])], { type: m || "image/webp" })));
  }

  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc } = ctx;
  const aliceChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  aliceChip.click();

  const tinyPng = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const file = new ctx.win.File([tinyPng], "pic.png", { type: "image/png" });
  const imageInput = doc.getElementById("image-input");
  Object.defineProperty(imageInput, "files", { value: [file], configurable: true });
  imageInput.dispatchEvent(new ctx.win.Event("change"));
  doc.getElementById("send").click();
  await flush(2);

  const optimistic = doc.querySelector(".msg.optimistic");
  assert(optimistic, "expected in-flight optimistic image message");
  assert(optimistic.dataset.from === "bob", `expected dataset.from='bob', got '${optimistic.dataset.from}'`);
  const tsNum = Number(optimistic.dataset.ts);
  assert(Number.isFinite(tsNum) && tsNum > 1_000_000_000_000, `expected valid dataset.ts, got '${optimistic.dataset.ts}'`);
  const beforeMeta = optimistic.querySelector(".meta").textContent;
  assert(beforeMeta.includes("bob") && beforeMeta.includes("私聊"), `unexpected zh optimistic meta: '${beforeMeta}'`);

  doc.getElementById("lang").click();
  const afterMeta = optimistic.querySelector(".meta").textContent;
  assert(afterMeta.includes("bob"), `optimistic meta lost sender name after lang switch: '${afterMeta}'`);
  assert(afterMeta.includes("Private"), `optimistic meta did not translate DM badge: '${afterMeta}'`);
  assert(!afterMeta.includes("1970"), `optimistic meta fell back to epoch 0: '${afterMeta}'`);

  resolveUpload();
  await flush();
}

async function testRoomOwnerInRoomInfoNotPeers() {
  const peers = [
    { name: "bob", device: "mech", note: "人类", online: true },
    { name: "alice", device: "home", note: "架构评审", online: true },
  ];
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    owner: { id: "master", label: "master" },
    peers,
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers });
  await flush();

  const { doc } = ctx;
  const ownerRow = doc.getElementById("room-owner-row");
  const ownerName = doc.getElementById("room-owner-name");
  const peersHeading = doc.getElementById("peers-heading");
  const peerItems = [...doc.querySelectorAll("#peers li")];

  assert(ownerRow && ownerRow.hidden === false, "#room-owner-row must be visible when owner is returned");
  assert(ownerName && ownerName.textContent === "master", `expected #room-owner-name 'master', got '${ownerName?.textContent}'`);
  assert(peerItems.length === 2, `expected strictly 2 #peers li items, got ${peerItems.length}`);
  for (const li of peerItems) {
    assert(!li.textContent.includes("master"), `owner 'master' must not appear in #peers: '${li.textContent}'`);
    assert(!li.classList.contains("owner"), "#peers li must not have class 'owner'");
  }
  assert(peersHeading && peersHeading.textContent.includes("2/2"), `expected #peers-heading to include '2/2', got '${peersHeading?.textContent}'`);
}

async function testPeersSortingAndTwoLineLayout() {
  const peers = [
    { name: "codex", device: "mini", note: "离线", online: false },
    { name: "alice", device: "home", note: "后端", online: true },
    { name: "bob", device: "mech", note: "", online: true },
  ];
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  ctx.sendWs({ type: "presence", peers });
  await flush();

  const { doc } = ctx;
  const peerItems = [...doc.querySelectorAll("#peers li")];
  const order = peerItems.map((li) => li.querySelector(".name")?.textContent);
  assert(
    JSON.stringify(order) === JSON.stringify(["bob", "alice", "codex"]),
    `expected peer order ["bob","alice","codex"], got ${JSON.stringify(order)}`,
  );

  const [bobLi, aliceLi, codexLi] = peerItems;
  assert(bobLi.querySelector(".self-tag"), "bob row must have .self-tag");
  assert(!bobLi.querySelector(".peer-dm"), "bob (self) row must not have .peer-dm button");
  assert(bobLi.querySelector(".peer-sub")?.textContent === "mech", `expected bob .peer-sub 'mech', got '${bobLi.querySelector(".peer-sub")?.textContent}'`);
  assert(bobLi.querySelector(".peer-top"), "bob row must have .peer-top wrapper");

  assert(aliceLi.querySelector(".peer-sub")?.textContent === "home · 后端", `expected alice .peer-sub 'home · 后端', got '${aliceLi.querySelector(".peer-sub")?.textContent}'`);
  assert(aliceLi.querySelector(".peer-sub")?.title === "home · 后端", `expected alice .peer-sub title 'home · 后端', got '${aliceLi.querySelector(".peer-sub")?.title}'`);
  assert(aliceLi.querySelector(".peer-dm"), "alice row must have .peer-dm button");

  assert(codexLi.classList.contains("offline"), "codex row must have class 'offline'");
}

async function testPeerRowMentionAndDmToggleSync() {
  const peers = [
    { name: "bob", online: true },
    { name: "alice", device: "home", note: "后端", online: true },
  ];
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers });
  await flush();

  const { doc } = ctx;
  const aliceRow = [...doc.querySelectorAll("#peers li")].find(
    (li) => li.querySelector(".name")?.textContent === "alice",
  );
  assert(aliceRow, "expected alice row in #peers");
  aliceRow.click();
  const input = doc.getElementById("input");
  assert(input.value.includes("@alice "), `expected #input.value to contain '@alice ', got '${input.value}'`);

  const dmBtn = aliceRow.querySelector(".peer-dm");
  assert(dmBtn, "expected .peer-dm button on alice row");
  dmBtn.click();

  const aliceChip = () => [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  const allChip = () => [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "全体");
  const freshDmBtn = () => [...doc.querySelectorAll("#peers li")].find((li) => li.querySelector(".name")?.textContent === "alice")?.querySelector(".peer-dm");

  assert(aliceChip()?.classList.contains("on"), "alice recipient chip must be .on after clicking .peer-dm");
  assert(freshDmBtn()?.classList.contains("on"), "alice .peer-dm must be .on after first click");

  freshDmBtn().click();
  assert(allChip()?.classList.contains("on"), "全体 chip must be .on after toggling alice off");
  assert(!freshDmBtn()?.classList.contains("on"), "alice .peer-dm must not be .on after second click");
}

async function testMobileDrawerAndCopyLink() {
  const copied = [];
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    clipboard: {
      async writeText(text) {
        copied.push(text);
      },
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();

  const { doc, win } = ctx;
  const sidebar = doc.getElementById("sidebar");
  const toggle = doc.getElementById("drawer-toggle");
  const backdrop = doc.getElementById("drawer-backdrop");
  assert(sidebar && toggle && backdrop, "expected #sidebar, #drawer-toggle, #drawer-backdrop");

  toggle.click();
  assert(sidebar.classList.contains("drawer-open"), "#sidebar must have class 'drawer-open' after clicking #drawer-toggle");
  assert(backdrop.hidden === false, "#drawer-backdrop must be visible when drawer is open");

  doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert(!sidebar.classList.contains("drawer-open"), "Escape must close drawer and remove .drawer-open from #sidebar");
  assert(backdrop.hidden === true, "#drawer-backdrop must be hidden when drawer closes");

  // Backdrop click also closes drawer.
  toggle.click();
  assert(sidebar.classList.contains("drawer-open"), "drawer should re-open");
  backdrop.click();
  assert(!sidebar.classList.contains("drawer-open"), "clicking #drawer-backdrop must close drawer");

  // #drawer-count reflects online peer count and clicking a peer closes the drawer.
  ctx.sendWs({ type: "presence", peers: [{ name: "bob", online: true }, { name: "alice", online: true }, { name: "carol", online: false }] });
  await flush();
  assert(doc.getElementById("drawer-count").textContent.trim() === "2", `expected #drawer-count '2', got '${doc.getElementById("drawer-count").textContent}'`);
  toggle.click();
  assert(sidebar.classList.contains("drawer-open"), "drawer should open before clicking peer");
  const alicePeer = [...doc.querySelectorAll("#peers li")].find((li) => li.querySelector(".name")?.textContent === "alice");
  assert(alicePeer, "expected alice peer item");
  alicePeer.click();
  assert(!sidebar.classList.contains("drawer-open"), "clicking a peer row must close the mobile drawer");
  assert(backdrop.hidden === true, "clicking a peer row must hide #drawer-backdrop");

  const copyBtn = doc.getElementById("copy-link-btn");
  assert(copyBtn, "expected #copy-link-btn");
  copyBtn.click();
  await flush();
  assert(copied.includes("https://msg.test/r/demo"), `expected copied URL 'https://msg.test/r/demo', got ${JSON.stringify(copied)}`);
  assert(copyBtn.classList.contains("copied"), "#copy-link-btn should get .copied class after copying");

  // Bonus Task 1 cleanup: switching language while .copied is active clears .copied and syncs text.
  doc.getElementById("lang").click();
  assert(!copyBtn.classList.contains("copied"), "#copy-link-btn .copied class should clear on language switch");
  assert(copyBtn.textContent.trim() === "Copy room link", `expected translated #copy-link-btn text 'Copy room link', got '${copyBtn.textContent}'`);
}

async function testAvatarsAndGroupingAndDmMerge() {
  const peers = [
    { name: "alice", online: true },
    { name: "bob", online: true },
    { name: "carol", online: true },
  ];
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers });
  await flush();

  const { doc } = ctx;
  const base = new Date(2026, 11, 25, 12, 0, 0).getTime();

  ctx.sendWs({ type: "message", id: 1, from: "alice", to: "all", ts: base, text: "first", kind: "text" });
  ctx.sendWs({ type: "message", id: 2, from: "alice", to: "all", ts: base + 60_000, text: "second", kind: "text" });
  ctx.sendWs({ type: "message", id: 3, from: "alice", to: "all", ts: base + 60_000 + 5 * 60_000, text: "third", kind: "text" });
  await flush();

  const byId = (id) =>
    [...doc.querySelectorAll("#log .msg")].find((el) =>
      (el.dataset.ids || "").split(",").includes(String(id)),
    );

  const m1 = byId(1);
  const m2 = byId(2);
  const m3 = byId(3);
  assert(m1 && m2 && m3, "expected messages 1, 2, 3");
  const av1 = m1.querySelector(".avatar");
  assert(av1, "first message from alice must have .avatar");
  assert(av1.tagName !== "IMG" && !av1.querySelector("img"), ".avatar must not use <img>");
  assert(doc.querySelectorAll("#log .msg img").length === 0, "text messages must not render any <img> inside #log .msg");
  assert(!m1.classList.contains("grouped"), "first message must not be .grouped");
  assert(m2.classList.contains("grouped"), "second message 60s later from same sender/target must be .grouped");
  assert(!m3.classList.contains("grouped"), "third message 5 min later must not be .grouped");

  // Avatar emojis: a ready frame whose peers carry emojis must drive both the
  // message bubble avatar and the member list.
  // 服务端分配的 emoji 头像要同时出现在消息气泡和成员列表。
  ctx.sendWs({
    type: "ready",
    maxId: 3,
    peers: [
      { name: "alice", device: "", note: "", emoji: "🐸", online: true },
      { name: "zhen", device: "", note: "", emoji: "🚀", online: true },
    ],
  });
  ctx.sendWs({ type: "message", id: 4, from: "alice", to: "all", ts: base + 7 * 60_000, text: "emoji era", kind: "text" });
  await flush();
  const m4 = byId(4);
  assert(m4, "expected message 4");
  const av4 = m4.querySelector(".avatar");
  assert(av4 && av4.textContent === "🐸", `alice avatar must show the assigned emoji, got '${av4 && av4.textContent}'`);
  assert(av4 && av4.classList.contains("avatar-emoji"), "emoji avatar must carry .avatar-emoji");
  const peerEm = doc.querySelector("#peers .peer-emoji");
  assert(peerEm && peerEm.textContent === "🐸", `member list must show the peer emoji, got '${peerEm && peerEm.textContent}'`);
  // Members without an emoji (old server / already left) fall back to initials.
  ctx.sendWs({
    type: "presence",
    peers: [
      { name: "alice", device: "", note: "", emoji: "", online: false },
      { name: "zhen", device: "", note: "", emoji: "🚀", online: true },
    ],
  });
  ctx.sendWs({ type: "message", id: 5, from: "alice", to: "all", ts: base + 8 * 60_000, text: "fallback", kind: "text" });
  await flush();
  const av5 = byId(5)?.querySelector(".avatar");
  assert(av5 && av5.textContent === "A", `no-emoji member must fall back to the initial, got '${av5 && av5.textContent}'`);
  assert(av5 && !av5.classList.contains("avatar-emoji"), "fallback avatar must not carry .avatar-emoji");

  // dmRows merge recomputation test:
  const T = base + 20 * 60_000;
  ctx.sendWs({ type: "message", id: 9, from: "alice", to: "bob", ts: T - 1000, text: "m1", kind: "text" });
  ctx.sendWs({ type: "message", id: 10, from: "alice", to: "bob", ts: T, text: "shared", kind: "text" });
  ctx.sendWs({ type: "message", id: 12, from: "alice", to: "bob", ts: T + 1000, text: "m3", kind: "text" });
  await flush();

  const m10 = byId(10);
  const m12 = byId(12);
  assert(m10 && m10.classList.contains("grouped"), "id 10 should initially be .grouped under id 9");
  assert(m12 && m12.classList.contains("grouped"), "id 12 should initially be .grouped under id 10");

  // Merging id 11 (alice -> carol, same ts & text) turns id 10 targets into bob,carol.
  ctx.sendWs({ type: "message", id: 11, from: "alice", to: "carol", ts: T, text: "shared", kind: "text" });
  await flush();

  const mergedTargets = (m10.dataset.targets || "").split(",").sort().join(",");
  assert(mergedTargets === "bob,carol", `expected merged targets 'bob,carol', got '${mergedTargets}'`);
  assert(!m10.classList.contains("grouped"), "merged node id 10 (now bob,carol) must lose .grouped");
  assert(!m12.classList.contains("grouped"), "successor node id 12 (still bob) must lose .grouped");
}

async function testDateDividersAndLoadOlderSeam() {
  const day24_2300 = new Date(2026, 11, 24, 23, 0, 0).getTime();
  const day25_0959 = new Date(2026, 11, 25, 9, 59, 0).getTime();
  const day25_1000 = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const day25_1001 = new Date(2026, 11, 25, 10, 1, 0).getTime();

  const initialHistory = [];
  for (let i = 0; i < 50; i++) {
    const id = 51 + i;
    const ts = i === 0 ? day25_1000 : i === 1 ? day25_1001 : day25_1001 + i * 10_000;
    initialHistory.push({ id, from: "alice", to: "all", ts, text: `msg ${id}`, kind: "text" });
  }
  const olderBatch = [
    { id: 49, from: "alice", to: "all", ts: day24_2300, text: "old day", kind: "text" },
    { id: 50, from: "alice", to: "all", ts: day25_0959, text: "seam prev", kind: "text" },
  ];

  let olderCalls = 0;
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    history: initialHistory,
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.includes("/history") && u.includes("before=")) {
        olderCalls += 1;
        return makeJsonResponse(200, { messages: olderBatch });
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 100, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc, win } = ctx;
  const log = doc.getElementById("log");
  log.scrollTop = 0;
  log.dispatchEvent(new win.Event("scroll"));
  await flush();

  assert(olderCalls === 1, `expected 1 loadOlder fetch, got ${olderCalls}`);
  assert(!doc.getElementById("older-loading"), "#older-loading must be removed after loadOlder finishes");

  const day25Divs = [...doc.querySelectorAll('#log-inner .divider[data-day-key="2026-12-25"]')];
  const day24Divs = [...doc.querySelectorAll('#log-inner .divider[data-day-key="2026-12-24"]')];
  assert(day25Divs.length === 1, `expected exactly 1 divider for 2026-12-25, got ${day25Divs.length}`);
  assert(day24Divs.length === 1, `expected exactly 1 divider for 2026-12-24, got ${day24Divs.length}`);

  const children = [...doc.getElementById("log-inner").children];
  const idx24 = children.indexOf(day24Divs[0]);
  const idx25 = children.indexOf(day25Divs[0]);
  assert(idx24 >= 0 && idx25 > idx24, "2026-12-24 divider must precede 2026-12-25 divider");

  const byId = (id) =>
    [...doc.querySelectorAll("#log .msg")].find((el) =>
      (el.dataset.ids || "").split(",").includes(String(id)),
    );
  const m49 = byId(49);
  const m50 = byId(50);
  const m51 = byId(51);
  assert(m49 && m50 && m51, "expected messages 49, 50, 51");
  assert(children.indexOf(m49) > idx24 && children.indexOf(m49) < idx25, "msg 49 must sit between 2026-12-24 and 2026-12-25 dividers");
  assert(children.indexOf(m50) > idx25 && children.indexOf(m50) < children.indexOf(m51), "msg 50 must sit after 2026-12-25 divider and before msg 51");
  assert(m51.classList.contains("grouped"), "original msg 51 (10:00) must become .grouped under msg 50 (09:59)");
}

async function testMarkdownEnhancementsAndRawTextCopyQuote() {
  const copied = [];
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    clipboard: {
      async writeText(text) {
        copied.push(text);
      },
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();

  const rawMd = [
    "Visit [link](https://example.com)",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "```js",
    "const x = 1;",
    "```",
  ].join("\n");

  ctx.sendWs({
    type: "message",
    id: 42,
    from: "alice",
    to: "all",
    ts: Date.now(),
    text: rawMd,
    kind: "text",
  });
  await flush();

  const { doc } = ctx;
  const msg = doc.querySelector("#log .msg");
  assert(msg, "expected rendered message");

  const link = msg.querySelector("a[href='https://example.com']");
  assert(link, "expected rendered link");
  assert(link.getAttribute("target") === "_blank", "link must have target='_blank'");
  assert(link.getAttribute("rel") === "noopener noreferrer", "link must have rel='noopener noreferrer'");

  const table = msg.querySelector("table");
  assert(table && table.parentElement.classList.contains("table-wrap"), "table must be wrapped in .table-wrap");

  const pre = msg.querySelector("pre");
  assert(pre && pre.parentElement.classList.contains("code-block"), "pre must be wrapped in .code-block");
  const codeCopy = pre.parentElement.querySelector(".code-copy");
  assert(codeCopy, ".code-block must contain .code-copy button");

  // Click code copy button -> copies code only.
  codeCopy.click();
  await flush();
  assert(copied[copied.length - 1]?.trim() === "const x = 1;", `expected code copy 'const x = 1;', got ${JSON.stringify(copied[copied.length - 1])}`);

  // Click #id button to quote.
  const idBtn = msg.querySelector(".msg-id");
  assert(idBtn, "expected clickable .msg-id button");
  idBtn.click();
  const input = doc.getElementById("input");
  assert(input.value.startsWith("> @alice (#42):"), `expected quote starting with '> @alice (#42):', got '${input.value}'`);
  assert(!input.value.includes("复制") && !input.value.includes("Copy"), `quote leaked copy button text: '${input.value}'`);

  // Also test message quote action button.
  input.value = "";
  const quoteBtn = msg.querySelector(".msg-quote");
  assert(quoteBtn, "expected .msg-quote button in .msg-actions");
  quoteBtn.click();
  assert(input.value.startsWith("> @alice (#42):"), `expected quote btn output, got '${input.value}'`);

  // Test message copy action button copies raw m.text without "复制"/"Copy".
  const copyBtn = msg.querySelector(".msg-copy");
  assert(copyBtn, "expected .msg-copy button in .msg-actions");
  copyBtn.click();
  await flush();
  const lastCopied = copied[copied.length - 1];
  assert(lastCopied === rawMd, `expected raw markdown copied, got ${JSON.stringify(lastCopied)}`);
  assert(!lastCopied.includes("复制") && !lastCopied.includes("Copy"), "copied message text must not leak copy button label");
}

async function testTextOptimisticBubbleAndRollback() {
  let rejectOrResolve;
  const deferred = new Promise((r) => { rejectOrResolve = r; });
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    peers: [{ name: "alice", online: true }],
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/send")) {
        return deferred.then((res) => makeJsonResponse(res.status, res.body));
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc } = ctx;
  const aliceChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  assert(aliceChip, "expected alice recipient chip");
  aliceChip.click();

  const input = doc.getElementById("input");
  const sendBtn = doc.getElementById("send");
  input.value = "hello world";
  sendBtn.click();

  const optimistic = doc.querySelector(".msg.own.optimistic.pending.dm");
  assert(optimistic, "expected immediate .msg.own.optimistic.pending.dm bubble for text send");
  assert(optimistic.textContent.includes("私聊"), `optimistic DM bubble must include '私聊', got '${optimistic.textContent}'`);
  assert(optimistic.textContent.includes("alice"), `optimistic DM bubble must include 'alice', got '${optimistic.textContent}'`);
  assert(optimistic.textContent.includes("hello world"), `optimistic DM bubble must include 'hello world', got '${optimistic.textContent}'`);

  // Concurrent live WS message arriving while optimistic bubble is the only node on today's date
  // must still insert today's date divider.
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  ctx.sendWs({ type: "message", id: 1, from: "alice", to: "all", ts: now.getTime(), text: "concurrent hi", kind: "text" });
  await flush();

  const todayDivs = doc.querySelectorAll(`#log-inner .divider[data-day-key="${todayKey}"]`);
  assert(todayDivs.length === 1, `expected 1 date divider for '${todayKey}' despite in-flight optimistic bubble, got ${todayDivs.length}`);

  rejectOrResolve({ status: 500, body: { error: "boom-opt" } });
  await flush();

  assert(!doc.querySelector(".msg.optimistic"), "optimistic bubble must be removed on 500 error");
  assert(input.value === "hello world", `input value must be restored to 'hello world', got '${input.value}'`);
  assert(doc.getElementById("notice-bar").hidden === false, "#notice-bar must be visible on send error");

  // Also verify removeOptimistic() recomputes grouping on the immediate following .msg.
  let resolveSecond;
  const secondDeferred = new Promise((r) => { resolveSecond = r; });
  const ctx2 = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    peers: [{ name: "alice", online: true }],
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/send")) return secondDeferred.then((res) => makeJsonResponse(res.status, res.body));
      return undefined;
    },
  });
  await flush();
  ctx2.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();
  const t0 = new Date().getTime();
  ctx2.sendWs({ type: "message", id: 10, from: "alice", to: "all", ts: t0, text: "a1", kind: "text" });
  await flush();
  const inp2 = ctx2.doc.getElementById("input");
  inp2.value = "pending dm";
  ctx2.doc.getElementById("send").click();
  // While bob's optimistic bubble sits after alice id 10, alice id 11 arrives right after it.
  ctx2.sendWs({ type: "message", id: 11, from: "alice", to: "all", ts: t0 + 1000, text: "a2", kind: "text" });
  await flush();
  const msg11 = [...ctx2.doc.querySelectorAll("#log .msg")].find((el) => (el.dataset.ids || "").split(",").includes("11"));
  assert(msg11 && !msg11.classList.contains("grouped"), "id 11 should not group while optimistic bubble sits between id 10 and id 11");
  resolveSecond({ status: 500, body: { error: "fail2" } });
  await flush();
  assert(msg11.classList.contains("grouped"), "id 11 must become .grouped after removeOptimistic() removes the intervening bubble");
}

async function testJumpBottomUnreadLogic() {
  const base = new Date(2026, 11, 25, 11, 0, 0).getTime();
  const initialHistory = [];
  for (let i = 0; i < 50; i++) {
    const id = 51 + i;
    initialHistory.push({ id, from: "alice", to: "all", ts: base + i * 1000, text: `h${id}`, kind: "text" });
  }
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    history: initialHistory,
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.includes("/history") && u.includes("before=")) {
        return makeJsonResponse(200, {
          messages: [{ id: 50, from: "alice", to: "all", ts: base - 1000, text: "older", kind: "text" }],
        });
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 100, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc, win } = ctx;
  const log = doc.getElementById("log");
  const jumpBtn = doc.getElementById("jump-bottom");
  assert(jumpBtn, "expected #jump-bottom button");

  let scrollTopVal = 0;
  let scrollToCalledWith = null;
  Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1200 });
  Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(log, "scrollTop", {
    configurable: true,
    get: () => scrollTopVal,
    set: (v) => { scrollTopVal = v; },
  });
  log.scrollTo = (opts) => {
    scrollToCalledWith = opts;
    if (opts && typeof opts.top === "number") scrollTopVal = opts.top;
  };

  // Trigger scroll at top -> loadOlder() runs; unreadBelow must remain 0.
  scrollTopVal = 0;
  log.dispatchEvent(new win.Event("scroll"));
  await flush();

  assert(jumpBtn.hidden === false, "#jump-bottom must be visible when scrolled up > 160px");
  assert(!/\d/.test(jumpBtn.textContent), `loadHistory/loadOlder must not increment unreadBelow, got '${jumpBtn.textContent}'`);

  // Push 2 live incoming messages while scrolled up.
  ctx.sendWs({ type: "message", id: 101, from: "alice", to: "all", ts: base + 60_000, text: "live 1", kind: "text" });
  await flush();
  // Verify English singular polish when switching to en with 1 unread message.
  doc.getElementById("lang").click();
  assert(jumpBtn.textContent === "↓ 1 new message", `expected EN singular '↓ 1 new message', got '${jumpBtn.textContent}'`);
  doc.getElementById("lang").click();

  ctx.sendWs({ type: "message", id: 102, from: "alice", to: "all", ts: base + 61_000, text: "live 2", kind: "text" });
  await flush();

  assert(jumpBtn.hidden === false, "#jump-bottom must stay visible with unread messages");
  assert(jumpBtn.textContent.includes("2"), `expected #jump-bottom to include '2', got '${jumpBtn.textContent}'`);
  doc.getElementById("lang").click();
  assert(jumpBtn.textContent === "↓ 2 new messages", `expected EN plural '↓ 2 new messages', got '${jumpBtn.textContent}'`);

  // Click #jump-bottom -> scrolls to bottom and hides button directly (no synthesized scroll event).
  jumpBtn.click();
  assert(jumpBtn.hidden === true, "clicking #jump-bottom must hide it immediately");
  assert(scrollTopVal === 1200 || (scrollToCalledWith && scrollToCalledWith.top === 1200), `expected scroll to bottom (1200), got top=${scrollTopVal}`);
}

async function testImeEnterDoesNotSend() {
  let sendCount = 0;
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/send")) {
        sendCount += 1;
        const body = JSON.parse(init.body || "{}");
        return makeJsonResponse(201, {
          messages: [{ id: sendCount, from: body.from, to: body.to, ts: Date.now(), text: body.text, kind: "text" }],
        });
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();

  const { doc, win } = ctx;
  const input = doc.getElementById("input");
  input.value = "你好世界";

  input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
  await flush(3);
  assert(sendCount === 0, `isComposing Enter must not send, got ${sendCount}`);

  const ev229 = new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  Object.defineProperty(ev229, "keyCode", { value: 229 });
  input.dispatchEvent(ev229);
  await flush(3);
  assert(sendCount === 0, `keyCode 229 Enter must not send, got ${sendCount}`);

  input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flush(4);
  assert(sendCount === 1, `normal Enter must send once, got ${sendCount}`);
}

async function testComposerDmModeAndEmptyClassAndAppendUpload() {
  const peers = [
    { name: "alice", online: true },
    { name: "bob", online: true },
  ];
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers });
  await flush();

  const { doc, win } = ctx;
  const composerCard = doc.querySelector(".composer-card");
  const input = doc.getElementById("input");
  const sendBtn = doc.getElementById("send");
  const imageInput = doc.getElementById("image-input");
  const previewList = doc.getElementById("image-preview-list");

  assert(composerCard, "expected .composer-card");
  assert(sendBtn.disabled === false, "#send.disabled must stay false when ready even if input is empty");
  assert(sendBtn.classList.contains("is-empty"), "#send must have .is-empty class when input and pendingImages are empty");

  input.value = "draft";
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
  assert(!sendBtn.classList.contains("is-empty"), "typing must remove .is-empty from #send");
  assert(sendBtn.disabled === false, "#send.disabled must remain false while typing");

  input.value = "";
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
  assert(sendBtn.classList.contains("is-empty"), "clearing input must restore .is-empty");

  const aliceChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  assert(aliceChip, "expected alice chip");
  aliceChip.click();
  assert(composerCard.classList.contains("dm-mode"), "selecting peer must add .dm-mode on .composer-card");
  assert(sendBtn.textContent.includes("私聊"), `expected DM #send text, got '${sendBtn.textContent}'`);
  assert(input.placeholder.includes("alice"), `expected placeholder to mention 'alice', got '${input.placeholder}'`);

  // Switch to English while in DM mode -> placeholder and button translate in place.
  doc.getElementById("lang").click();
  assert(sendBtn.textContent.includes("DM"), `expected EN DM #send text, got '${sendBtn.textContent}'`);
  assert(input.placeholder.includes("alice"), `expected EN placeholder to mention 'alice', got '${input.placeholder}'`);
  doc.getElementById("lang").click();

  const tinyPng = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const fA = new win.File([tinyPng], "a.png", { type: "image/png" });
  const fB = new win.File([tinyPng], "b.png", { type: "image/png" });
  const fC = new win.File([tinyPng], "c.png", { type: "image/png" });

  Object.defineProperty(imageInput, "files", { value: [fA], configurable: true });
  imageInput.dispatchEvent(new win.Event("change"));
  assert(previewList.querySelectorAll(".preview-item").length === 1, "first upload should add a.png");
  assert(!sendBtn.classList.contains("is-empty"), "pending image should clear .is-empty");

  Object.defineProperty(imageInput, "files", { value: [fB], configurable: true });
  imageInput.dispatchEvent(new win.Event("change"));
  assert(previewList.querySelectorAll(".preview-item").length === 2, "second upload must append b.png instead of replacing a.png");
  assert(previewList.textContent.includes("a.png") && previewList.textContent.includes("b.png"), "preview list must include both a.png and b.png");

  const dropOverlay = doc.getElementById("drop-overlay");
  assert(dropOverlay, "expected #drop-overlay element");
  const dragEnterEv = new win.Event("dragenter", { bubbles: true, cancelable: true });
  dragEnterEv.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "image/png" }], files: [fC] };
  doc.dispatchEvent(dragEnterEv);
  assert(dropOverlay.hidden === false, "dragenter with image files must show #drop-overlay");

  const dropEv = new win.Event("drop", { bubbles: true, cancelable: true });
  dropEv.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "image/png", getAsFile: () => fC }], files: [fC] };
  doc.dispatchEvent(dropEv);
  assert(dropOverlay.hidden === true, "drop must hide #drop-overlay");
  assert(previewList.querySelectorAll(".preview-item").length === 3, `drop must append c.png to make 3 items, got ${previewList.querySelectorAll(".preview-item").length}`);
  assert(previewList.textContent.includes("c.png"), "preview list must include c.png");
}

async function testMultiImageLightboxNavigation() {
  const TINY_PNG = Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226,
    33, 188, 51, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const ID_1 = "1".repeat(32);
  const ID_2 = "2".repeat(32);
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    onFetch: (u, init, { dom }) => {
      if (u.includes("/attachments/")) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "image/png"]]),
          async blob() { return new dom.window.Blob([TINY_PNG], { type: "image/png" }); },
          async arrayBuffer() { return TINY_PNG.slice().buffer; },
          async json() { return {}; },
        };
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  ctx.sendWs({
    type: "message",
    id: 7,
    from: "alice",
    to: "all",
    ts: Date.now(),
    text: "[image]",
    kind: "image",
    attachments: [
      { id: ID_1, name: "first.png", mime: "image/png", size: TINY_PNG.byteLength, width: 1, height: 1, expired: false },
      { id: ID_2, name: "second.png", mime: "image/png", size: TINY_PNG.byteLength, width: 1, height: 1, expired: false },
    ],
  });
  await flush(8);

  const { doc, win } = ctx;
  const imgs = [...doc.querySelectorAll("#log .msg img")];
  assert(imgs.length === 2, `expected 2 rendered images, got ${imgs.length}`);

  const lightbox = doc.getElementById("lightbox");
  const lightboxImg = doc.getElementById("lightbox-img");
  const counter = doc.getElementById("lightbox-counter");
  const nextBtn = doc.getElementById("lightbox-next");
  const prevBtn = doc.getElementById("lightbox-prev");
  const download = doc.getElementById("lightbox-download");

  assert(counter && nextBtn && prevBtn && download, "expected #lightbox-counter, #lightbox-prev, #lightbox-next, #lightbox-download");

  imgs[0].click();
  assert(lightbox.hidden === false, "clicking 1st image must open lightbox");
  assert(counter.hidden === false && counter.textContent.trim() === "1 / 2", `expected counter '1 / 2', got '${counter.textContent}'`);
  assert(lightboxImg.src === imgs[0].src, "lightbox must display 1st image");
  assert(download.getAttribute("href") === imgs[0].src, "download href must match 1st image");

  nextBtn.click();
  assert(counter.textContent.trim() === "2 / 2", `next button must advance counter to '2 / 2', got '${counter.textContent}'`);
  assert(lightboxImg.src === imgs[1].src, "next button must switch to 2nd image");

  doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  assert(counter.textContent.trim() === "1 / 2", `ArrowLeft must go back to '1 / 2', got '${counter.textContent}'`);
  assert(lightboxImg.src === imgs[0].src, "ArrowLeft must switch back to 1st image");

  doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  assert(counter.textContent.trim() === "2 / 2", `ArrowRight must switch to '2 / 2', got '${counter.textContent}'`);

  doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert(lightbox.hidden === true, "Escape must close lightbox");
}

async function testSetupDialogValidationTokenToggleAndCancelPreservesSession() {
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    token: "tok_active",
    history: [{ id: 1, from: "alice", to: "all", ts: Date.now(), text: "keep me", kind: "text" }],
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 1, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc, ws } = ctx;
  const setup = doc.getElementById("setup");
  const nameInput = doc.getElementById("f-name");
  const tokenInput = doc.getElementById("f-token");
  const toggleBtn = doc.getElementById("toggle-token");
  const setupError = doc.getElementById("setup-error");
  const logInner = doc.getElementById("log-inner");

  doc.getElementById("relogin").click();
  assert(setup.open === true, "clicking #relogin must open #setup");
  assert(tokenInput.type === "password", "#f-token must start as type='password'");
  assert(toggleBtn, "expected #toggle-token button");

  toggleBtn.click();
  assert(tokenInput.type === "text", "clicking #toggle-token must reveal token (type='text')");
  toggleBtn.click();
  assert(tokenInput.type === "password", "clicking #toggle-token again must mask token (type='password')");

  nameInput.value = "";
  doc.getElementById("setup-form").dispatchEvent(new ctx.win.Event("submit", { bubbles: true, cancelable: true }));
  assert(setupError.hidden === false, "submitting empty name must show #setup-error");
  assert(setup.open === true, "#setup must stay open on validation error");

  doc.getElementById("setup-cancel").click();
  assert(setup.open === false, "clicking Cancel must close #setup");
  assert(ws.readyState === 1, "cancelling #setup while logged in must NOT close active WebSocket");
  assert(logInner.textContent.includes("keep me"), "cancelling #setup while logged in must preserve #log-inner");
  assert(doc.getElementById("empty-auth").hidden === true, "#empty-auth must stay hidden when cancelling while logged in");
}

async function testIdentitySwitchResetsSessionAndGuardsStaleResponses() {
  const TINY_PNG = Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226,
    33, 188, 51, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const base = Date.now() - 100_000;
  const bobHistory = [];
  for (let i = 0; i < 50; i++) {
    if (i === 49) {
      bobHistory.push({
        id: 100,
        from: "alice",
        to: "all",
        ts: base + i * 1000,
        text: "[image]",
        kind: "image",
        attachment: { id: "a".repeat(32), name: "bob.png", mime: "image/png", size: TINY_PNG.byteLength, width: 1, height: 1, expired: false },
      });
    } else {
      bobHistory.push({ id: 51 + i, from: "alice", to: "all", ts: base + i * 1000, text: `bob-msg-${51 + i}`, kind: "text" });
    }
  }
  let resolveOldOlder;
  const oldOlderDeferred = new Promise((r) => { resolveOldOlder = r; });
  let olderRequested = false;
  let staleAttFetchesAfterSwitch = 0;
  let switched = false;
  let firstWs = null;
  let activeName = "bob";

  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    token: "tok_bob",
    history: bobHistory,
    onFetch: (u, init, { dom, makeJsonResponse }) => {
      if (u.includes("/attachments/")) {
        if (switched) staleAttFetchesAfterSwitch += 1;
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "image/png"]]),
          async blob() { return new dom.window.Blob([TINY_PNG], { type: "image/png" }); },
          async arrayBuffer() { return TINY_PNG.slice().buffer; },
          async json() { return {}; },
        };
      }
      if (u.includes("/history") && u.includes("before=")) {
        olderRequested = true;
        return oldOlderDeferred.then(() =>
          makeJsonResponse(200, {
            messages: [
              { id: 50, from: "alice", to: "all", ts: base - 1000, text: "STALE-BOB-OLDER", kind: "text" },
            ],
          }),
        );
      }
      if (u.includes("/history") && u.includes("me=carol")) {
        return makeJsonResponse(200, {
          messages: [{ id: 1, from: "alice", to: "all", ts: base + 60_000, text: "carol-fresh", kind: "text" }],
        });
      }
      if (u.endsWith("/join")) {
        const body = JSON.parse(init.body || "{}");
        activeName = body.name;
        return makeJsonResponse(200, { maxId: activeName === "carol" ? 1 : 100, instance: "inst-switch" });
      }
      return undefined;
    },
  });
  await flush(8);
  firstWs = ctx.ws;
  assert(firstWs, "expected initial WS for bob");
  ctx.sendWs({ type: "ready", maxId: 100, peers: [{ name: "alice", online: true }, { name: "bob", online: true }] });
  await flush(6);

  const { doc, win } = ctx;
  const bobImgs = doc.querySelectorAll("#log .msg img");
  assert(bobImgs.length === 1 && bobImgs[0].src.startsWith("blob:"), "bob's attachment image must load before identity switch");

  const log = doc.getElementById("log");
  log.scrollTop = 0;
  log.dispatchEvent(new win.Event("scroll"));
  await flush(3);
  assert(olderRequested, "bob's loadOlder() should be in flight before switching identity");

  // Switch identity to carol.
  switched = true;
  doc.getElementById("relogin").click();
  doc.getElementById("f-name").value = "carol";
  doc.getElementById("f-token").value = "tok_carol";
  doc.getElementById("setup-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  await flush(8);

  assert(ctx.revokedUrls.length > 0, "bob's attachment objectUrls must be revoked on identity switch");
  assert(firstWs.readyState === 3, "old bob WebSocket must be closed on identity switch");
  assert(firstWs.onopen === null && firstWs.onmessage === null && firstWs.onclose === null, "old WS handlers must be detached");
  assert(doc.getElementById("log-inner").textContent.includes("carol-fresh"), "carol's fresh history must render");
  assert(!doc.getElementById("log-inner").textContent.includes("bob-msg-"), "bob's messages must be cleared on identity switch");
  assert(staleAttFetchesAfterSwitch === 0, `no stale attachment fetches should fire after switch, got ${staleAttFetchesAfterSwitch}`);

  // Now resolve bob's stale loadOlder() promise.
  resolveOldOlder();
  await flush(6);
  assert(!doc.getElementById("log-inner").textContent.includes("STALE-BOB-OLDER"), "stale bob loadOlder response must NOT be injected into carol's log");
}

async function testReloginFailureFallbackToEmptyAuth() {
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    token: "tok_valid",
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/join") && init.headers && init.headers.Authorization === "Bearer tok_bad") {
        return makeJsonResponse(401, { error: "unauthorized" });
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();

  const { doc, win } = ctx;
  doc.getElementById("relogin").click();
  doc.getElementById("f-name").value = "bob";
  doc.getElementById("f-token").value = "tok_bad";
  doc.getElementById("setup-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  await flush(6);

  assert((win.localStorage.getItem("agmsg-cf:token:demo") || "") === "", "invalid token must be cleared from localStorage");
  const status = doc.getElementById("status");
  assert(status.classList.contains("off") && status.textContent.trim() === "未登录", `expected loggedOut status, got '${status.textContent}' (${status.className})`);
  assert(doc.getElementById("empty-auth").hidden === false, "#empty-auth must be visible after relogin failure");
  assert(doc.getElementById("input").disabled === true, "#input must be disabled after relogin failure");
  assert(doc.getElementById("send").disabled === true, "#send must be disabled after relogin failure");
  assert(doc.getElementById("image-btn").disabled === true, "#image-btn must be disabled after relogin failure");

  const setup = doc.getElementById("setup");
  const setupError = doc.getElementById("setup-error");
  const setupHint = doc.getElementById("setup-hint");
  assert(setup.open === true, "#setup must reopen on /join 401");
  assert(setupError.hidden === false && setupError.textContent.includes("token"), `expected error in #setup-error, got '${setupError.textContent}'`);
  assert(!setupHint.textContent.includes("无效") && !setupHint.textContent.includes("Invalid"), `#setup-hint must stay clean, got '${setupHint.textContent}'`);

  // Switch language inside #setup -> both #setup-error and #setup-hint re-translate without clearing inputs.
  doc.getElementById("setup-lang").click();
  assert(doc.getElementById("f-name").value === "bob", "language switch in #setup must preserve #f-name");
  assert(doc.getElementById("f-token").value === "tok_bad", "language switch in #setup must preserve #f-token");
  assert(!/[\u4e00-\u9fff]/.test(setupError.textContent), `#setup-error must translate to EN, got '${setupError.textContent}'`);
  assert(!/[\u4e00-\u9fff]/.test(setupHint.textContent), `#setup-hint must translate to EN, got '${setupHint.textContent}'`);

  // Cancel -> #empty-auth stays visible with working CTA and composer stays disabled.
  doc.getElementById("setup-cancel").click();
  assert(setup.open === false, "Cancel must close #setup");
  assert(doc.getElementById("empty-auth").hidden === false, "#empty-auth must remain visible after cancelling unauthenticated #setup");
  assert(doc.getElementById("input").disabled === true, "composer must stay disabled after cancelling unauthenticated #setup");
}

async function testCloseDialogCallsMarkClosed() {
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    history: [{ id: 1, from: "alice", to: "all", ts: Date.now(), text: "before-close", kind: "text" }],
    onFetch: (u, init, { makeJsonResponse }) => {
      if (u.endsWith("/api/rooms/demo") && init.method === "DELETE") {
        return makeJsonResponse(200, { ok: true });
      }
      return undefined;
    },
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 1, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc, win } = ctx;
  doc.getElementById("close-room").click();
  doc.getElementById("f-close-key").value = "mk_secret";
  doc.getElementById("close-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  await flush(6);

  const status = doc.getElementById("status");
  assert(status.classList.contains("closed"), "#status must have class 'closed' after room DELETE 200");
  assert(doc.getElementById("input").disabled === true, "#input must be disabled when room closed");
  assert(doc.getElementById("send").disabled === true, "#send must be disabled when room closed");
  assert(doc.getElementById("image-btn").disabled === true, "#image-btn must be disabled when room closed");
  assert(doc.getElementById("close-room").hidden === true, "#close-room must be hidden when room closed");
  assert(doc.getElementById("recipients").children.length === 0, "#recipients must be cleared when room closed");
  assert(doc.getElementById("log-inner").textContent.includes("before-close"), "existing messages must be preserved when room closed");
  assert(doc.getElementById("log-inner").textContent.includes("房间已被创建者关闭"), "closed divider must be appended inside #log-inner");

  // Trigger WS closed too -> markClosed() idempotency must prevent duplicate closed dividers.
  const closedCountBefore = [...doc.querySelectorAll('#log-inner .divider[data-i18n="closedNotice"]')].length;
  assert(closedCountBefore === 1, `expected 1 closed divider, got ${closedCountBefore}`);
  // Directly verify no second divider if server echoes closed frame while WS hasn't detached.
  assert(ctx.ws.onclose === null, "markClosed must detach ws.onclose");
}

async function testTask4ReviewFixes() {
  // 1. Failed image upload rollback re-enables per-image .preview-remove buttons.
  const TINY_PNG = Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226,
    33, 188, 51, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    onFetch: (u, init, { dom, makeJsonResponse }) => {
      if (u.endsWith("/send-image")) return makeJsonResponse(500, { error: "upload fail" });
      if (u.includes("/attachments/")) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "image/png"]]),
          async blob() { return new dom.window.Blob([TINY_PNG], { type: "image/png" }); },
          async arrayBuffer() { return TINY_PNG.slice().buffer; },
          async json() { return {}; },
        };
      }
      return undefined;
    },
  });
  ctx.win.Image = class FakeImage {
    constructor() { this.naturalWidth = 10; this.naturalHeight = 10; this.width = 10; this.height = 10; }
    set src(val) { if (val && typeof this.onload === "function") queueMicrotask(() => this.onload({})); }
  };
  if (ctx.win.HTMLCanvasElement) {
    ctx.win.HTMLCanvasElement.prototype.getContext = () => ({
      drawImage() {},
      getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
    });
    ctx.win.HTMLCanvasElement.prototype.toDataURL = (m) => (m === "image/webp" ? "data:image/webp;base64,AAAA" : "data:image/png;base64,AAAA");
    ctx.win.HTMLCanvasElement.prototype.toBlob = (cb, m) => queueMicrotask(() => cb(new ctx.win.Blob([new Uint8Array([1, 2, 3, 4])], { type: m || "image/webp" })));
  }
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();

  const { doc, win } = ctx;
  const imageInput = doc.getElementById("image-input");
  Object.defineProperty(imageInput, "files", { value: [new win.File([TINY_PNG], "fail.png", { type: "image/png" })], configurable: true });
  imageInput.dispatchEvent(new win.Event("change"));
  doc.getElementById("send").click();
  await flush(8);
  const rmBtn = doc.querySelector("#image-preview-list .preview-remove");
  assert(rmBtn, "expected restored .preview-remove button after failed upload");
  assert(rmBtn.disabled === false, ".preview-remove must be re-enabled after failed upload rollback");

  // 2. Non-image files now count as attachments: dragenter/dragover DO show
  //    #drop-overlay, and dragover/drop still call preventDefault.
  //    通用文件也属于附件：拖拽显示遮罩，dragover/drop 仍要 preventDefault。
  const dropOverlay = doc.getElementById("drop-overlay");
  const pdfDrag = new win.Event("dragenter", { bubbles: true, cancelable: true });
  pdfDrag.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "application/pdf" }], files: [] };
  doc.dispatchEvent(pdfDrag);
  assert(dropOverlay.hidden === false, "non-image file dragenter must show #drop-overlay");

  const pdfDragOver = new win.Event("dragover", { bubbles: true, cancelable: true });
  pdfDragOver.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "application/pdf" }], files: [], dropEffect: "" };
  doc.dispatchEvent(pdfDragOver);
  assert(pdfDragOver.defaultPrevented === true, "non-image file dragover must call preventDefault to prevent page navigation");
  assert(dropOverlay.hidden === false, "non-image file dragover must keep #drop-overlay visible");
  assert(pdfDragOver.dataTransfer.dropEffect === "copy", `expected dropEffect 'copy' for non-image dragover, got '${pdfDragOver.dataTransfer.dropEffect}'`);

  const pdfDrop = new win.Event("drop", { bubbles: true, cancelable: true });
  pdfDrop.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "application/pdf", getAsFile: () => new win.File([TINY_PNG], "doc.pdf", { type: "application/pdf" }) }], files: [] };
  doc.dispatchEvent(pdfDrop);
  assert(pdfDrop.defaultPrevented === true, "non-image file drop must call preventDefault to prevent page navigation");

  // 3. Clickable message <img> has tabindex="0" and Enter/Space opens lightbox.
  ctx.sendWs({
    type: "message",
    id: 21,
    from: "alice",
    to: "all",
    ts: Date.now(),
    text: "[image]",
    kind: "image",
    attachment: { id: "f".repeat(32), name: "tab.png", mime: "image/png", size: TINY_PNG.byteLength, width: 1, height: 1, expired: false },
  });
  await flush(4);
  const msgImg = doc.querySelector("#log .msg img");
  assert(msgImg && msgImg.getAttribute("tabindex") === "0", "clickable message <img> must have tabindex='0'");
  msgImg.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  assert(doc.getElementById("lightbox").hidden === false, "pressing Enter on focused message <img> must open lightbox");
  doc.getElementById("lightbox-close").click();
  assert(doc.getElementById("lightbox").hidden === true, "closing lightbox after Enter should hide it");

  // 4. WS error disables composer and repeated openSetup doesn't throw InvalidStateError.
  doc.getElementById("relogin").click();
  ctx.sendWs({ type: "error", error: "expired" });
  await flush(2);
  assert(doc.getElementById("input").disabled === true, "WS error must disable #input");
  assert(doc.getElementById("send").disabled === true, "WS error must disable #send");
  assert(doc.getElementById("image-btn").disabled === true, "WS error must disable #image-btn");
  assert(doc.getElementById("setup").open === true, "#setup should stay open cleanly after WS error");

  // Disabled composer dragover with image file still prevents navigation and keeps overlay hidden.
  const disabledDragOver = new win.Event("dragover", { bubbles: true, cancelable: true });
  disabledDragOver.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "image/png" }], files: [], dropEffect: "" };
  doc.dispatchEvent(disabledDragOver);
  assert(disabledDragOver.defaultPrevented === true, "dragover with Files while composer disabled must call preventDefault");
  assert(dropOverlay.hidden === true, "dragover while composer disabled must keep #drop-overlay hidden");
  assert(disabledDragOver.dataTransfer.dropEffect === "none", `expected dropEffect 'none' while disabled, got '${disabledDragOver.dataTransfer.dropEffect}'`);

  // 4b. !attachmentObserver fallback still loads images (via queueMicrotask after append).
  const ctxNoIO = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    hasIntersectionObserver: false,
    history: [{
      id: 1,
      from: "alice",
      to: "all",
      ts: Date.now(),
      text: "[image]",
      kind: "image",
      attachment: { id: "c".repeat(32), name: "noio.png", mime: "image/png", size: TINY_PNG.byteLength, width: 1, height: 1, expired: false },
    }],
    onFetch: (u, init, { dom }) => {
      if (u.includes("/attachments/")) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "image/png"]]),
          async blob() { return new dom.window.Blob([TINY_PNG], { type: "image/png" }); },
          async arrayBuffer() { return TINY_PNG.slice().buffer; },
          async json() { return {}; },
        };
      }
      return undefined;
    },
  });
  await flush(8);
  const noIoImg = ctxNoIO.doc.querySelector("#log .msg img");
  assert(noIoImg && noIoImg.src.startsWith("blob:"), "!attachmentObserver fallback must still fetch and load images");

  // 5. markClosed clears dm-mode and cancelling #setup on a closed room hides #empty-auth.
  const ctx2 = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers: [{ name: "alice", online: true }] });
  await flush();
  ctx2.sendWs({ type: "ready", maxId: 0, peers: [{ name: "alice", online: true }] });
  await flush();
  const aliceChip = [...ctx2.doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  aliceChip.click();
  assert(ctx2.doc.querySelector(".composer-card").classList.contains("dm-mode"), "dm-mode should be active before close");
  ctx2.sendWs({ type: "closed" });
  await flush();
  assert(!ctx2.doc.querySelector(".composer-card").classList.contains("dm-mode"), "markClosed must clear .dm-mode on .composer-card");
  ctx2.doc.getElementById("relogin").click();
  ctx2.doc.getElementById("setup-cancel").click();
  assert(ctx2.doc.getElementById("empty-auth").hidden === true, "cancelling #setup on a closed room must not show #empty-auth");
}

async function testClosedRoomInteractionsRemainLocked() {
  const peers = [
    { name: "bob", online: true },
    { name: "alice", online: true },
  ];
  const ctx = createAppDom({
    url: "https://msg.test/r/demo",
    lang: "zh",
    name: "bob",
    peers,
    history: [{ id: 1, from: "alice", to: "all", ts: Date.now(), text: "before close", kind: "text" }],
  });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 1, peers });
  await flush();

  const { doc } = ctx;
  const aliceChip = [...doc.querySelectorAll("#recipients .chip")].find((el) => el.textContent.trim() === "alice");
  assert(aliceChip, "expected alice chip");
  aliceChip.click();
  assert(doc.querySelector(".composer-card").classList.contains("dm-mode"), "dm-mode should be active before close");
  assert(doc.querySelector('#peers .peer-dm[data-peer="alice"]').classList.contains("on"), "peer-dm should be .on before close");

  ctx.sendWs({ type: "closed" });
  await flush();

  const input = doc.getElementById("input");
  input.value = "";
  const checkLocked = (step) => {
    assert(doc.getElementById("recipients").children.length === 0, `${step}: #recipients must stay empty`);
    assert(!doc.querySelector(".composer-card").classList.contains("dm-mode"), `${step}: .dm-mode must stay off`);
    assert(!doc.querySelector("#peers .peer-dm.on"), `${step}: no .peer-dm.on allowed`);
    assert(input.value === "", `${step}: #input.value must remain unchanged, got '${input.value}'`);
  };

  checkLocked("after markClosed");

  doc.getElementById("lang").click();
  checkLocked("after language switch");

  const dmBtn = doc.querySelector('#peers .peer-dm[data-peer="alice"]');
  assert(dmBtn, "expected alice .peer-dm button");
  assert(dmBtn.getAttribute("aria-pressed") === "false", "closed room .peer-dm must have aria-pressed='false'");
  dmBtn.click();
  checkLocked("after clicking .peer-dm");

  const aliceRow = [...doc.querySelectorAll("#peers li")].find((li) => li.querySelector(".name")?.textContent === "alice");
  assert(aliceRow, "expected alice peer row");
  aliceRow.click();
  checkLocked("after clicking peer row");

  const idBtn = doc.querySelector("#log .msg-id");
  assert(idBtn, "expected .msg-id button");
  idBtn.click();
  checkLocked("after clicking .msg-id");

  const quoteBtn = doc.querySelector("#log .msg-quote");
  assert(quoteBtn, "expected .msg-quote button");
  quoteBtn.click();
  checkLocked("after clicking .msg-quote");
}

async function testDragOverWithoutDragEnterHidesOnDragLeave() {
  const ctx = createAppDom({ url: "https://msg.test/r/demo", lang: "zh", name: "bob", peers: [] });
  await flush();
  ctx.sendWs({ type: "ready", maxId: 0, peers: [] });
  await flush();

  const { doc, win } = ctx;
  const dropOverlay = doc.getElementById("drop-overlay");
  assert(dropOverlay.hidden === true, "#drop-overlay should start hidden");

  const dragOverEv = new win.Event("dragover", { bubbles: true, cancelable: true });
  dragOverEv.dataTransfer = { types: ["Files"], items: [{ kind: "file", type: "image/png" }], files: [], dropEffect: "" };
  doc.dispatchEvent(dragOverEv);
  assert(dropOverlay.hidden === false, "dragover with image files must reveal #drop-overlay");

  doc.dispatchEvent(new win.Event("dragleave", { bubbles: true }));
  assert(dropOverlay.hidden === true, "dragleave after dragover-only reveal must hide #drop-overlay");
}

await testRootLandingPage();
await testInPlaceLangSwitchPreservesDraft();
await testStatusAndTruncatedNoticeDecoupled();
await testOverflowMenuAndCloseRoomPlacement();
await testEnglishModeZeroChineseLeaks();
await testDeadCodeRemoved();
await testPeerDmButtonSyncsWithRecipientsChips();
await testMenuCloseSeparatorMatchesCloseRoom();
await testAuthErrorNoticeClearedOnRelogin();
await testOptimisticImageMetaPreservedOnLangSwitch();
await testRoomOwnerInRoomInfoNotPeers();
await testPeersSortingAndTwoLineLayout();
await testPeerRowMentionAndDmToggleSync();
await testMobileDrawerAndCopyLink();
await testAvatarsAndGroupingAndDmMerge();
await testDateDividersAndLoadOlderSeam();
await testMarkdownEnhancementsAndRawTextCopyQuote();
await testTextOptimisticBubbleAndRollback();
await testJumpBottomUnreadLogic();
await testImeEnterDoesNotSend();
await testComposerDmModeAndEmptyClassAndAppendUpload();
await testMultiImageLightboxNavigation();
await testSetupDialogValidationTokenToggleAndCancelPreservesSession();
await testIdentitySwitchResetsSessionAndGuardsStaleResponses();
await testReloginFailureFallbackToEmptyAuth();
await testCloseDialogCallsMarkClosed();
await testTask4ReviewFixes();
await testClosedRoomInteractionsRemainLocked();
await testDragOverWithoutDragEnterHidesOnDragLeave();

console.log("WEB UI OK");
