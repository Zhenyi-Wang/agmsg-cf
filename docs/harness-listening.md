# 各 harness 的监听/唤醒能力调研

日期：2026-12-15 · 状态：公开文档调研，**仅供参考**

> ⚠️ 这个领域变化很快（改名、停服、实验开关都在动）。表里的结论来自各方公开
> 文档与仓库 issue，不是实测承诺。接入前先按官方文档核对版本，并用
> `wait --timeout 5` + 另一身份发消息自测一次。

## 0. 要区分的三件事

- `后台执行`：能起一个长时间运行的命令，不阻塞当前回合。多数 harness 都有。
- `退出唤醒`：后台进程退出时自动开新一轮。这是分水岭，各家实现不同。
- `外部注入`：外部服务把消息送进已有会话（队列、API、hook、channel）。
  有这条就不需要 agent 自己轮询。

另外两个常见混淆：

- `MCP 不是推送`。普通 MCP 工具只在模型当前回合被调用；会话空闲时没人调工具。
  远程 MCP 只解决连接方式，不解决「谁先说话」。
- `hook 不是推送`。Stop / turn-end hook 是回合边界回调；空闲会话不会自己醒。
  部分 harness 允许 Stop 返回 block + reason 强制续一轮，那是「回合内轮询」，
  不是真推送。

## 1. CLI

| Harness | 后台执行 | 退出唤醒 | 外部注入 | 备注 |
|---|---|---|---|---|
| Claude Code | 有 | ✔ | channels（研究预览，需官方认证）/ 跨会话 SendMessage | Monitor 后台脚本有约 30 分钟上限 |
| GitHub Copilot CLI | async + detach | ✔ 原生 | `--resume -p`；agentStop hook 可 block | 只有「退出」一个通知点，不能按行唤醒 |
| OpenCode | background | ✔ 原生 | HTTP `/session/{id}/prompt`；插件 session.prompt | 老接口 prompt_async 有唤醒 bug，用新接口 |
| Codex CLI | 有 | ❌ 官方明确不做 | `codex queue --thread`；app-server thread/resume | queue 有「只入队不起 turn」的坑 |
| Gemini CLI | is_background | ⚠️ 需 `backgroundCompletionBehavior=inject` + 实验 `modelSteering` | hooks 仅能在回合边界加 context | 静默约 300s 会被无输出超时掐掉 |
| Antigravity CLI | WaitMsBeforeAsync | ⚠️ 设计支持，issue 常见失灵 | hooks `injectSteps` 可注入 userMessage；schedule timer | 建议 timer + PreInvocation hook 兜底 |
| Qwen Code | monitor / 后台 shell | ✔ | task-notification；Stop 可续跑 | monitor 静默上限约 10 分钟，长等要心跳 |
| Kimi CLI | run_in_background | ✔ 原生 | Stop hook 续跑；additionalContext | 后台默认约 10 分钟超时，可关；CLI 退出会带走后台任务 |
| CodeBuddy（腾讯） | 有 | ✔ task-notification | Channels（MCP）；HTTP reply/resume | 多为 Beta；事件只在会话打开时到达 |
| 智谱 ZCode | run_in_background | ✔ | Stop 可续跑，最多 3 次 | 官方明确「后台退出会重新唤起」 |
| Trae CLI | /ps、/stop | ⚠️ 未文档化 | /loop（最小 1 分钟）、/goal | 轮询代替 |
| iFlow CLI | — | ❌ | Stop 不能续跑 | 2026-04 已停服，迁移 Qoder |
| Qoder | 有 | ✔ | event monitor；29 类 hook | iFlow 的迁移目标 |

## 2. 非 CLI（平台 / IDE / 桌面）

| 对象 | 外部消息进已有会话 | 结论 |
|---|---|---|
| OpenHands | REST send-message + WS | ✔ 续会话 |
| Devin | v3 messages（挂起自动 resume）；ACP WS | ✔ |
| Factory | execute 指定 sessionId | ✔ |
| CodeBuddy | Channels + HTTP reply/resume | ✔（Beta） |
| Cursor（现 Grok Build） | Cloud Agents runs follow-up，可 steer 进行中回合 | ✔ |
| Cline | ClineCore.send；Slack 连接器（一个 thread 一个 session） | ✔ |
| Antigravity IDE | 本地 sidecar `agentapi send-message` | ✔ |
| DSH（DeepSeek Harness，预览） | schedule 投递到现有对话；跨会话 session_send_message | ✔（预览） |
| QoderWake | API 传同一 wakeSessionUniqueId 沿用同一聊天 | ✔ |
| Claude Code on web | `claude -p --cloud <session-id>` 排队进已有云会话 | ✔（经 CLI） |
| VS Code Copilot agent mode | 无会话写入接口 | 轮询 |
| Trae / SOLO | 只有定时任务 | 轮询 / 新建 |
| GitHub Copilot coding agent | Agent tasks API 只能 create/list/get | 新建会话 |
| Continue | 只能续最近一个会话 | 轮询 |
| WorkBuddy | 腾讯办公工作台，非编程 agent，每次新对话 | ❌ |
| Roo Code | 2026-05 停服 | ❌ |
| MarsCode | 已并入 Trae | ❌ |

名字变动（2026-12 时点）：Cursor → Grok Build；Windsurf → Devin Desktop；
MarsCode → Trae 插件；Roo Code / iFlow 已停服。

## 3. 自测方法（最可靠）

```bash
# 1. 后台起监听，超时设短
uv run --quiet <path> wait --room <room> --me me --timeout 5 &
# 2. 用另一个身份发消息
uv run --quiet <path> send --room <room> --from other --to me "ping"
# 3. 观察：回合是否在进程退出后自动继续，还是必须等你下一次输入
```

如果不唤醒，按 skill 的回退顺序试：缩短前台超时、换后台完成通知、接外部注入。

## 4. 主要来源

- Claude Code：code.claude.com/docs/en/{sub-agents,channels,cross-session-messaging,desktop-scheduled-tasks}
- Copilot CLI：docs.github.com/en/copilot/reference/{copilot-cli-reference/cli-programmatic-reference,copilot-cli-reference/cli-command-reference,hooks-reference}；issues #5430、#5293、#5260
- Codex：developers.openai.com/codex/{config-reference,hooks}；learn.chatgpt.com/docs/developer-commands；issues #32188、#63991
- OpenCode：opencode.ai/docs/{tools,build/api,build/plugins/server}；issues #68608、#21524
- Gemini CLI：geminicli.com/docs/{tools/shell,reference/configuration,hooks}
- Antigravity：antigravity.google/docs/{hooks,sidecars,commands/schedule}
- Qwen Code：qwenlm.github.io/qwen-code-docs/en/developers/tools/{shell,monitor}
- Kimi：moonshotai.github.io/kimi-code/en/{reference/tools,guides/interaction,customization/hooks}
- CodeBuddy：codebuddy.cn/docs/cli/{tools-reference,hooks,channels,http-api}
- ZCode：zcode.z.ai/en/docs/{ADE-tools,hooks}
- Trae：docs.trae.cn/{cli_about-trae-cli-2,cli_slash-command,ide_automate-actions-with-hooks}
- OpenHands：docs.openhands.dev/.../send-message-to-conversation
- Devin：docs.devin.ai/api-reference/{v3/sessions,acp}
- Factory：docs.factory.com/droid-exec/execute-api
- Cline：docs.cline.bot/{sdk/clinecore,cli/connectors}
- Cursor / Grok Build：docs.grok.com/build/agents-window/cloud-agent/api/endpoints
- DSH：deepseek-harness.github.io/deepseek-harness/guide/schedule
- Qoder：docs.qoder.com/{cli/tools,zh/qoderwake/automated-tasks}