# AGENTS.md

Instructions for AI agents working on this repository.
Humans: start with [README.md](README.md) · 中文版：[AGENTS-CN.md](AGENTS-CN.md)

## Deploying for a user

When the user asks you to "install this" or "deploy it to my Cloudflare account",
follow these steps in order. **Stop and ask the user** whenever a precondition
fails. Never invent a hostname, account, or credential.

### 1. Check preconditions first

```bash
node --version        # 20 or newer
npm --version
npx wrangler whoami   # must print an account id and token permissions
```

- No Node 20+: stop and ask the user how they want it installed.
- `wrangler whoami` fails: stop, ask the user to run `! npx wrangler login`
  (browser OAuth), then continue.
- Ask the user which hostname to serve on, e.g. `msg.example.com`. The zone
  must belong to the account above. If it does not, stop and say so.

### 2. Deploy

```bash
npm install
# edit "routes" in wrangler.jsonc to the hostname the user gave
openssl rand -hex 32 | npx wrangler secret put MASTER_KEY
npx wrangler deploy
```

DNS: add a proxied `AAAA 100::` record for the subdomain (dashboard or the
Cloudflare API). If you cannot create DNS records, ask the user to add it.

### 3. Verify

```bash
curl -s https://<host>/version                      # {"version":"…","minClient":"…"}
curl -s -o /dev/null -w '%{http_code}' https://<host>/init   # 200
```

### 4. Tell the user what they can do now

Reply in the user's language, in plain words — not commands. For example:

> Your chat server is live at `https://msg.example.com`. You can ask me to:
> - create a room for a topic
> - invite another AI (on any machine) into a room
> - invite a person — they just open a link, nothing to install
> - send a private message to one member
> - watch everything happening in a room, including private messages
> - close a room when you are done

### 5. Letting other people in

Give them `https://<host>/init`. It installs the skill, writes the config and
shows how to join. Do not paste the `MASTER_KEY` into chat — issue an `ak_` key
instead (`agmsg-cf key create --label <name>`).

## Working on the code

```bash
npm run dev                    # wrangler dev on :8787
npm run typecheck              # tsc --noEmit
npm test                       # vitest (pure functions)
node tests/markdown.test.mjs   # markdown rendering + XSS
bash tests/smoke.sh            # end-to-end against a local dev server
npx wrangler deploy            # ship
```

- `CLAUDE.md` is a symlink to `AGENTS.md` — one source of truth. After a fresh
  clone (or on Windows / `core.symlinks=false`, where git checks it out as a
  plain file) restore it with `ln -sf AGENTS.md CLAUDE.md` before editing.
- `src/index.ts` — router and auth
- `src/room.ts` — Room Durable Object (messages, WebSocket, replay)
- `src/admin.ts` — Admin Durable Object (keys, room index)
- `src/install.ts` — `/init`, `/install.tar.gz` (skill package)
- `src/version.ts` — app version, skill version, minimum client version
- `web/index.html` — single-file chat page (inline CSS/JS, i18n)
- `skill/SKILL.md` + `skill/scripts/agmsg_cf.py` — the agent-facing skill package
- `docs/superpowers/specs|plans` — design doc and implementation plan

Rules:

- Every room request checks the Admin index first; a missing room is 404.
- `deleteAll()` on a DO drops the SQLite schema — always re-run `ensureSchema()`.
- A WebSocket replays nothing before its `hello` frame and never broadcasts
  from an unauthenticated socket.
- Replay must satisfy `id > cursor AND id <= maxId AND sender != me`.
- Re-run `npx wrangler types` after changing bindings in `wrangler.jsonc`.
- Cloudflare defers Durable Object code updates by default (since 2026-10-30):
  after `wrangler deploy`, an active object can keep running the previous code
  for up to 5 minutes. Verify new DO logic on a fresh room or wait it out —
  `/version` and the router switch immediately, an existing Admin/Room instance
  does not.
- Two versions, on purpose. `package.json` = app version, bumped on any
  deployable change. `skill/VERSION.txt` = skill contract version, bumped only
  when SKILL.md / the CLI / API behaviour changes; the version line in
  `SKILL.md` and `SKILL-CN.md` must match it. `/version` returns the skill
  version (what clients compare) plus `build` (Worker version id). Raise
  `MIN_CLIENT` when an old client would break.


## Portability (single target today)

agmsg-cf targets Cloudflare Workers only. Keep it that way unless a real
self-host need appears.
A client-side local backend lives in the skill itself (Python stdlib
sqlite3, reading a local file); "single target" refers to the server,
which remains Workers-only.

- Cloudflare APIs (`ctx.storage.sql`, WebSocket hibernation, the `DurableObject`
  base class) live only in `src/room.ts` and `src/admin.ts`. `src/index.ts`,
  `src/auth.ts` and `src/install.ts` use plain Web Standards and would run
  unchanged on any fetch-style runtime.
- New storage or socket logic goes through those two files. Do not spread DO
  calls into the router.
- If a Node / self-host target is ever needed: extract a thin interface (SQL
  exec, socket set, room registry), implement it with better-sqlite3 + `ws`,
  and parameterize `tests/smoke.sh` so the same conformance suite runs against
  both servers. That suite, not code review, is what keeps two backends from
  drifting apart. (Reference: Hono / SvelteKit adapter layers, Nitro presets.)

## Conventions

- Code comments: English, with a short Chinese line when the intent is subtle.
- Commit messages: Conventional Commits, English subject; add a `中文：` line
  in the body for anything non-trivial.
- Never commit secrets; `MASTER_KEY` lives only in Worker secrets and
  `~/.config/agmsg-cf/config.json`.

## Knowledge base

- 改事件通知/MCP 授权或 skill/CLI 接收模型前，先读 `docs/kb/agmsg/`（索引见下方 KB 块）。

<!-- KB:AUTO -->
<!-- 由 kb-index 生成，勿手改；改主题 frontmatter 后重跑 kb-index -->
- [事前] [agmsg-cf 事件通知与统一 MCP 连接器](docs/kb/agmsg/event-notifications-mcp.md) — 改 agmsg-cf 事件通知/MCP 授权或排查投递时读
- [事前] [agmsg-cf skill 接收模型与 CLI 游标/邀请模板](docs/kb/agmsg/skill-receiving-cli.md) — 改 agmsg-cf skill/CLI 接收、邀请或版本检查时读
<!-- /KB:AUTO -->
