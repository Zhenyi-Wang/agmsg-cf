// Extracts the Markdown renderer from web/index.html and checks escaping + output.
// Usage: node tests/markdown.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "web/index.html"), "utf8");
const start = html.indexOf("const escapeHtml");
const endMarker = 'return out.join("");\n  }';
const end = html.indexOf(endMarker) + endMarker.length;
if (start < 0 || end < endMarker.length) {
  console.error("FAIL: markdown renderer not found in web/index.html");
  process.exit(1);
}

const factory = new Function(`${html.slice(start, end)}; return { renderMarkdown };`);
const { renderMarkdown } = factory();

const cases = [
  ["<img src=x onerror=alert(1)>", (out) => out.includes("&lt;img") && !out.includes("<img")],
  ["**bold** and *em*", (out) => out.includes("<strong>bold</strong>") && out.includes("<em>em</em>")],
  ["- one\n- two", (out) => out.includes("<ul><li>one</li><li>two</li></ul>")],
  ["```js\n1 < 2 && 3\n```", (out) => out.includes("1 &lt; 2 &amp;&amp; 3") && out.includes("<pre><code>")],
  ["[ok](https://example.com)", (out) => out.includes('href="https://example.com"')],
  ["[bad](javascript:alert(1))", (out) => !out.includes("<a ")],
  ["# Title\n> quote", (out) => out.includes("<h1>Title</h1>") && out.includes("<blockquote>quote</blockquote>")],
];

let failed = 0;
for (const [src, check] of cases) {
  const out = renderMarkdown(src);
  if (!check(out)) {
    console.error(`FAIL: ${JSON.stringify(src)} -> ${out}`);
    failed += 1;
  }
}
if (failed) process.exit(1);
console.log("MARKDOWN OK");