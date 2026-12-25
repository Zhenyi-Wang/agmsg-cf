# agmsg-cf Web UI Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development to implement this plan task-by-task (in going-out mode: **NO git commits inside tasks**, use uncommitted review packages and `.superpowers/sdd/` ledger). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign `web/index.html` into a polished modern-IM single-file chat page (Approach 1) that fixes room-owner placement/styling, redesigns the member sidebar into a zero-indent two-line layout with mobile drawer, fixes all discovered frontend bugs, and adds high-value multi-AI collaboration ergonomics without touching the backend.

**Architecture:** All HTML, CSS, and vanilla JS remain self-contained inside `web/index.html` (with `<!--VENDOR-->` injecting bundled `marked` + `DOMPurify` via `src/index.ts`). State is cleanly partitioned into i18n/landing (initialized before room routing), session lifecycle (`sessionSeq` + `resetRoomSession()`), room metadata + sorted 2-line peers + mobile drawer, centered bubble stream (`#log-inner` + grouping/date-divider/markdown DOM post-processing/optimistic rendering), and unified bottom composer card + multi-image lightbox. Frontend behavior is verified in jsdom by existing `tests/web-images.test.mjs`, `tests/markdown.test.mjs`, `tests/smoke.sh`, and a new dedicated `tests/web-ui.test.mjs`.

**Tech Stack:** Single-file HTML5 / CSS3 (`100dvh`, CSS custom properties, `prefers-color-scheme`) / Vanilla ES2022 JS, vendored `marked` + `DOMPurify`, Node.js + `jsdom` tests, `vitest` / `tsc` / `smoke.sh`.

**Spec:** `docs/superpowers/specs/2026-12-25-web-ui-redesign-design.md`

## Global Constraints

- Single-file delivery: keep all markup, styles, and scripts inside `web/index.html` with `<!--VENDOR-->` placeholder intact; zero backend changes in `src/`; zero build step or external CDN assets.
- Mandatory raw HTML markers (asserted by `tests/web-images.test.mjs` and `tests/smoke.sh`): `agmsg-cf`, `renderMarkdown`, `id="image-input"`, `accept="image/*"`, `multiple`, `send-image`, `X-Agmsg-Meta`, `lightbox` + `addEventListener("click", ...)`.
- Mandatory DOM IDs/classes/behaviors (asserted by `tests/web-images.test.mjs`):
  - `#log`, `.msg`, `.msg.own`, `.msg.dm`, `.msg.optimistic`, `figure.msg-image`, captionless image messages (`!m.text || m.text === "[image]"`) omit `.text`, captioned images render sanitized Markdown in `.text`.
  - `#image-btn`, `#image-input`, `#image-preview`, `#image-preview-list`, `.preview-item`, `.preview-remove`, `#image-remove`, `#input`, `#send`, `#lightbox`, `#lightbox-img`, `#lightbox-close`.
  - `#send.disabled` and `#image-btn.disabled` MUST be `false` when WS is `ready`, not `sending`, and not `roomClosed` — even when `#input.value` is empty (use CSS class `.is-empty` for visual muting, never `disabled = true`).
  - `#image-remove` MUST stay in DOM, be disabled during `sending`, re-enabled afterwards, and clear all pending images on click.
  - `img.onerror` MUST revoke its blob URL and replace the image inside its `<figure>` with `[图片加载失败]` / `[image failed to load]`.
  - Avatars and icons inside `.msg` MUST NOT use `<img>` (use text `<span>` or inline `<svg>`) so `#log .msg img` counts only actual attachment images.
- Security: `renderMarkdown(src)` MUST sanitize via `DOMPurify.sanitize(marked.parse(src, { gfm: true, breaks: true }))`; post-processing (`target="_blank" rel="noopener noreferrer"`, table wrapper, code-block copy button) runs only on the sanitized DOM.
- Room owner (`roomOwner`) MUST NEVER be rendered inside `<ul id="peers">`; it belongs strictly in `#room-info`.
- No dead code left behind: remove `.msg.direct`, `optimisticSeq`, `setFigurePlaceholder`; zero hardcoded Chinese/English UI leaks.
- Version contract: bump only `package.json` (`0.2.39` -> `0.2.40`), NEVER modify `skill/VERSION.txt`.
- Process constraint: NO `git commit` inside any task (all changes stay uncommitted until post-Code-Review finalization).

## Review Focus

1. **Stale async responses after identity switch**: an in-flight `enter()`, `loadHistory()`, `loadOlder()`, or `fetchAttachmentImage()` from a prior session resolving after `resetRoomSession()` must be discarded via `sessionSeq` without polluting the new session's DOM or state -> pinned in Task 4 (`tests/web-ui.test.mjs`).
2. **IME composition Enter**: pressing `Enter` while `ev.isComposing === true` or `ev.keyCode === 229` must never invoke `sendMessage()` -> pinned in Task 4 (`tests/web-ui.test.mjs`).
3. **Code-block copy button leakage into message copy/quote**: copying or quoting a message that contains fenced code blocks (which have injected Copy buttons inside `.code-block`) must read `el.dataset.rawText` (raw `m.text`), never `.text.textContent` -> pinned in Task 3 (`tests/web-ui.test.mjs`).
4. **`loadOlder()` seam & `dmRows` merge consistency**: prepending older messages across a calendar-day boundary must deduplicate identical adjacent date dividers and recompute `.grouped` at the seam; merging multi-recipient DM rows via `dmRows` must recompute `.grouped` on the merged node and its immediate successor -> pinned in Task 3 (`tests/web-ui.test.mjs`).
5. **Existing test suite compatibility under full UI overhaul**: `tests/web-images.test.mjs`, `tests/markdown.test.mjs`, and `tests/smoke.sh` (`agmsg-cf` + `renderMarkdown`) must pass unmodified at the end of every task -> pinned across Tasks 1–5 verification steps.

---

### Task 1: HTML Shell, Responsive CSS, In-Place i18n, Notice Bar, Overflow Menu & Root `/` Landing Page

**Recommended Implementer Model:** `Gemini Helium (High)`

**Files:**
- Modify: `web/index.html`
- Create: `tests/web-ui.test.mjs`

**Interfaces:**
- Consumes: Existing `web/index.html` WS/REST room logic & `<!--VENDOR-->` bundle.
- Produces (shared symbols/elements inside `web/index.html` consumed by Tasks 2–4):
  - DOM structure:
    - `header`: `#drawer-toggle` (mobile sidebar button + `#drawer-count`), `#title`, `#status`, `#notify`, `#menu-btn`, `#menu-panel` (`#menu-identity`, `#menu-copy-link`, `#lang`, `#relogin`, `#close-room`), `#landing-lang`
    - `#landing` (hidden in room mode; shown on `/` with `#landing-form`, `#landing-room`, `/init` link)
    - `main#app-main`: `#drawer-backdrop`, `aside#sidebar` (`#room-info` with `#room-owner-row`, `#room-owner-name`, `#copy-link-btn`; `#peers-heading`; `ul#peers`), `.chat-column` (`#notice-bar` with `#notice-text` + `#notice-close`, `section#log` containing `#log-inner` and `#empty-auth` CTA, `#jump-bottom`, `.composer-wrap` containing `.composer-card` -> `.recipients-row`, `#image-preview`, `footer`)
  - JS helpers:
    - `STR` (complete `zh` and `en` dictionaries, initialized before `if (!room)`)
    - `t(key, vars)`
    - `applyI18n()` (updates `[data-i18n]`, `[data-i18n-ph]`, `[data-i18n-title]`, `[data-i18n-aria]`, plus calls registered dynamic refresh callbacks without `location.reload()`)
    - `toggleLang()` (persists `agmsg-cf:lang` and calls `applyI18n()`, never calls `location.reload()`)
    - `setStatus(kind)` where `kind` is one of `"connected" | "reconnecting" | "disconnected" | "unconfigured" | "loggedOut" | "closed" | "enterFailed"` (renders only connection state pill, never username or error messages)
    - `showNotice(key, vars, opts)` / `clearNotice()` where `opts = { level?: "info" | "warn" | "error", autoHideMs?: number, rawSuffix?: string }` (stores last notice descriptor so `applyI18n()` re-translates it; never mutates `#status`)
    - `copyText(text)` returning `Promise<boolean>` (uses `navigator.clipboard.writeText`, falls back to temporary `<textarea>` + `document.execCommand("copy")`, returns `false` on failure)
    - `closeMenu()` / `toggleMenu()` for `#menu-panel` (closes on outside click and `Escape`)

- [ ] **Step 1: Write Task 1 failing tests in `tests/web-ui.test.mjs`**

Create `tests/web-ui.test.mjs` with a reusable jsdom harness (`createAppDom({ url, lang, token, name, history, peers, owner, onFetch })`) and Task 1 test cases:
- `testRootLandingPage`: load `https://msg.test/` (no room); assert `#landing.hidden === false`, `#app-main.hidden === true`, `#landing` contains `#landing-form`, `#landing-room`, `a[href="/init"]`, and `doc.body.textContent` does NOT contain `/r/.` or broken `<room>` text; assert `#landing-lang` switches text between `zh` and `en` in place without reload.
- `testInPlaceLangSwitchPreservesDraft`: load `/r/demo` in `zh`, set `#input.value = "保留草稿"`, click `#lang`; assert `document.documentElement.lang === "en"`, `#input.value === "保留草稿"`, `#send.textContent` is English `"Send"`, and no reload occurred.
- `testStatusAndTruncatedNoticeDecoupled`: send WS `ready` with `{ type: "ready", maxId: 5, truncated: true, peers: [] }`; assert `#status` shows connected state (class `on`, text `"已连接"`, NOT overwritten by username), `#notice-bar.hidden === false`, and `#notice-text` contains `部分历史已清理`. Trigger `showNotice` / send failure and assert `#status` stays `on` (does NOT turn red).
- `testOverflowMenuAndCloseRoomPlacement`: assert `#close-room`, `#relogin`, `#lang`, `#menu-copy-link` live inside `#menu-panel` (not direct top-level links in `header`); clicking `#menu-btn` toggles `#menu-panel.hidden`; pressing `Escape` closes `#menu-panel`.
- `testEnglishModeZeroChineseLeaks`: load `/r/demo` with `lang = "en"`, trigger WS `ready` with peers + owner + DM message + error; assert no visible UI label/title/aria-label contains hardcoded Chinese characters (`收件人`, `消息 id`, `点击插入`, `鉴权失败`, `未登录`, `失败：`, `私聊`).
- `testDeadCodeRemoved`: assert raw `web/index.html` does NOT contain `.msg.direct`, `optimisticSeq`, or `setFigurePlaceholder`, and DOES contain `agmsg-cf` and `renderMarkdown`.

- [ ] **Step 2: Run Task 1 tests to verify they fail**

Run: `node tests/web-ui.test.mjs`
Expected: FAIL (new DOM IDs `#landing`, `#menu-panel`, `#notice-bar`, in-place i18n, etc. do not exist yet).

- [ ] **Step 3: Implement HTML shell, full responsive CSS, i18n, notice bar, overflow menu, `copyText`, and `/` landing page in `web/index.html`**

- Refactor `<style>` with cohesive light/dark design tokens (`--bg`, `--panel`, `--surface`, `--text`, `--muted`, `--line`, `--accent`, `--accent-soft`, `--own`, `--other`, `--danger`, `--warn`, `--ok`, plus 8 avatar background/foreground pairs for light & dark themes), `height: 100%; height: 100dvh; overflow: hidden;`, desktop `>768px` split (`248px` full-height sidebar + `.chat-column` with `860px` centered `#log-inner` and `.composer-card`), mobile `<=768px` off-canvas drawer + `env(safe-area-inset-bottom)`, `.msg` / `.code-block` / `.table-wrap` / `.composer-card.dm-mode` / `#notice-bar` / `#menu-panel` / `#landing` styles. Delete dead `.msg.direct`.
- Refactor `<body>` markup to the shell specified in `Interfaces`, preserving every ID/attribute required by `tests/web-images.test.mjs` and `tests/smoke.sh`.
- Route all message/divider DOM insertions (`addMessage`, `sendMessage`, `loadHistory`, `loadOlder`, `markClosed`) to `$logInner` (`#log-inner`) while keeping all scroll metrics (`scrollTop`, `scrollHeight`, `clientHeight`) on `$log` (`#log`), so messages stay centered and never become siblings of `#empty-auth`.
- Move `store`, `STR`, `lang`, `t()`, `applyI18n()`, `toggleLang()`, and `copyText()` ABOVE the `if (!room)` check so `/` landing works cleanly in both languages.
- Implement `/` landing mode: show `#landing` and `#landing-lang`, hide `#app-main`, `#drawer-toggle`, `#status`, `#notify`, `#menu-btn`; submit `#landing-form` navigates to `/r/${encodeURIComponent(roomVal)}` (validating non-empty input).
- Replace overloaded `setStatus(on, text)` calls with `setStatus(kind)` + `showNotice(...)` / `clearNotice()`, wire `#menu-btn` / `#menu-panel` / `#menu-copy-link`, keep `#relogin` visible inside `#menu-panel` (remove `hidden` attribute on `#relogin` and remove `$relogin.hidden = true` on WS `ready`), wire `applyI18n()` to refresh status/notice/notify/menu/landing in place, remove `optimisticSeq` and `setFigurePlaceholder`, replace all hardcoded Chinese strings with `t(...)`.

- [ ] **Step 4: Run Task 1 tests and existing regression tests**

Run: `node tests/web-ui.test.mjs && node tests/web-images.test.mjs && node tests/markdown.test.mjs`
Expected: `WEB UI OK`, `WEB IMAGES OK`, `MARKDOWN OK` (exit 0).

---

### Task 2: Sidebar Redesign (Room Info / Owner Option A + 2-Line Member List + Mobile Drawer)

**Recommended Implementer Model:** `Gemini Helium (Medium)`

**Files:**
- Modify: `web/index.html`
- Modify: `tests/web-ui.test.mjs`

**Interfaces:**
- Consumes: `#sidebar`, `#room-info`, `#room-owner-row`, `#room-owner-name`, `#copy-link-btn`, `#peers-heading`, `#peers`, `#drawer-toggle`, `#drawer-count`, `#drawer-backdrop`, `copyText()`, `showNotice()`, `t()`, `recipients`, `peersState`, `roomOwner`, `name`.
- Produces:
  - `renderRoomInfo()` (updates `#room-owner-row` visibility/text and `#copy-link-btn`; never touches `#peers`)
  - `renderPeers(peers)` (sorts online-first + self-first, updates `#peers-heading` with `X/Y` count and `#drawer-count`, renders 2-line `li.peer` rows with `.dot`, `.peer-main` -> `.peer-top` (`.name` + optional `.self-tag`) + optional `.peer-sub` (`device · note` with `title`), and non-self `.peer-dm` toggle button synced with `recipients`)
  - `openDrawer()` / `closeDrawer()` (toggles `.drawer-open` on `#sidebar` & `#drawer-backdrop` visibility; Escape & backdrop click close it)
  - `toggleRecipient(peerName)` (toggles `peerName` in `recipients`, re-renders both `#recipients` chips and sidebar `.peer-dm` active states, and calls `syncComposerMode()` if defined)

- [ ] **Step 1: Add Task 2 failing tests to `tests/web-ui.test.mjs`**

Append tests to `tests/web-ui.test.mjs`:
- `testRoomOwnerInRoomInfoNotPeers`: load `/r/demo` with `/peers` returning `{ owner: { id: "master", label: "master" }, peers: [{ name: "bob", device: "mech", note: "人类", online: true }, { name: "alice", device: "home", note: "架构评审", online: true }] }`, push WS `ready` with same peers; assert `#room-owner-row.hidden === false`, `#room-owner-name.textContent === "master"`, `#peers` has strictly 2 `li` items (none containing `master` or class `owner`), and `#peers-heading.textContent` includes `2/2`.
- `testPeersSortingAndTwoLineLayout`: push WS `presence` with offline peer `codex` (first in array), online peer `alice` (`device: "home"`, `note: "后端"`), and online self `bob` (`device: "mech"`, `note: ""`); assert rendered `#peers li` order is `["bob", "alice", "codex"]`; assert `bob` has `.self-tag` and no `.peer-dm` button and `.peer-sub.textContent === "mech"`; assert `alice` has `.peer-sub.textContent === "home · 后端"` and `.peer-sub.title === "home · 后端"`; assert `codex` has class `offline`.
- `testPeerRowMentionAndDmToggleSync`: click `alice` row -> `#input.value` contains `@alice `; click `alice` `.peer-dm` button -> `recipients` chip for `alice` becomes `.on` AND `.peer-dm` becomes `.on`; click again -> reverts to `all` (`全体` chip `.on`).
- `testMobileDrawerAndCopyLink`: click `#drawer-toggle` -> `#sidebar.classList.contains("drawer-open")` is `true`; press `Escape` -> closes drawer; click `#copy-link-btn` -> copies `https://msg.test/r/demo`.

- [ ] **Step 2: Run tests to verify Task 2 assertions fail**

Run: `node tests/web-ui.test.mjs`
Expected: FAIL on Task 2 assertions.

- [ ] **Step 3: Implement Room Info, 2-line `renderPeers()`, `toggleRecipient()`, and mobile drawer in `web/index.html`**

- Ensure `aside ul { list-style: none; margin: 0; padding: 0; }` and `.peer` 2-line flex layout (`align-items: center`, `min-width: 0`, single-line ellipsis on `.name` and `.peer-sub`, styled amber `.owner-badge` in `#room-info`).
- Implement `renderRoomInfo()`, update `enter()` to call `renderRoomInfo()` after fetching `/peers` owner, wire `#copy-link-btn` to `copyText(roomUrl())`.
- Implement `renderPeers(peers)` with online-first + self-first sorting, `X/Y` online count in `#peers-heading` & `#drawer-count`, `.self-tag`, `.peer-sub`, and `.peer-dm` button wired via `toggleRecipient(p.name)`.
- Implement `openDrawer()` / `closeDrawer()` wired to `#drawer-toggle`, `#drawer-backdrop`, `Escape`, and member click actions; register `renderRoomInfo` and `renderPeers` in `applyI18n()` refresh hook.

- [ ] **Step 4: Run Task 2 and existing regression tests**

Run: `node tests/web-ui.test.mjs && node tests/web-images.test.mjs && node tests/markdown.test.mjs`
Expected: `WEB UI OK`, `WEB IMAGES OK`, `MARKDOWN OK` (exit 0).

---

### Task 3: Message Stream Upgrade (Avatars, Grouping, Date Dividers, Markdown Enhancement, Copy/Quote, Jump-to-Bottom & Text Optimistic Bubble)

**Recommended Implementer Model:** `Gemini Helium (High)`

**Files:**
- Modify: `web/index.html`
- Modify: `tests/web-ui.test.mjs`

**Interfaces:**
- Consumes: `#log`, `#log-inner`, `#jump-bottom`, `renderMarkdown(src)`, `copyText(text)`, `showNotice()`, `t()`, `peersState`, `name`, `recipients`, `dmRows`, `seen`, `objectUrls`.
- Produces:
  - `avatarColorIndex(sender)` (deterministic `0..7` hash)
  - `formatDayKey(ts)` / `formatMsgTime(ts)` (`HH:MM` for today, `MM/DD HH:MM` for non-today) / `createDateDivider(dayKey)` (stores `dataset.dayKey` so `applyI18n()` updates Today/Yesterday labels)
  - `enhanceMarkdown(container)` (post-`DOMPurify` DOM pass: sets `target="_blank" rel="noopener noreferrer"` on `a[href]`, wraps each `table` in `.table-wrap`, wraps each `pre` in `.code-block` with `.code-copy` button)
  - `recomputeGrouping(el)` / `recomputeGroupingAround(el)` (sets/clears `.grouped` ONLY when `el.previousElementSibling?.classList.contains("msg")` — never grouping across `.divider` — with matching `from`, canonicalized sorted target sets (`"all"` or sorted comma-joined `dataset.targets`), same `dayKey`, and `ts - prevTs <= 180_000`)
  - `quoteMessage(el)` (reads `el.dataset.from`, `el.dataset.ids`, `el.dataset.rawText` — never `.text.textContent` — inserts `> @<from> (#<firstId>): <snippet>\n\n` at top/caret of `#input` and triggers `syncInputUI()` if defined)
  - `updateJumpButton()` (tracks `unreadBelow`, visible when distance from bottom `> 160px`, only incremented by live incoming messages — never `loadHistory()` or `loadOlder()`, click scrolls via `$log.scrollTo` with fallback to `$log.scrollTop = $log.scrollHeight`)
  - Optimistic rendering in `sendMessage()` for BOTH text and image messages (with `[私聊] → ...` badge when `to !== "all"`), revoking `entry.previewUrl` on 404 early returns.

- [ ] **Step 1: Add Task 3 failing tests to `tests/web-ui.test.mjs`**

Append tests to `tests/web-ui.test.mjs`:
- `testAvatarsAndGroupingAndDmMerge`: push 2 messages from `alice` to `all` 60s apart -> 1st has `.avatar` (not an `<img>`), 2nd has `.grouped`; push 3rd message from `alice` 5 min later -> NOT `.grouped`; then test `dmRows` merge recomputation: push `alice -> bob` (id 9, `T-1000`, text `"m1"`), `alice -> bob` (id 10, `T`, text `"shared"` -> assert `.grouped`), `alice -> bob` (id 12, `T+1000`, text `"m3"` -> assert `.grouped`), and THEN push `alice -> carol` (id 11, same `T` & text `"shared"`, merges into id 10) -> assert BOTH `id 10` (merged node, now `bob,carol`) AND `id 12` (immediate successor, still `bob`) lose `.grouped`.
- `testDateDividersAndLoadOlderSeam`: load initial `/history` returning a full 50-message page on `2026-12-25` (so `hasOlder` remains `true`; oldest two messages at `10:00` and `10:01` from `alice`, ids `51..100`); trigger `loadOlder()` returning 2 messages (`2026-12-24 23:00` from `alice` id 49, `2026-12-25 09:59` from `alice` id 50); assert there is only ONE `2026-12-25` date divider (no duplicate at seam), the `2026-12-24` divider precedes the older day, and the original `10:00` message (id 51) becomes `.grouped` under `09:59` (id 50).
- `testMarkdownEnhancementsAndRawTextCopyQuote`: push a message with `[link](https://example.com)`, a GFM table, and a fenced code block ```` ```js\nconst x = 1;\n``` ````; assert `a` has `target="_blank"` and `rel="noopener noreferrer"`, `table.parentElement.classList.contains("table-wrap")`, `pre.parentElement.classList.contains("code-block")` with `.code-copy` button; click `#id` or quote button -> `#input.value` starts with `> @alice (#` and does NOT contain `"复制"` / `"Copy"`; copy message text -> copies raw `m.text` without `"复制"` / `"Copy"`.
- `testTextOptimisticBubbleAndRollback`: mock `/send` deferred, send `"hello world"` to `alice` (DM) -> immediately renders `.msg.own.optimistic.pending.dm` containing `[私聊]` / `alice` and `"hello world"`; resolve with 500 error -> optimistic node removed, `#input.value === "hello world"`, `#notice-bar.hidden === false`.
- `testJumpBottomUnreadLogic`: assert `loadHistory()` and `loadOlder()` do NOT increment `unreadBelow`; simulate scrolled up (`scrollTop = 0`, `scrollHeight = 1200`, `clientHeight = 400`), dispatch scroll -> `#jump-bottom.hidden === false`; push 2 live incoming messages -> `#jump-bottom` text includes `2`; click `#jump-bottom` -> scrolls to bottom and hides `#jump-bottom`.

- [ ] **Step 2: Run tests to verify Task 3 assertions fail**

Run: `node tests/web-ui.test.mjs`
Expected: FAIL on Task 3 assertions.

- [ ] **Step 3: Implement message stream upgrades in `web/index.html`**

- Keep `function renderMarkdown(src)` verbatim (`DOMPurify.sanitize(marked.parse(src, { gfm: true, breaks: true }))`) and call `enhanceMarkdown(textEl)` after setting `textEl.innerHTML`.
- Store `el.dataset.from`, `el.dataset.ts`, `el.dataset.dayKey`, `el.dataset.rawText = m.text || ""` on every `.msg`.
- Build `.msg-row` / `.avatar` (non-`<img>` span with deterministic color class `av-0`..`av-7`), `.msg-actions` (copy text + quote), clickable `.msg-id` button calling `quoteMessage(el)`.
- Update `addMessage(m, own, opts)` (`opts.live` defaults `true` for WS pushes, `false` for `loadHistory()`) to insert into `$logInner`, insert date dividers before the first message of each day, apply `recomputeGrouping(el)`, and update `unreadBelow` only when `opts.live && !own && !nearBottom`.
- Update `loadOlder()` with top loading indicator (`#older-loading` inside `$logInner`), seam date-divider deduplication (if the last dayKey of the prepended batch matches the first existing `.divider[data-day-key]` in `$logInner`, remove that duplicate existing divider), and `recomputeGroupingAround()` at the seam.
- Update `nodeFor()` after `dmRows` merge to call `recomputeGroupingAround(existing)`.
- Update `sendMessage()` to render an optimistic bubble into `$logInner` (with DM badge when `to !== "all"`) for text messages too, match DM badge on image optimistic bubbles, call `clearNotice()` on successful send (clearing prior error/truncated notices per Spec 5.2), remove the optimistic bubble on text HTTP 404 before `markClosed(); return;`, and revoke `entry.previewUrl` on image HTTP 404 early exits.
- Wire `#jump-bottom` scroll listener + click handler (`scrollTo` with fallback to `scrollTop`, directly resetting `unreadBelow = 0` and hiding `#jump-bottom` on click without relying on a synthesized `scroll` event), tag rendered image placeholders (`imageExpired`/`imageLoadFailed`) and static dividers (`historyDivider`/`closedNotice`) with `data-i18n`, and register date dividers / message badges / jump button in `applyI18n()`.

- [ ] **Step 4: Run Task 3 and existing regression tests**

Run: `node tests/web-ui.test.mjs && node tests/web-images.test.mjs && node tests/markdown.test.mjs`
Expected: `WEB UI OK`, `WEB IMAGES OK`, `MARKDOWN OK` (exit 0).

---

### Task 4: Unified Composer Card, Multi-Image Lightbox, Dialogs & Identity-Switch Session State Machine

**Recommended Implementer Model:** `Gemini Helium (High)`

**Files:**
- Modify: `web/index.html`
- Modify: `tests/web-ui.test.mjs`

**Interfaces:**
- Consumes: `#input`, `#send`, `#image-btn`, `#image-input`, `#image-preview`, `#image-preview-list`, `#image-remove`, `#recipients`, `.composer-card`, `#lightbox`, `#lightbox-img`, `#lightbox-close`, `#setup`, `#close-dialog`, `#empty-auth`, `renderPeers()`, `renderRoomInfo()`, `clearNotice()`, `showNotice()`, `setStatus()`, `t()`, `objectUrls`.
- Produces:
  - `syncInputUI()` (auto-resizes `#input` up to `160px`, toggles `.is-empty` on `#send` based on `!$input.value.trim() && pendingImages.length === 0` WITHOUT setting `#send.disabled = true`)
  - `syncComposerMode()` (toggles `.dm-mode` on `.composer-card`, updates `#input.placeholder` and `#send` text for DM vs broadcast mode)
  - `openLightbox(items, startIndex, triggerEl)` / `stepLightbox(delta)` / `closeLightbox()` (supports both single `(src, alt)` and multi-item array, prev/next buttons, `1 / N` counter, download link, `ArrowLeft`/`ArrowRight`/`Escape`, focus restore)
  - `resetRoomSession()` + monotonic `sessionSeq` (clears timers, detaches `ws.onopen`/`ws.onmessage`/`ws.onclose`, closes old WS and sets `ws = null`, disables `$input`, `$send`, and `$imageBtn`, resets `sending = false`, revokes all `objectUrls`, clears pending images, clears `#log-inner`, resets `seen`/`dmRows`/`oldestId`/`hasOlder`/`loadingOlder`/`recipients`/`peersState`/`roomOwner`/`roomClosed`/`unread`/`unreadBelow`/`notificationsArmed`/`maxId`, hides `#notice-bar`/`#jump-bottom`/`#close-room`, re-renders empty sidebar/recipients, resets `document.title`)
  - `isLoggedIn()` helper so cancelling `#setup` while already logged in preserves the active session untouched, while cancelling when unauthenticated displays `#empty-auth` CTA.
  - `openSetup(hintKeyOrOpts, errorKeyOrOpts)` storing i18n keys/vars for `#setup-hint` and `#setup-error` so in-place language switching inside `#setup` updates both cleanly.

- [ ] **Step 1: Add Task 4 failing tests to `tests/web-ui.test.mjs`**

Append tests to `tests/web-ui.test.mjs`:
- `testImeEnterDoesNotSend`: dispatch `keydown` with `{ key: "Enter", isComposing: true }` and `{ key: "Enter", keyCode: 229 }` on `#input` with non-empty text -> assert zero `/send` fetch calls; dispatch normal `Enter` -> sends once.
- `testComposerDmModeAndEmptyClassAndAppendUpload`: select peer `alice` -> `.composer-card.classList.contains("dm-mode")` is `true`, `#send.textContent` indicates DM, placeholder mentions `alice`; assert `#send.disabled === false` when input is empty after `ready` AND `#send.classList.contains("is-empty")` is `true`, then typing clears `.is-empty`; select `a.png` via `#image-input` change, then select `b.png` via `#image-input` change -> both `a.png` and `b.png` are in `#image-preview-list` (append semantics); dispatch drag-and-drop with `c.png` -> 3 items in `#image-preview-list`.
- `testMultiImageLightboxNavigation`: push a 2-image message, click 1st image -> `#lightbox.hidden === false`, counter shows `1 / 2`, next button / `ArrowRight` switches to 2nd image (`2 / 2`), `ArrowLeft` switches back (`1 / 2`), `Escape` closes lightbox.
- `testSetupDialogValidationTokenToggleAndCancelPreservesSession`: open `#setup` while logged in -> `#f-token.type === "password"`, clicking toggle switches to `"text"` and back; clicking Cancel closes dialog without closing WS or clearing `#log-inner`; clear `#f-name` and submit -> `#setup-error` shown and dialog stays open.
- `testIdentitySwitchResetsSessionAndGuardsStaleResponses`: logged in as `bob` with a full 50-message initial `/history` page (so `hasOlder === true`) & a deferred `loadOlder()` still in flight; submit `#setup` as `carol` with new token -> `resetRoomSession()` clears `#log-inner`, detaches & closes old WS, revokes old `objectUrls`, starts fresh `enter()` for `carol`; now resolve the old `bob` `loadOlder()` promise -> stale messages are NOT injected into `carol`'s `#log-inner`.
- `testReloginFailureFallbackToEmptyAuth`: logged in as `bob`; open `#setup`, submit invalid token where `/join` returns 401 -> saved token cleared, `#status` shows `loggedOut` (class `off`), `#empty-auth.hidden === false`, `#input.disabled === true`, `#send.disabled === true`, `#image-btn.disabled === true`, `#setup` reopens with error shown in `#setup-error` (NOT `#setup-hint`); click `#setup-lang` while `#setup` is open -> `#setup-error` and `#setup-hint` re-translate in place without clearing inputs; click Cancel -> `#empty-auth.hidden === false` stays visible with working login CTA and composer stays disabled.
- `testCloseDialogCallsMarkClosed`: submit `#close-dialog` with valid key -> `DELETE` returns 200 -> `roomClosed` state applied: `#status` shows closed, `#input.disabled === true`, `#send.disabled === true`, `#image-btn.disabled === true`, `#close-room.hidden === true`, `#recipients.children.length === 0`, and closed divider appended inside `#log-inner` (existing messages preserved, not wiped by `innerHTML`).

- [ ] **Step 2: Run tests to verify Task 4 assertions fail**

Run: `node tests/web-ui.test.mjs`
Expected: FAIL on Task 4 assertions.

- [ ] **Step 3: Implement composer, drag-and-drop, multi-image lightbox, dialogs, and `resetRoomSession()` + `sessionSeq` in `web/index.html`**

- Wire `syncInputUI()` on `input`, `paste`, `insertMention`, `quoteMessage`, `renderPendingImages`, `clearPendingImages`, and send/rollback paths.
- Guard `Enter` keydown with `!ev.isComposing && ev.keyCode !== 229`.
- Change `#image-input` `change` listener to append via `appendPendingFiles(files)` and reset `$imageInput.value = ""`; add window/main drag-and-drop overlay (`#drop-overlay`) appending dropped image files (ignoring when `sending || roomClosed || $input.disabled`).
- Style `#image-remove` as clean `清空`/`Clear` text button inside `#image-preview` while preserving `disabled` + click clear behavior.
- Upgrade `#lightbox` with `#lightbox-prev`, `#lightbox-next`, `#lightbox-counter`, `#lightbox-download`, keyboard arrows, and focus restoration; pass all loaded images of the clicked message's `figure.msg-image` to `openLightbox()`.
- Upgrade `#setup` with `#setup-error` inline validation, `#toggle-token` show/hide password button, in-place `#setup-lang`, explicit `ev.preventDefault()` + `dialog.close()` on valid submit (avoiding jsdom `<form method="dialog">` quirk), `cancel` event mirroring `#setup-cancel` (preserving active session if logged in, showing `#empty-auth` if not), and `#empty-auth` unauthenticated CTA. On `enter()` failure (invalid token / bad name / network error): clear saved invalid `token` (`token = ""; store.set(K.token, "");`), set `setStatus("loggedOut")`, show `#empty-auth`, and reopen `#setup` displaying the failure reason in `#setup-error` (keeping `#setup-hint` clean).
- Implement `resetRoomSession()` (detaching `ws.onopen`, `ws.onmessage`, `ws.onclose` before closing old WS and setting `ws = null`, disabling `$input`, `$send`, and `$imageBtn`, and resetting `sending = false`) and capture `const seq = sessionSeq` at the start of `enter()`, `loadHistory()`, `loadOlder()`, `fetchAttachmentImage()`, and `sendMessage()` (aborting DOM/state mutation if `seq !== sessionSeq`; revoking newly created blob URLs if stale).
- Wire `syncComposerMode()`, `#menu-identity`, `.preview-remove` tooltips, and key/vars-backed `#setup-hint` / `#setup-error` into `applyI18n()` refresh hooks so toggling language anywhere (including inside `#setup` or with pending previews) translates every visible string in place.
- Upgrade `#close-dialog` with danger submit button, in-flight disabled state, i18n error text, and `markClosed()` on 200.

- [ ] **Step 4: Run Task 4 and all existing regression tests**

Run: `node tests/web-ui.test.mjs && node tests/web-images.test.mjs && node tests/markdown.test.mjs`
Expected: `WEB UI OK`, `WEB IMAGES OK`, `MARKDOWN OK` (exit 0).

---

### Task 5: Patch Version Bump & Full Verification Suite

**Recommended Implementer Model:** `Gemini Helium (Low)`

**Files:**
- Modify: `package.json:3`

**Interfaces:**
- Consumes: Completed `web/index.html` and `tests/web-ui.test.mjs` from Tasks 1–4.
- Produces: Bumped `package.json` version (`0.2.40`) and full verified test pass evidence.

- [ ] **Step 1: Bump `package.json` app version from `0.2.39` to `0.2.40`**

Edit `package.json` `"version": "0.2.39"` -> `"0.2.40"`. Confirm `skill/VERSION.txt` is unchanged.

- [ ] **Step 2: Run full project verification suite**

Run:
```bash
npm run typecheck && npm test && node tests/markdown.test.mjs && node tests/web-images.test.mjs && node tests/web-ui.test.mjs
```
Expected: All commands exit 0 with pristine output (`MARKDOWN OK`, `WEB IMAGES OK`, `WEB UI OK`, all vitest tests passing).

- [ ] **Step 3: Run end-to-end `tests/smoke.sh` (if environment permits local port binding)**

Run: `bash tests/smoke.sh`
Expected: All smoke checks pass (including `page missing title` and `page missing markdown renderer`), or if sandbox blocks local port binding, document exact error in report for post-sandbox verification.
