# Local Session Bus S2 验收：协议 v1、流式事件与运行时闭环

- **状态**：已实现并验证（2026-12-19）
- **前置**：[ADR-04：localgit provider](adr/ADR-04-localgit-provider.md) §10、[S1 范围与验收记录](local-session-bus-s1-scope.md) §7、[Local Session Bus README](../local-session-bus/README.md)（API 权威）
- **范围**：在 S1 走通骨架上补齐协议 v1 的 Bus 侧基础（schema v2 迁移、信封版本、线程历史、Worker 流式事件与 SSE、死信队列、审计哈希）及 fork 侧历史欠账（`localsession.threadContext`、首轮游标、已验证 `delivery` 的持久化与 result 文案保证）。不包含审批队列、WS 双向控制、Worker 事件生产者、CLI/Web 控制台与备份/指标。

## 1. 已实现内容

### 1.1 Bus：数据库 schema v2 与迁移

- `SCHEMA_VERSION = 2`；`schema_migrations(version PRIMARY KEY, applied_at, description)` 账本；`PRAGMA user_version` 仍是快速门。
- 新库从 0→1→2 顺序迁移；已有 S1（user_version=1）数据库**原地**迁移，保留全部 messages/seq/幂等/audit（旧 audit 行的 `payload_hash` 为 NULL）；`user_version > 2` 仍以 `unsupported_schema_version` 拒绝且不改库。
- 新表：`worker_events`、`dead_letters`；新列：`messages.schema_version`、`audit_log.payload_hash`；新增 `schema_migrations`。迁移每步在 `BEGIN IMMEDIATE … COMMIT` 中执行并推进版本。

### 1.2 Bus：信封 v1 与查询

- 消息信封：`{schema_version:1, id, conversation, thread, seq, from:{type,id}, kind, payload:{text}, correlation_id, created_at}`；`POST /v1/messages` 接受可选 `schema_version`（仅 number 1，否则 400 `unsupported_schema_version`）。
- `GET /v1/conversations/{id}/messages` → `{items, next_seq, head_seq}`；`head_seq` 是该 conversation 全量最大 seq（空/未知=0），不受 `after_seq`/`limit`/`thread` 影响。新增可选 `thread=<id>` 过滤（按 seq 升序，`after_seq`/`next_seq` 语义不变）。`next_seq` 仍是页游标（末条 seq，空页=请求的 after_seq）。

### 1.3 Bus：Worker 流式事件与 SSE

- `POST /v1/worker-events`（仅 agent；human→403 `forbidden_role`）：body `{id?, conversation, thread, type, payload, correlation_id?}`（可选 `schema_version:1`）。`type ∈ {thinking, tool_call, tool_result, status, done, error}`；`thread` 必须已存在于该 conversation；`payload` 是 JSON object，canonical JSON ≤ 16384 bytes（超出 413 `event_payload_too_large`）；DLP 在写入前扫描（422 `dlp_rejected`）。
- 返回 200 事件对象：`{schema_version:1, seq, id, conversation, thread, from:{type:'agent',id:<principal>}, type, payload, correlation_id, created_at}`。`seq` 是**全局** `event_seq`（AUTOINCREMENT，prune 后不复用）；不占 message seq、不触发 WS wake。同 `(conversation,id)` 相同内容幂等返回原 seq，任一不同→409 `event_id_conflict`。
- TTL：`expires_at = created_at + --worker-event-ttl-ms`（默认 3600000）。写入/读取/SSE 开始时 prune。
- REST 补齐：`GET /v1/conversations/{id}/events?after_event=&limit=&thread_id=` → `{items, next_event, oldest_event, last_event, resync_required}`；`oldest_event` 为全局保留最小 event_seq 或 null（仅信息性）；`last_event` 为已分配最高 event_seq（空=0）；`resync_required` 由服务端按与 SSE 相同的 cursor 连续性规则计算（`after_event=0` 恒 false）。
- SSE：`GET /v1/events?conversation_id=<必填>&thread_id=&after_event=`（Bearer 仅 Authorization header；任意已认证主体可读；Host/Origin 同 REST）。cursor 优先级 `Last-Event-ID`（数字）> `after_event` > 无 cursor（**live-only**，不回放历史）；显式 0 回放全部保留。每帧 `id: <seq>\nevent: worker_event\ndata: <事件 JSON>\n\n`；心跳注释 `: heartbeat\n\n`（`--sse-heartbeat-ms`，默认 15000）；容量 `--sse-max-connections`（默认 64，超出 503 `too_many_sse_connections` + Retry-After）；慢客户端缓冲 >1MiB 断开，由 Last-Event-ID 续传；断线自动清理订阅。
- resync（cursor 连续性，不依赖“保留集是连续后缀”的假设）：cursor=0 不回 resync（显式回放）；cursor=last 表示已到最新（不回）；cursor>last → resync；否则查 `MIN(event_seq) WHERE event_seq > cursor`（当前保留的最小后续事件）：不存在或 ≠ cursor+1 → 先发 `event: resync_required\ndata: {"oldest_event": <number|null>}`（无 id 行），该流不再回放保留事件、只推实时；客户端应 REST 补齐/重建。这样 TTL 跨重启变化产生的中间空洞也能被发现。SSE 与 REST 使用同一判定。

### 1.4 Bus：死信队列

- `POST /v1/messages`：`kind` 为合法 ID 字符串但不属于 v1 已知 kind（command/status/result）时不再 400，而是写入 `dead_letters` 并返回 **202** `{dead_letter:{dead_letter_id,id,conversation,thread,from,kind,payload,correlation_id,reason:'unknown_kind',created_at,replayed_at,received_at}}`；不占 message seq、不写 messages、不 wake。human 与 agent 的未知 kind 都进入死信（仍过字段校验和 DLP）。已知但不允许的 kind 仍 403 `forbidden_kind`；非字符串/非法/超长仍 400 `invalid_kind`。幂等按 `(conversation,id)`+principal/kind/thread/payload/correlation；任一不同或与既有 message 同 id → 409 `id_conflict`。
- 死信与消息共享 `(conversation,id)` 命名空间且**双向**：先有死信再用同 id 发已知 kind → 409 `id_conflict`（反之亦然；并发也只有一方成功）；唯一豁免是 `POST /v1/dead-letters/{id}/replay` 自身。replay 成功后死信行仍保留其 id（`replayed_at` 非空），普通 POST 同 id 仍 409，重复 replay 返回同一信封。
- `GET /v1/dead-letters?after=&limit=`（任何已认证主体）→ `{items, next}`，按 `dead_letter_id` 升序。
- `POST /v1/dead-letters/{dead_letter_id}/replay`（仅 human；agent→403 `forbidden_role`）：kind 仍未知→409 `kind_not_replayable`；成功时保留原发送者并按原发送者的 kind 权限走正常消息写入（新 seq、幂等、wake、audit），标记 `replayed_at`；重复 replay 返回同一信封，无新副作用。在 S2 的静态 kind 集合下，API 产生的未知 kind 都不可成功 replay（成功路径由 fixture 测试覆盖）。

### 1.5 Bus：审计哈希

- `audit_log.payload_hash = SHA-256 hex(UTF-8 规范存储的 payload_json)`（消息为 `{"text":...}`，事件为 key-sorted canonical JSON）；`message.created`、`worker_event.created`、`dead_letter.received`、`dead_letter.replayed` 带 hash；旧行 NULL；日志/错误/审计仍不含正文/token。未加盐、非 HMAC（已知限制）。

### 1.6 fork：`localsession.threadContext`

- `messageId(trigger)`：`trigger.channel.address.message_id`，回退 `trigger.meta.messageId`。
- `read(commands, trigger, part, cursor, config)` 走 Bus REST（Bearer、15s 超时、不记录 token）：
  - `thread`：`GET .../messages?after_seq=<cur>&limit=50&thread=<thread>`，按 seq 升序，归一化 `{id, from: from.id, at, text, bot?:true}`（agent 消息 `bot:true`，human 不标）；`next` 为不透明游标 `seq:<lastSeq>`（仅当本页满 50 且仍有更多时给出）；无消息→`status:'empty'`。
  - `root`：该 thread 首条消息（单条，`status:'available'`；不存在→`not_found`）。
  - `parent`：同一 thread 中触发消息的上一条（Bus 无 reply_to；按 id 或 `trigger.meta.seq` 定位；触发是 root→`no_parent`；扫描超过 10×50 条→`truncated`）。
  - `body` 含 `{status, conversation, thread, message_id, part, filter}` 等诊断字段；401/网络/超时抛出不泄露 token 的错误；非法 cursor 报 `Unknown Local Session Bus thread cursor`。`images`/`image` 未实现（Bus 无图片）。
- v1 Bus 兼容：带 `thread=` 的请求若 HTTP 400（旧 Bus `invalid_query`），回退为抓 conversation 分页并在本地过滤（`filter:'conversation'`，最多 10 页）。

### 1.7 fork：首轮游标策略

- 新配置 `initialCursor: 'latest' | 'all'`，默认 `latest`（只看新消息）；字段顺序在 conversations 之后、pollSeconds 之前。
- 无有效 KV 游标且 `latest`：先 `GET .../messages?after_seq=0&limit=1` 取 `head_seq`，把它写入现有 KV 游标作为基线（不把基线页映射/接收），之后从基线补齐新消息；空会话也写 0。`all` 与 S1 相同从 0 重放。已有游标（含 0）总是从游标补齐，不看 initialCursor。
- 旧 Bus 无 `head_seq`：不猜测 head、回退 `after_seq=0` 并在健康 ready detail 记录说明（非静默）。

### 1.8 fork：已验证 `delivery` 的持久化与 result 文案

- `Assignment.report` 新增可选 `delivery?: {branch, commit, base_branch?, base_commit?}`（core/model.ts）。仅 `state='ready'` 且宿主只读 Git 验证通过后保存；progress/blocked 等即使带 delivery 也忽略。commit/base_commit 小写完整 SHA；`base_branch` 省略时由 Runtime 用配置的 baseBranch 补齐；`base_commit` 仅在报告提供时保存。GitHub 报告无此字段，旧 DB 兼容。
- 资源：`ticket/<id>/result` 的 state/summary/at/delivery **必须同属 latest report**：仅当 latest report 自身有已验证 delivery（即 latest 为 ready）时返回结构化 JSON `{ticket_id,assignment_id,state,summary,at,delivery:{branch,commit,short_commit,base_branch,base_commit,verified:true}}`；latest report 是 progress/blocked/dropped 等无 delivery 时只返回该 report 的纯 summary 文本（不会把更早 assignment 的 delivery 拼到新报告上）。`ticket/<id>` 顶层有 `delivery`（最后一次已验证交付，历史归属）与 sibling `delivery_assignment_id`；`ticket/<id>/assignments` 每项只带自身 report 的 delivery；`ticket/<id>/report/<assignmentId>` 仅该 assignment 自身 report 有 delivery 时为结构化 JSON。数据来自持久化的 `assignment.report.delivery`，重启同一 stateDir 后可读。
- 通知：`reportRelay` 的 worker_report 在 localgit ready 时带 `delivery` 视图（GitHub 无此字段）；`resultRelay(...)` 可带 delivery。
- **result 文案保证**：localgit 下 `orchestrator_reply purpose='result'`、该 ticket 有已验证 delivery 且**目标渠道不是 Feishu** 时（含 `localsession` Local Session Bus 与其他非 IM 渠道），宿主**始终**在原文后追加：

  ```
  \n\nLocal delivery: branch <branch>, commit <short_commit> (not yet merged into <base_branch>).
  ```

  `short_commit` 为 7 位。原文已含交付事实时也会追加一次（确定性）。其他 purpose、GitHub 回复、无 delivery 的 localgit result 原样。**Feishu 不追加**：Feishu 回复受 100-word IM 上限，宿主保留模型原文，交付事实由 `prompts/localgit/replies.md` 要求模型自述（否则合法的 88 词输入 + footer 会到 101 词而被 Outbox 拒绝）。最终文本同时用于 Outbox reply（确定性 ID 基于最终文本）与 Bus result 内容；`prompts/localgit/replies.md` 已按“非 Feishu 加 footer / Feishu 需自述”更新。

## 2. 变更文件

- `local-session-bus/src/{store,server,cli,config}.mjs`、`local-session-bus/{README.md,package.json}`、`local-session-bus/test/{helpers,cli,http,ws,v2,sse}.mjs`
- `src/sources/localsession.ts`、`tests/localsession.spec.ts`
- `src/core/model.ts`、`src/core/assignments.ts`、`src/app/tools/executor.ts`、`src/app/tools/main.ts`、`src/app/resources.ts`、`src/app/notices.ts`、`src/app/runtime.ts`、`prompts/localgit/replies.md`
- `tests/tools.spec.ts`、`tests/localgit-e2e.spec.ts`
- 文档：本文、ADR-04 §11、S1 scope §7.4、README 链接

## 3. 验收结果（本机 Windows，Node v26.12.1 / pnpm 11.7.0）

| 命令 | 结果 |
|---|---|
| `pnpm check`（lead 在复核修复后独立复跑） | **通过（exit 0）**：typecheck；test **61 passed + 1 skipped files（62）**，**1248 passed / 17 skipped（1265）**，约 115s；build 通过 |
| `pnpm --dir local-session-bus check` | **通过**：build 13 文件语法检查；**55 passed / 1 skipped / 0 fail（56 tests）**，约 24s |
| 专项 | `localsession.spec.ts` 26 passed；`tools.spec.ts` 30 passed；`localgit-e2e.spec.ts` 4 passed（含 delivery 持久化/重启/footer 断言） |

17 个 skipped 仍是显式 POSIX-only（service-script 15、POSIX askpass 1、store mode 1）；Bus 的 1 个 skip 是 POSIX principals 权限位测试。测试全部为真实 Bus 子进程、真实 HTTP/SSE/WS、真实普通本地 Git 仓库/工作树/Runtime/Engine/Store/Outbox；未运行真实模型/真实 DSH 进程 smoke。

### 3.1 独立复核与修复

只读复核（对照原计划/ADR/README + 真实进程探针）发现 2 个 P1 + 6 个 P2，已全部修复并复验：

- P1 REST events 无法检测 retention gap → `last_event` + `resync_required`，判定与 SSE 共用 cursor 连续性规则。
- P1 死信→同 id 已知消息可被接受 → 事务内双向检查，replay 唯一豁免。
- P2 全局 `oldest_event` 假设导致 TTL 跨重启中间空洞被漏判 → 改为“保留的最小 `event_seq > cursor` 是否等于 cursor+1”的连续性判定；SSE 与 REST 一致。
- P2 localgit result footer 使 Feishu 88 词回复超 100 词上限 → footer 只用于非 Feishu 目标渠道，Feishu 由 prompts 要求自述；Bus result footer 保持。
- P2 ticket result 混搭 latest report 与旧 delivery → result 同属 latest report；顶层 `delivery` 增加 `delivery_assignment_id` 归属。
- P2 threadContext 忽略调用方 AbortSignal → 整次 read 使用调用方 signal + 总超时（30s），每请求 15s；分页间检查；abort 快速、安全报错。
- P2 v1 回退 root 截断误报 not_found / ghost thread parent 误报 no_parent → 分别返回 `truncated` / `not_found`。
- P2 README `PRAGMA user_version` 旧值 → 修正为 2 并清理残留。

## 4. S2 已知限制与未做项

- **Bus S2 未做**：审批表/审批 API、WS 双向控制、订阅/租约/ack、自动重投/死信过期、备份恢复脚本、`/metrics`、限流、HMAC 审计链、token 轮换/ACL、浏览器鉴权、每 conversation ACL（任何已认证主体可读所有会话）、加密。S2 未新增 410；死信无 TTL；worker events TTL 过期即丢失幂等记录（同 id 重发视为新事件）。`resync_required`/连续性判定是全局 `event_seq`（与 conversation/thread 过滤无关，过滤流也可能因全局空洞 resync）；SSE 的 resync 帧 data 仍只有 `oldest_event`。
- **审计 hash 是未加盐 SHA-256**，低熵正文可离线猜测；不是防篡改链。
- **Worker 事件生产者尚未接入 fork**：Bus 提供 REST/SSE 接口，但 DSH Worker 的 `thinking/tool_call/tool_result/...` 事件还没有从 Worker Session 转发到 Bus 的插件/桥（S3）。
- `threadContext.parent` 是同一 Bus thread 的上一条消息（信封无 reply_to）；root/parent 只返回单条不分页；`thread` 每页最多 50、游标 `seq:<n>`；旧 Bus v1 兼容仅在 stub 与回退路径覆盖。
- `initialCursor` 默认 `latest` 会跳过启动前已有历史（显式 `all` 才重放）；旧 Bus 无 `head_seq` 时回退重放并在健康 detail 记录。
- `delivery.base_commit` 仅当 Worker 报告提供时持久化（省略时资源显示 null；验证仍用 merge-base 检查）；非 Feishu 渠道 footer 始终追加（即使原文已含交付信息），Feishu 不追加且交付文案依赖 prompt 自述；`reportRelay` 新增 delivery 字段可能影响既有通知消费者——测试已覆盖 GitHub 默认不变；`ticket/<id>` 顶层 `delivery` 是历史归属（配 `delivery_assignment_id`），`ticket/<id>/result` 只反映 latest report。
- 未做真实模型/真实 DSH 进程 smoke；未做压测（P95≤200ms 指标）、备份恢复演练、审批重启恢复测试。
- 后续计划：S3（Worker 事件桥与 WS 控制）、S4（审批队列与宿主强制点）、S5（CLI/TUI、Web 控制台、备份/指标/运维、安全报告）。
