# Local Session Bus S3 验收：审批队列、Worker 事件桥、CLI 与轻量 Web 控制台

- **状态**：已实现并验证（2026-12-19）
- **前置**：[ADR-04](adr/ADR-04-localgit-provider.md) §11、[S2 验收](local-session-bus-s2-acceptance.md)、[Local Session Bus README](../local-session-bus/README.md)（API 权威）
- **范围**：Bus 审批队列（schema v3）、Worker 活动事件生产者桥（fork → Bus `POST /v1/worker-events` → SSE）、Worker 协作式审批工具、`busctl` CLI、轻量 Web 控制台、会话列表 API。

## 1. Bus：审批队列（schema v3）

- **迁移**：`SCHEMA_VERSION = 3`，新增 `approvals` 表与索引；fresh 0→1→2→3；真实 v1/v2 库原地无损升到 3；`user_version > 3` 仍拒绝。
- **数据**：`approval_no`（AUTOINCREMENT，队列/游标）、`id`（`ap_<uuid>` 或客户端提供）、conversation、thread、requester(agent)、summary、action(object|null)、correlation_id、status（pending/approved/rejected/expired/cancelled）、version（CAS）、expires_at、created_at、updated_at、decided_at/by、decision_note、cancelled_at/by、cancel_reason。公开对象加 `schema_version:1` 与 `requester:{type:'agent',id}`。
- **REST**（Bearer 必需；Host/Origin 规则同其余接口；审批 id 为独立命名空间，不占 message/event 号，不触发 WS wake/SSE）：
  - `POST /v1/approvals`（**仅 agent**；human→403 `forbidden_role`）：body `{id?, conversation, thread, summary, action?, correlation_id?, ttl_seconds?}`（可选 `schema_version:1`）；thread 必须已存在（404）；summary 1..1000；action 为 JSON object，canonical ≤16384 bytes（413 `approval_payload_too_large`）；DLP 扫 summary/action/ids（422 不落库）；ttl_seconds 正整数且 ≤ max；缺省用 `--approval-default-ttl-ms`（默认 86400000，最小 100）；返回 200 pending 对象（version 0）。同 requester+id+内容幂等返回**当前状态**（忽略 ttl_seconds 差异；不重置 pending、不延长 expires_at、不新增审计）；不同内容/requester→409 `approval_id_conflict`。
  - `GET /v1/approvals?status=&conversation=&thread=&after=&limit=`（任意已认证主体）：先 lazy expire；按 `approval_no` 升序；`after` 为 approval_no 游标，limit 默认 50 max 200；返回 `{items,next}`。
  - `GET /v1/approvals/{id}`（任意主体；lazy expire）；404 `approval_not_found`。
  - `POST /v1/approvals/{id}/decide`（**仅 human**；agent→403 `forbidden_role`）：body `{decision:'approved'|'rejected', note?}`；事务内 lazy expire；pending→置终态（decided_at/by=human、decision_note、version+1、审计 `approval.decided`）；同 human 同 decision 同 note 重复→200 幂等；到期→409 `approval_expired`（到期转移已提交）；其它终态/不同决定/不同 human→409 `approval_not_pending`。终态不可复活。
  - `POST /v1/approvals/{id}/cancel`（任意 human 或该审批 requester agent；其他 agent→403 `forbidden_role`）：body 可省略或 `{reason?}`；pending→cancelled（version+1、审计 `approval.cancelled`）；同 actor 重复 cancel→200 幂等；其他非 pending→409 `approval_not_pending`。
- **过期**：绝对 `expires_at`（UTC ISO）；所有读取/decide/cancel 前在同一 `BEGIN IMMEDIATE` 事务内 lazy expire（version-CAS，重复不重复审计）；后台 sweep `--approval-sweep-ms`（默认 1000，0 关闭；unref、close 清理）；expired 不可 decide（409 `approval_expired`）。
- **审计**：`approval.requested`/`approval.decided`/`approval.cancelled`/`approval.expired`，带 payload_hash（规范化 summary+action / decision+note / reason；expired 为 NULL）；仅元数据、无正文；日志新增审批字段仅 id/no/status/version 等。
- **CLI 参数**：`--approval-default-ttl-ms`、`--approval-max-ttl-ms`（默认 604800000，且不得小于 default）、`--approval-sweep-ms`（0..86400000）。
- 未做（S3 范围外）：审批提醒/通知推送（WS/SSE；消费方轮询）、多审批人/quorum/委托、修改已决审批、保留/清理策略、每 conversation ACL（任何已认证主体可读；任何 human 可 decide/cancel）。

## 2. fork：Worker 活动事件桥（SSE 生产者）

- 新增 `src/app/worker-events.ts`（`WorkerEvents`）：仅当 **localgit provider + localsession Source 启用且配置了有效 busUrl + tokenFile（绝对路径）** 时构造并安装；GitHub/Feishu/未配置时零网络调用。
- 监听 `ctx.on('session/event')`，按 `ticketOfSession` 等识别 Worker Session（排除 orchestrator 主 Session 与 subagent），从 ticket 的 localsession 渠道地址取 conversation/thread，`correlation_id = ticket.id`。事件映射（按真实 DSH v4 session event 类型验证）：

| DSH 事件 | Bus type | payload |
|---|---|---|
| `assistant/message` reasoning block | `thinking` | `{text}`（截断） |
| `assistant/message` tool-call block | `tool_call` | `{name,id,input}`（input 截断） |
| `tool/result` | `tool_result` | `{name: toolCallId, text}`（截断） |
| `turn/start` | `status` | `{phase:'turn_start',turn}` |
| `step/start` | `status` | `{phase:'step_start',turn,step}` |
| `turn/end`（非 error） | `done` | `{turn,kind}` |
| `turn/end`（error） | `error` | `{message,turn}` |

- payload ≤4096 UTF-8 bytes（二分截断 + `…[truncated]`）；稳定幂等 id = `key('worker-event', sessionId, seq, type)`（一个 assistant/message 多个 block 各自成事件）。
- 可靠性：fire-and-forget，有界队列 256（满丢最旧并计数），5s 超时；非 2xx（含 422 DLP）丢弃不重试；Bus 不可用不影响 Worker；Runtime dispose 清队列/定时器。`GET /v1/conversations/{id}/events` 与 SSE `/v1/events` 可见。幂等 id 用 DSH 持久 `event.seq`（跨 Runtime 重启稳定；同一事件多 block 追加子索引）；200 计 sent，409 计 conflicted（不当成功），其他 dropped。
- 限制：未加 `workerEvents` 开关（localgit+localsession 默认开启）；未自动测试 DLP 422（实现按非 200 丢弃）；事件为 TTL 1h 临时活动，不保证持久补投。

## 3. fork：Worker 协作式审批工具

- 新增 `src/app/approvals.ts`（Bus 审批客户端）：仅 localgit + 启用且配置有效 localsession 时 `available()`；读 busUrl/tokenFile、Bearer、超时；安全错误不含 token。
- 仅 **Worker**（executorTools）且 client 可用时追加：
  - `orchestrator_request_approval(summary, action?, ttl_seconds?)` → `POST /v1/approvals`（ticket 的 localsession conversation/thread，correlation_id=ticket.id）；返回 `{approval_id,status:'pending',expires_at}`。summary 1..1000；action JSON object canonical ≤8192 bytes；Bus 错误（网络/DLP/4xx）成为清晰 tool error。
  - `orchestrator_check_approval(approval_id, wait_seconds?)` → `GET /v1/approvals/{id}`；校验返回 `correlation_id === ticket.id`；pending 且 wait_seconds>0 时每 500ms 轮询至终态或最多 30s（受 tool signal / Runtime lifetime / dispose 取消）；返回 `{approval_id,status,expires_at,decided_by?,decision_note?,reason?}`。
- **语义：协作式人工确认，不是硬审批安全边界**：宿主不会拦截未请求审批的工具调用，审批也不扩大范围/不替代 Policy/不完成 ticket；approved 后可继续，rejected/expired/cancelled 必须停止该动作并按 blocked/dropped 报告。`prompts/localgit/work.md` 已增加说明；GitHub 工具/提示不变。
- 限制：不提供 cancel 工具；工具在 Worker Session 创建时注册（之后启用 localsession 不会热添加）；纯协作式、无强制门禁。
- **S6 后续（2026-12-19）**：新增 opt-in 的 DSH 硬审批（localsession config `approvalMode:'ask'`，默认 `off`）——经 DSH `tools/pre-execute` ask → `approval/request` answerer → Bus 审批，Worker（含子代理）除 `orchestrator_*` 外的工具都会被宿主阻塞到人工决定；每次请求 fresh `hr_<uuid>` 审批、参数有界预览、abort 时取消 Bus pending。详见 [最终验收 §7](local-session-bus-final-acceptance.md) 与 [ADR-04 §14](adr/ADR-04-localgit-provider.md)。协作式工具仍保留（用于非强制确认）。

## 4. `busctl` CLI 与轻量 Web 控制台

- **会话列表 API**：`GET /v1/conversations?limit=&after=`（Bearer；/v1/conversations 若实现为任意主体）→ `{items:[{id,created_at,message_count,last_seq,last_message_at}],next}`；按 `id DESC`（新→旧），`after` 为 id 游标，limit 默认 50 max 200。
- **`local-session-bus/bin/busctl.mjs`**（纯 Node ESM，无新依赖）：全局 `--url` / `--token` / `--token-file`（+ env `LOCAL_SESSION_BUS_URL` / `LOCAL_SESSION_BUS_TOKEN` / `LOCAL_SESSION_BUS_TOKEN_FILE`）。子命令：`status`、`send`（`--text -` 读 stdin；`--thread/--kind/--id/--correlation`）、`tail`（`--after-seq`、`--follow` 轮询）、`events`（`--after-event`、`--follow` SSE）、`conversations`、`approvals list|show|decide|cancel`、`dead-letters list|replay`。输出 JSON；退出码 0 成功 / 1 HTTP 或网络错误 / 2 用法错误；错误仅安全 code/message（不回显 token/body）。
- **Web 控制台**：`GET /console`（HTML 壳）与 `GET /console/app.js`（同一 server 内联常量、无外部文件/第三方资源）。`GET /console` 不要求 Bearer（静态壳，无数据），但 Host/Origin 校验沿用；CSP `default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`。输入 token 仅存 `sessionStorage`（不进 URL/localStorage）；调用同源 REST 加载会话/消息、发送 command、待审批批准/拒绝/取消、死信列表/replay、worker 事件；所有动态内容 `textContent` 渲染（防 XSS）。不暴露 WS/worker-event POST/approval POST 表单（诊断/审批工具，不是完整聊天客户端）。
- 限制：无 TLS（仅 loopback）；浏览器控制台非通用 IM；无独立 TUI（CLI 即终端客户端）。

## 5. 验收结果（本机 Windows，Node v26.12.1 / pnpm 11.7.0）

| 命令 | 结果 |
|---|---|
| `pnpm check`（lead 在复核修复后独立复跑） | **通过（exit 0）**：typecheck；test **62 passed + 1 skipped files（63）**，**1260 passed / 17 skipped（1277）**，约 115s；build 通过 |
| `pnpm --dir local-session-bus check` | **通过**：build 22 ESM files 语法检查；**131 passed / 1 skipped / 0 fail（132 tests，含 S4 WS 控制 / S5 运维与收件箱）**，约 75s |
| 专项 | `worker-events.spec.ts` 10 passed；`tools.spec.ts` 32 passed（含审批工具用例）；`clients.test.mjs` 35 passed；`approvals.test.mjs` 11 passed；`localsession.spec.ts` 26 passed |

17 个 skipped 仍为显式 POSIX-only（service-script 15、askpass 1、store mode 1）；Bus 1 个 skip 为 POSIX 权限位测试。新增测试包含真实 Bus 子进程（审批/CLI/SSE 跟随）、stub HTTP 审批服务（审批工具/worker events 失败路径）、真实 Runtime fixture（localgit+localsession）。未运行真实模型/真实 DSH 进程 smoke。

### 5.1 独立复核与修复

只读复核（对照原计划/README + 真实探针）无 P0，发现 2 个 P1 + 7 个 P2，均已修复并复验：

- P1 `busctl tail --after-seq` / `events --after-event` 读错 parseArgs 键被静默忽略 → 改读带连字符键并校验；lead 补非零游标回归测试。
- P1 WorkerEvents 的 seq 仅内存、重启后复用旧 id → 409 被当成功丢事件 → 改用 DSH 持久 `event.seq`（多 block 子索引），409 计 `conflicted`；跨两个 Runtime 实例真实 Bus 测试。
- P2 队列 in-flight 条目被后续 shift 移走/漏计 → 先出队到 in-flight，只丢待发项并计数；测试。
- P2 审批工具按 Runtime 全局注册（Feishu ticket 也拿到必错工具）→ 仅当 ticket.channels 含 `localsession` 时加入；测试 + prompt 更新。
- P2 `POST /v1/approvals` 幂等重放不做 lazy expire → 查询前 `expireDueApprovals`；测试返回 expired。
- P2 审批请求无稳定 id、超时重试重复 pending → 客户端由 ticket+summary+canonical action 派生 `ar_<sha256>`，重复调用/超时重试同一条 pending；测试。
- P2 busctl events 轮询 / console 不消费 `resync_required` → busctl stderr 警告、console 用 textContent 显示并跳到 last_event；测试。
- P2 `GET /v1/conversations` 的 `after` 未校验且原样进日志/回显 → `ID_PATTERN`+DLP 校验 `invalid_after`，日志只记 `after_validated`；测试。
- P2 README 旧描述/缺 token 警告 → busctl 单次 stderr 警告（不含值）；README 更新 console/schema v3 等。

## 6. 已知限制与后续

- 审批：无通知推送（轮询）；无多审批人/quorum/委托；无撤销已决；无审批过期后的自动 Worker 恢复（Worker 需自行 check/报告）；**不是硬审批**（未接入 DSH tools/pre-execute ask / approval answerer 强制点）。
- Worker 事件：仅 Worker Session 活动；无常驻重试（TTL 临时活动）；未做 DLP 422 自动化测试；无 UI 开关；不保证同 ticket 重放后的跨进程补投。
- 客户端：busctl 的 `tail --follow` 用轮询；Web 控制台无 TLS/无多用户；无 TUI 专用 UI。busctl 的 `--token`/env 值有安全 stderr 提示；`tail --after-seq`/`events --after-event` 支持非零游标与 `resync_required` 警告。
- 运维（S5 已完成，见 [运维手册](local-session-bus-operations.md)）：`GET /metrics`（Bearer；Prometheus 文本、低基数、无正文）、`bin/bus-backup.mjs backup/verify/restore`（在线一致性备份、校验、恢复；真实 Bus 演练）、故障排查手册已补。仍未做：限流、HMAC 审计链、token 轮换/ACL、浏览器 cookie 会话、CI 配置、压测与安全报告、真实模型验收。
- 下一步（S4/S5 剩余）：WS 双向控制、文件收件箱、硬审批评估、安全/压测报告与最终验收清单。
