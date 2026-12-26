// Exercises Web UI image message rendering, lazy auth fetch, 410 expiry, and HTML markers in jsdom.
// 在 jsdom 中测试网页端图片消息渲染、鉴权懒加载、410 过期占位及页面结构标记。
// Usage / 用法: node tests/web-images.test.mjs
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
    process.exit(1);
  }
}

// Required HTML/JS markers from spec & brief.
// 文件上传放开后 accept 不再限定 image/*，新增 send-file 标记。
for (const marker of ['id="image-input"', "multiple", "send-image", "send-file", "X-Agmsg-Meta"]) {
  assert(rawHtml.includes(marker), `web/index.html missing required marker: ${marker}`);
}
assert(
  /lightbox/i.test(rawHtml) && /addEventListener\(["']click["']/.test(rawHtml),
  "web/index.html missing lightbox/click handler markers",
);

// 1x1 transparent PNG bytes.
const TINY_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
  0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226,
  33, 188, 51, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

const ID_A = "a".repeat(32);
const ID_B = "b".repeat(32);
const ID_C = "c".repeat(32);
const ID_D = "d".repeat(32);
const TOKEN = "tok_demo_secret";
const SHARED_TS = 1700000000000;

const attachmentFetches = [];
const sendImageCalls = [];
const batchCalls = [];
const getImageDataSizes = [];
const revokedUrls = [];
let nextSendImageDeferred = null;
let wsInstance = null;
let blobCounter = 0;

function decodeBase64UrlJson(b64u) {
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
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

function makeBinaryResponse(status, bytes, mime = "image/png") {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([["content-type", mime]]),
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
    async blob() {
      return new dom.window.Blob([bytes], { type: mime });
    },
    async json() {
      return {};
    },
  };
}

const dom = new JSDOM(pageHtml, {
  url: "https://msg.test/r/demo",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  beforeParse(window) {
    window.localStorage.setItem("agmsg-cf:token:demo", TOKEN);
    window.localStorage.setItem("agmsg-cf:name:demo", "bob");
    window.localStorage.setItem("agmsg-cf:lang", "zh");

    if (window.HTMLDialogElement && !window.HTMLDialogElement.prototype.showModal) {
      window.HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
      };
      window.HTMLDialogElement.prototype.close = function () {
        this.open = false;
      };
    }

    window.WebSocket = class FakeWebSocket {
      constructor(url) {
        this.url = url;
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

    window.URL.createObjectURL = () => {
      blobCounter += 1;
      return `blob:https://msg.test/${blobCounter}`;
    };
    window.URL.revokeObjectURL = (url) => {
      revokedUrls.push(url);
    };

    window.Image = class FakeImage {
      constructor() {
        this.naturalWidth = 800;
        this.naturalHeight = 600;
        this.width = 800;
        this.height = 600;
        this._src = "";
      }
      set src(val) {
        this._src = val;
        if (val && typeof this.onload === "function") {
          queueMicrotask(() => {
            if (this.onload) this.onload({});
          });
        }
      }
      get src() {
        return this._src;
      }
    };

    if (window.HTMLCanvasElement) {
      window.HTMLCanvasElement.prototype.getContext = function () {
        const canvas = this;
        return {
          drawImage() {},
          getImageData(x, y, w, h) {
            getImageDataSizes.push({ w, h, canvasW: canvas.width, canvasH: canvas.height });
            return { data: new Uint8ClampedArray(w * h * 4).fill(255) };
          },
        };
      };
      window.HTMLCanvasElement.prototype.toDataURL = function (mime) {
        return mime === "image/webp" ? "data:image/webp;base64,AAAA" : "data:image/png;base64,AAAA";
      };
      window.HTMLCanvasElement.prototype.toBlob = function (cb, mime) {
        queueMicrotask(() => {
          cb(new window.Blob([new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])], { type: mime || "image/webp" }));
        });
      };
    }

    window.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/send-images")) {
        const headers = init.headers || {};
        const getH = (k) =>
          typeof headers.get === "function"
            ? headers.get(k) || headers.get(k.toLowerCase())
            : headers[k] || headers[k.toLowerCase()];
        batchCalls.push({
          url: u,
          method: init.method,
          auth: getH("Authorization"),
          contentType: getH("Content-Type"),
          body: JSON.parse(init.body || "{}"),
        });
        return makeJsonResponse(201, { messages: [] });
      }
      if (u.endsWith("/send-image")) {
        const headers = init.headers || {};
        const getH = (k) =>
          typeof headers.get === "function"
            ? headers.get(k) || headers.get(k.toLowerCase())
            : headers[k] || headers[k.toLowerCase()];
        sendImageCalls.push({
          url: u,
          method: init.method,
          auth: getH("Authorization"),
          contentType: getH("Content-Type"),
          metaRaw: getH("X-Agmsg-Meta"),
          meta: decodeBase64UrlJson(getH("X-Agmsg-Meta")),
          body: init.body,
        });
        if (nextSendImageDeferred) {
          const p = nextSendImageDeferred.promise;
          nextSendImageDeferred = null;
          return p;
        }
        return makeJsonResponse(201, { messages: [] });
      }
      if (u.endsWith("/join")) {
        return makeJsonResponse(200, { maxId: 3, instance: "inst-1" });
      }
      if (u.endsWith("/peers")) {
        return makeJsonResponse(200, { owner: null, peers: [] });
      }
      if (u.includes("/history")) {
        return makeJsonResponse(200, {
          messages: [
            {
              id: 1,
              from: "alice",
              to: "bob",
              ts: SHARED_TS,
              text: "[image]",
              kind: "image",
              attachment: {
                id: ID_A,
                name: "a.png",
                mime: "image/png",
                size: TINY_PNG.byteLength,
                width: 1,
                height: 1,
                expired: false,
              },
            },
            {
              id: 2,
              from: "alice",
              to: "bob",
              ts: SHARED_TS,
              text: "[image]",
              kind: "image",
              attachment: {
                id: ID_B,
                name: "b.png",
                mime: "image/png",
                size: TINY_PNG.byteLength,
                width: 1,
                height: 1,
                expired: false,
              },
            },
            {
              id: 3,
              from: "alice",
              to: "bob",
              ts: SHARED_TS,
              text: "[image]",
              kind: "image",
              attachment: {
                id: ID_C,
                name: "c.png",
                mime: "image/png",
                size: TINY_PNG.byteLength,
                width: 1,
                height: 1,
                expired: true,
              },
            },
          ],
        });
      }
      const attMatch = u.match(/\/api\/rooms\/demo\/attachments\/([0-9a-f]{32})$/);
      if (attMatch) {
        const id = attMatch[1];
        const headers = init.headers || {};
        const auth =
          typeof headers.get === "function"
            ? headers.get("Authorization") || headers.get("authorization")
            : headers.Authorization || headers.authorization;
        attachmentFetches.push({ id, url: u, auth });
        if (id === ID_A || id === ID_B) {
          return makeBinaryResponse(200, TINY_PNG, "image/png");
        }
        if (id === ID_D) {
          return makeJsonResponse(410, { error: "attachment expired" });
        }
        return makeJsonResponse(404, { error: "attachment not found" });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
  },
});

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

await flush();

const doc = dom.window.document;
const msgs = [...doc.querySelectorAll("#log .msg")];
assert(msgs.length === 3, `expected 3 .msg nodes, got ${msgs.length}`);

const imgs = [...doc.querySelectorAll("#log .msg img")];
assert(imgs.length === 2, `expected 2 <img> elements, got ${imgs.length}`);
for (const img of imgs) {
  assert(img.src.startsWith("blob:"), `expected blob: img src, got ${img.src}`);
}

assert(
  msgs[2].textContent.includes("[图片已过期]"),
  `expected expired node to include [图片已过期], got: ${msgs[2].textContent}`,
);

assert(attachmentFetches.length === 2, `expected 2 attachment fetches, got ${attachmentFetches.length}`);
for (const call of attachmentFetches) {
  assert(call.auth === `Bearer ${TOKEN}`, `expected Bearer token header, got: ${call.auth}`);
  assert(!call.url.includes(TOKEN), `token must not appear in attachment URL: ${call.url}`);
}

// Push a live WS image message whose attachment fetch returns 410.
assert(wsInstance && typeof wsInstance.onmessage === "function", "WebSocket instance/onmessage missing");
wsInstance.onmessage({
  data: JSON.stringify({
    type: "message",
    id: 4,
    from: "alice",
    to: "bob",
    ts: SHARED_TS + 1,
    text: "[image]",
    kind: "image",
    attachment: {
      id: ID_D,
      name: "d.png",
      mime: "image/png",
      size: 10,
      width: 1,
      height: 1,
      expired: false,
    },
  }),
});

await flush();

const msgsAfter = [...doc.querySelectorAll("#log .msg")];
assert(msgsAfter.length === 4, `expected 4 .msg nodes after WS push, got ${msgsAfter.length}`);
const fourth = msgsAfter[3];
assert(
  fourth.textContent.includes("[图片已过期]"),
  `expected 410 WS image to show [图片已过期], got: ${fourth.textContent}`,
);
assert(
  fourth.querySelectorAll("img").length === 0,
  "expected 410 WS image placeholder to replace <img>",
);

// Verify captionless images omit .text while captioned images render sanitized markdown.
assert(msgsAfter[0].querySelector(".text") === null, "captionless [image] should not render .text");
wsInstance.onmessage({
  data: JSON.stringify({
    type: "message",
    id: 5,
    from: "alice",
    to: "bob",
    ts: SHARED_TS + 2,
    text: "**中文说明** <script>alert(1)</script>",
    kind: "image",
    attachment: {
      id: ID_A,
      name: "cap.png",
      mime: "image/png",
      size: TINY_PNG.byteLength,
      width: 1,
      height: 1,
      expired: false,
    },
  }),
});
await flush();
const fifth = doc.querySelectorAll("#log .msg")[4];
assert(fifth && fifth.querySelector(".text strong")?.textContent === "中文说明", "caption markdown not rendered");
assert(!fifth.innerHTML.includes("<script"), "caption XSS script must be stripped");

// Verify #image-btn disabled before ready, enabled on ready, disabled on close, and lightbox opens/closes.
const imageBtn = doc.getElementById("image-btn");
assert(imageBtn.disabled === true, "#image-btn must be disabled before ready");
wsInstance.onmessage({
  data: JSON.stringify({ type: "ready", maxId: 5, peers: [] }),
});
assert(imageBtn.disabled === false, "#image-btn must be enabled after ready");

const lightbox = doc.getElementById("lightbox");
const lightboxImg = doc.getElementById("lightbox-img");
assert(lightbox.hidden === true, "lightbox should start hidden");
imgs[0].click();
assert(lightbox.hidden === false && lightboxImg.src === imgs[0].src, "clicking image should open lightbox");
doc.getElementById("lightbox-close").click();
assert(lightbox.hidden === true, "clicking lightbox close should hide lightbox");

// Verify img.onerror replaces image with failure placeholder and revokes its blob URL.
const failedUrl = imgs[1].src;
const failedFigure = imgs[1].closest("figure");
imgs[1].onerror();
assert(
  failedFigure.textContent.includes("[图片加载失败]") && !failedFigure.querySelector("img"),
  "img.onerror must replace image with [图片加载失败]",
);
assert(revokedUrls.includes(failedUrl), "img.onerror must revoke blob URL");

// Verify upload path: empty caption send, in-flight disabled state, meta header, and success reset.
const imageInput = doc.getElementById("image-input");
const imagePreview = doc.getElementById("image-preview");
const imageRemove = doc.getElementById("image-remove");
const inputEl = doc.getElementById("input");
const sendBtn = doc.getElementById("send");

const fakeFile1 = new dom.window.File([TINY_PNG], "测试图.png", { type: "image/png" });
Object.defineProperty(imageInput, "files", { value: [fakeFile1], configurable: true });
imageInput.dispatchEvent(new dom.window.Event("change"));
assert(imagePreview.hidden === false, "selecting image should show #image-preview");

let resolveUpload1;
nextSendImageDeferred = { promise: new Promise((r) => { resolveUpload1 = r; }) };
inputEl.value = "";
sendBtn.click();

// Wait for async prepareImage to finish and enter fetch, while fetch stays pending.
await flush(3);
assert(sendImageCalls.length === 1, `expected 1 send-image call, got ${sendImageCalls.length}`);
assert(sendBtn.disabled === true, "#send must be disabled while upload is in flight");
assert(imageBtn.disabled === true, "#image-btn must be disabled while upload is in flight");
assert(imageRemove.disabled === true, "#image-remove must be disabled while upload is in flight");

const call1 = sendImageCalls[0];
assert(call1.url === "/api/rooms/demo/send-image", `unexpected send-image url: ${call1.url}`);
assert(call1.auth === `Bearer ${TOKEN}`, `unexpected Authorization header: ${call1.auth}`);
assert(call1.contentType === "application/octet-stream", `unexpected Content-Type: ${call1.contentType}`);
assert(
  call1.meta.from === "bob" &&
    call1.meta.to === "all" &&
    call1.meta.name === "测试图.png" &&
    call1.meta.width === 800 &&
    call1.meta.height === 600 &&
    call1.meta.caption === "",
  `unexpected decoded X-Agmsg-Meta: ${JSON.stringify(call1.meta)}`,
);
assert(call1.body && call1.body.size === 8, "send-image body must be raw binary blob");

for (const probe of getImageDataSizes) {
  assert(probe.w <= 64 && probe.h <= 64, `alpha probe canvas too large: ${probe.w}x${probe.h}`);
}

resolveUpload1(
  makeJsonResponse(201, {
    messages: [
      {
        id: 6,
        from: "bob",
        to: "all",
        ts: SHARED_TS + 3,
        text: "[image]",
        kind: "image",
        attachment: {
          id: "e".repeat(32),
          name: "测试图.png",
          mime: "image/webp",
          size: 8,
          width: 800,
          height: 600,
          expired: false,
        },
      },
    ],
  }),
);
await flush();

assert(sendBtn.disabled === false, "#send must be re-enabled after upload");
assert(imageBtn.disabled === false, "#image-btn must be re-enabled after upload");
assert(imageRemove.disabled === false, "#image-remove must be re-enabled after upload");
assert(imagePreview.hidden === true, "#image-preview must be cleared on upload success");

// Verify CJK caption + error restores caption and preserves preview.
const fakeFile2 = new dom.window.File([TINY_PNG], "retry.png", { type: "image/png" });
Object.defineProperty(imageInput, "files", { value: [fakeFile2], configurable: true });
imageInput.dispatchEvent(new dom.window.Event("change"));
inputEl.value = "你好世界 🖼️";
let resolveUpload2;
nextSendImageDeferred = { promise: new Promise((r) => { resolveUpload2 = r; }) };
sendBtn.click();
await flush(3);

assert(sendImageCalls.length === 2, "expected 2nd send-image call");
assert(sendImageCalls[1].meta.caption === "你好世界 🖼️", "CJK caption mismatch in X-Agmsg-Meta");
resolveUpload2(makeJsonResponse(500, { error: "server error" }));
await flush();

assert(inputEl.value === "你好世界 🖼️", "caption must be restored on send-image error");
assert(imagePreview.hidden === false, "preview must stay visible on send-image error");
assert(sendBtn.disabled === false && imageBtn.disabled === false && imageRemove.disabled === false, "buttons must re-enable after error");

// Ctrl+V paste accumulates multiple images, and each preview tile can be removed separately.
imageRemove.click();
const pasted1 = new dom.window.File([TINY_PNG], "pasted1.png", { type: "image/png" });
const pasted2 = new dom.window.File([TINY_PNG], "pasted2.png", { type: "image/png" });
const pasteEv = new dom.window.Event("paste", { bubbles: true, cancelable: true });
pasteEv.clipboardData = {
  items: [
    { kind: "file", type: "image/png", getAsFile: () => pasted1 },
    { kind: "file", type: "image/png", getAsFile: () => pasted2 },
  ],
};
doc.dispatchEvent(pasteEv);
assert(pasteEv.defaultPrevented, "image paste should preventDefault");
assert(imagePreview.hidden === false && imagePreview.querySelectorAll(".preview-item").length === 2, "paste should preview both images");
imagePreview.querySelector(".preview-item .preview-remove").click();
assert(imagePreview.querySelectorAll(".preview-item").length === 1 && imagePreview.textContent.includes("pasted2.png"), "per-image remove should delete only that image");
imageRemove.click();

// Multi-image: two selected files form one message; caption applies to the whole message.
imageRemove.click();
assert(imagePreview.hidden === true, "removing preview should clear selection");
const multi1 = new dom.window.File([TINY_PNG], "one.png", { type: "image/png" });
const multi2 = new dom.window.File([TINY_PNG], "two.png", { type: "image/png" });
Object.defineProperty(imageInput, "files", { value: [multi1, multi2], configurable: true });
imageInput.dispatchEvent(new dom.window.Event("change"));
assert(imagePreview.hidden === false && imagePreview.querySelectorAll(".preview-item").length === 2 && imagePreview.textContent.includes("one.png") && imagePreview.textContent.includes("two.png"), "multi selection should preview every chosen image");
inputEl.value = "两张图";
sendBtn.click();
assert(imagePreview.hidden === true, "preview must hide immediately after clicking send");
const optimistic = doc.querySelector(".msg.optimistic");
assert(optimistic && optimistic.querySelectorAll("img").length === 2, "optimistic multi-image bubble must appear immediately");
assert(optimistic.textContent.includes("两张图"), "optimistic bubble should include caption");
await flush(5);
assert(batchCalls.length === 1, `expected one /send-images call, got ${batchCalls.length}`);
assert(batchCalls[0].url === "/api/rooms/demo/send-images" && batchCalls[0].auth === `Bearer ${TOKEN}` && batchCalls[0].contentType === "application/json", "batch request headers/url wrong");
assert(batchCalls[0].body.images.length === 2 && batchCalls[0].body.images[0].name === "one.png" && batchCalls[0].body.images[1].name === "two.png", "batch payload images wrong");
assert(batchCalls[0].body.text === "两张图", "batch caption should be on the single message");
assert(doc.querySelector(".msg.optimistic") === null, "optimistic bubble should be replaced after success");
assert(imagePreview.hidden === true, "multi upload should keep preview hidden after success");

wsInstance.onclose();
assert(imageBtn.disabled === true, "#image-btn must be disabled on ws.onclose");

console.log("WEB IMAGES OK");
