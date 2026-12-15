// Renders the vendored marked + DOMPurify bundle inside jsdom and checks output.
// 在 jsdom 里跑打包好的 marked + DOMPurify，检查渲染结果。
// Usage / 用法: node tests/markdown.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { runScripts: "outside-only" });
dom.window.eval(readFileSync(join(root, "web/vendor/markdown.min.js.txt"), "utf8"));

const { marked, DOMPurify } = dom.window;
if (!marked || !DOMPurify) {
  console.error("FAIL: vendor bundle did not expose marked/DOMPurify");
  process.exit(1);
}

const render = (src) => DOMPurify.sanitize(marked.parse(src, { gfm: true, breaks: true }));

const cases = [
  ["<img src=x onerror=alert(1)>", (out) => out.includes("<img") && !out.includes("onerror")],
  ["<script>alert(1)</script>", (out) => !out.includes("<script")],
  ["[bad](javascript:alert(1))", (out) => !out.includes("javascript:")],
  ["[ok](https://example.com)", (out) => out.includes('href="https://example.com"')],
  ["| a | b |\n|---|---|\n| 1 | 2 |", (out) => out.includes("<table") && out.includes("<td>1</td>")],
  ["- [x] done\n- [ ] todo", (out) => out.includes("checkbox")],
  ["~~gone~~", (out) => out.includes("<s>gone</s>") || out.includes("<del>gone</del>")],
  ["**bold** and *em*", (out) => out.includes("<strong>bold</strong>") && out.includes("<em>em</em>")],
  ["`code`", (out) => out.includes("<code>code</code>")],
  ["```js\n1 < 2 && 3\n```", (out) => out.includes("<pre>") && out.includes("1 &lt; 2 &amp;&amp; 3")],
  ["# Title\n> quote", (out) => out.includes("<h1>Title</h1>") && out.includes("<blockquote>")],
];

let failed = 0;
for (const [src, check] of cases) {
  const out = render(src);
  if (!check(out)) {
    console.error(`FAIL: ${JSON.stringify(src)} -> ${out}`);
    failed += 1;
  }
}
if (failed) process.exit(1);
console.log("MARKDOWN OK");