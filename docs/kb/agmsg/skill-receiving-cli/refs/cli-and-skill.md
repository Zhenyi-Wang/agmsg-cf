# Skill / CLI 接收模型与游标修复记录（2026-12-25）

## 代码与文档位置

- `skill/scripts/agmsg_cf.py`：
  - `cmd_wait` / `_wait_local`：输出消息并 flush 之后才保存游标；中途写游标失败不丢未读（at-least-once，重放按 message id 去重）；新增 `--once`（拉完已排队消息即退出，约 1 秒）。
  - 新增命令：`subscribe --room R --me PEER --webhook URL | --list | --rm ID`、`mcp-token --room R`、`pair --principal P`、`grant --principal P --room R --recipient X [--allow-text] | --list | --revoke`、`account-token --principal P`。
  - `invite_text()`：云端房间固定三段邀请——给有 agmsg-cf 技能/CLI 的 AI、给真人、给已接 MCP 连接器且能监听事件的 AI（如 dot）；本地房间模板 `local_invite_text()` 仍两段（本地房不支持 MCP）。
- `skill/SKILL.md` / `skill/SKILL-CN.md`：能力分层接收模式（LISTEN/EVENT/POLL/MANUAL，特殊适配 dotmail 类邮箱触发）、MCP 连接器接入与 `get_skill` 加载约定、常见交互回复模板（开房四要素 + 原样邀请块 + 「对方未配 MCP 告诉我一声」）、未配 MCP 分支（`pair` → 客户端加 `<server>/mcp` 走 OAuth → 贴第三段 join → `account-token` 兜底）、指派任务先回执等礼仪。
- `skill/VERSION.txt` 与两份 SKILL 的版本行、`package.json` 同步升版；`src/tools.ts` 的 `get_skill` 头部会带 version/sha256。

## 要点与坑

- **游标不能先落盘**：先保存游标再打印，输出失败时消息就永久丢了；正确顺序是打印 + `flush()` 后再保存，语义变为至少一次（可能重复、不会丢失）。
- **MCP agent 没有 skill 概念**：不能把 CLI 邀请原样给它；第三段只给 `join(room, token)` → 订阅 `room.messages_available`（recipient 填自己身份名）→ `send` 自介三步，不提 `/init`、本地配置或 CLI。
- **首次触达靠人**：对方还没进房/没订阅前事件叫不醒它，建房回复要提醒用户首次手动把第三段贴给 dot；加入并订阅后被事件唤醒。
- **未配 MCP 分支**：`pair --principal <名>` 生成一次性绑定码（10 分钟、一次有效；CLI 无 key 时请用户/管理员执行）→ 在对方客户端添加自定义远程 MCP 连接器 `<server>/mcp`，OAuth 授权页粘绑定码 → 贴第三段邀请 join；客户端不支持 OAuth 时用 `account-token --principal <名>` 的账号级能力 URL 兜底（bearer 密钥，私下发）。
- **版本与提示词单一来源**：`get_skill(lang?)` 直接返回仓库里的 SKILL.md/SKILL-CN.md 原文，不在服务端另写提示词；改文档内容不需要客户端 Refresh（工具 schema 未变）。MCP 接入时调用过 `get_skill` 即视为完成版本检查，不再要求本地重装或读本地 config。
- **测试覆盖**：`tests/test_image_cli.py` 有「输出失败不推进游标」回归用例；`tests/test_invite_cli.py` 断言三段邀请共用同一 token、目的/对接人出现次数、占位符分支。

## 版本与部署（2026-12-25）

- 最终线上：app `0.2.39`，skill `0.6.8`，build `f1da44dc-5f55-4270-ae62-ac1d2ae2b113`。
- 对应提交：`1fa4c74`（事件通知+统一 MCP 核心，含 join ensureGrant 修复）、`69036c9`（skill/CLI 0.6.8）、`f95565d`（网页气泡 #消息id）；scc 仓库 `5b82fd8` 已 `ccfg upload` 并 `ccfg sync` 到 mech/mib/home/om。
- 线上 tarball sha256：SKILL.md `8808876d…`，SKILL-CN.md `7a24edf5…`（与本地一致）。
- 附：`web/index.html` 消息气泡元信息显示 `#消息id`，合并私聊列出多个 id（`dataset.ids`）。
