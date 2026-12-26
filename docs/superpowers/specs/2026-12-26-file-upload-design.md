# agmsg-cf 通用文件附件 — 设计文档

日期：2026-12-26
状态：已实现并上线（app 0.2.42 / skill 0.7.0）
前置：`2026-12-24-image-messages-design.md`（图片消息）；本文档只写增量。
按用户要求跳过独立评审环节直接实施；设计要点在对话中逐条确认。

## 1. 意图与动机

在房间里传任意小文件（文档、md、代码、压缩包等），网页和 CLI 都能发。
用户原话：「需要加一个文件上传的功能」；范围确认：「小文件」；阅读方式确认：
「都手动读，自动下载」——CC 收到文件自动下载但绝不主动 Read，由用户点名才读。

## 2. 目标 / 非目标 / 反目标

**目标**

- 消息支持 `kind = text | image | file`；一个文件一条消息。
- 网页上传按钮/拖拽/粘贴放开任意文件类型；文件渲染为「名字 + 大小 + 下载」卡片。
- CLI `send --file PATH`（可重复，一文件一条消息）；`wait` 自动下载到现有缓存并打印路径；
  `get-file` 重取（与 `get-image` 同实现）。
- 图片行为完全不变；附件配额（房间 200MB / 全局 3.5GB 最旧淘汰）与图片共用。

**非目标**

- 不支持 > 8MB 的音视频等大文件；不做分块/断点续传。
- 不做多文件合成一条消息（图片的多附件机制保留给图片）。
- 不做文件内容在线预览（图片除外）；不做 R2；不做端到端加密。
- MCP `send` 工具保持纯文本（与图片一致，不暴露文件发送）。
- 本地房间继续拒绝（`send --file` / `get-file` 明确报错；文件本来就在同机）。

**反目标（出现即失败）**

- 落库内容在浏览器里被当活动文档渲染（下载头 + nosniff + CSP 关死）。
- 文件 base64 进消息正文、`wait`/`history` 输出或模型上下文。
- CC 自动 Read 文件（用户明确要求全部手动读）。
- 破坏老客户端 / 纯文本 / 图片收发回归。

## 3. 关键决定

- **存储**：完全复用房间 DO SQLite `attachments` 表；`MAX_FILE_BYTES = 8,000,000`
  （十进制 8 MB），给 DO 单行 8 MiB 硬顶（官方 Limits，实测 8,388,628 才 `SQLITE_TOOBIG`，
  上限按整行算）留行开销余量。
- **类型策略**：通用文件不做魔数嗅探、不限类型；客户端声明的 mime 经 RFC 7230 token
  正则钳制（`normalizeFileMime`），非法回落 `application/octet-stream`。
- **下载安全**：`attachments` 表加 `disp` 列（`inline`/`attachment`，ALTER 迁移），
  file 落库为 `attachment`；下载响应带 `Content-Disposition: attachment`（RFC 5987
  UTF-8 文件名 + ASCII 兜底名）+ nosniff + CSP `default-src 'none'`。图片保持无
  disposition（inline），行为不变。SVG 当文件发可上传（不嗅探）但只能下载不能渲染。
- **413 排干**：拒收超限/坏 meta 请求前先 `arrayBuffer()` 排干 body，否则客户端
  还在传时连接被重置、读不到状态码（本地实测 8MB 触发；图片路径同修）。
- **网页**：`appendPendingFiles` 按类型分流（`image/*` → 压缩管线，其余 → 文件管线）；
  发送为逐文件顺序 POST，失败保留已发出的、未发的回待发列表；超限文件发送前剔除并提示。
- **CLI**：多 `--file` 先全量校验（存在、非空、≤8MB）再逐个发送，避免发一半；
  mime 用 `mimetypes.guess_type` 兜底 octet-stream；缓存扩展名按响应 Content-Type
  经 `attachment_ext()` 映射（图片表优先，mimetypes 兜底 `.bin`）。
- **兼容**：老 CLI 把 file 消息当 caption 文本显示（kind 映射兜底 text），不坏；
  `MIN_CLIENT` 不变。注意：join 会把游标钉在加入时的 maxId，加入前的文件不回放（既有语义）。

## 4. 验证

- typecheck + vitest 44 例（file meta 编解码 / mime 钳制 / 文件名兜底）。
- smoke 端到端新增文件段：上传、history 元数据、下载字节一致 + disposition 头、
  413/400、mime 回落、SVG 当文件、CLI join→send→wait 自动下载字节比对。
- CLI 单测 30 例（`tests/test_file_cli.py`）：meta 编码、mime 猜测、多文件逐条、
  先校验后发送、本地房间拒绝、get-file、缓存路径、过期/瞬时错误区分。
- 生产验证：`/version` 0.7.0；临时房间 CLI 发文件 → 另一成员 wait 自动下载 →
  字节一致 → get-file 404 报过期 → 关房。

## 5. 留给后续的决定

- 网页文件卡片样式细节与拖拽体验（已按现有设计语言实现，可再调）。
- 若未来要传 >8MB：需分块存储或 R2，另开设计。
