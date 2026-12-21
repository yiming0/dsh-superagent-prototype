# Local Session Bus 最终验收记录（S1–S5 实现现状）

- **日期**：2026-12-19
- **依据**：原始计划 `deepseek_markdown_20261216_bc5de4.md`（§10 工作包、§11 验收清单、§14 最终交付物）、[ADR-04](adr/ADR-04-localgit-provider.md)、[S1 范围](local-session-bus-s1-scope.md)、[S2 验收](local-session-bus-s2-acceptance.md)、[S3 验收](local-session-bus-s3-acceptance.md)、[运维手册](local-session-bus-operations.md)、[性能报告](local-session-bus-performance-report.md)、[安全报告](local-session-bus-security-report.md)、[Bus README](../local-session-bus/README.md)（协议权威）。
- **性质**：本文件是验收清单执行记录；不是第三方认证，也不把自动化/脚本化 DSH host 的结果当作真实模型验收。

## 1. 总体结果

从 S1 的“无 GitHub 最小闭环”出发，S2–S5 已补齐：协议 v1（schema v3 + `schema_migrations` 账本 + 信封 `schema_version:1`）、线程历史/head、SSE Worker 活动事件流、死信队列、审计哈希、`threadContext`、首轮游标、已验证 `delivery` 持久化与 result 文案、审批队列（schema v3）、Worker 活动事件生产桥、协作式审批工具、`busctl` CLI、轻量 Web 控制台、会话列表、`/metrics`、在线备份/校验/恢复、WS 双向控制与文件收件箱适配器。**S6 增加 opt-in 的 DSH 硬审批**：`localsession` config `approvalMode: 'ask'`（默认 `off`）启用后，Worker（含其子代理）除 `orchestrator_*` 外的工具在 `tools/pre-execute` 返回 `ask`，DSH 管道阻塞到 Bus 审批被人工决定；每次请求使用全新 Bus 审批 id（一次性 grant 不可复用）、审批摘要含工具参数有界脱敏预览、取消/关闭时 best-effort 取消 pending、Settings 启用 localSession 时无需重启即生效。

**最终自动化验证（lead 在最后一轮修改后独立复跑）**：

| 命令 | 结果 |
|---|---|
| `pnpm check`（仓库根；Windows / Node v26.12.1 / pnpm 11.7.0） | **exit 0**：typecheck 通过；test **63 passed + 1 skipped files（64）**，**1270 passed / 17 skipped（1287）**，约 244s（S8 后机器负载较高）；build 通过 |
| `pnpm --dir local-session-bus check`（S7 后独立复跑） | **exit 0**：build 23 ESM files 语法检查通过；**137 tests / 136 passed / 1 skipped / 0 fail**，约 59s |
| 性能基线 | POST→WS wake **P95 6.2 ms**、mean 4.2 ms（300 条）；8 并发客户端 × 25 条零失败、约 266 msg/s；详见性能报告 |
| skip 说明 | 根仓库 17 skipped / Bus 1 skipped 全是显式 POSIX-only（service-script 15、askpass 1、store mode 1；Bus POSIX principals 权限警告），未计为通过 |

独立复核共四轮（S1 复核、S2、S3、S6）：发现的问题（S1：1 P1「零交付可 ready」+ 5 P2；S2：2 P1「REST events gap 不可检测、死信→消息 id 命名空间单向」+ 6 P2；S3：2 P1「busctl 游标参数被忽略、WorkerEvents 跨重启 id 冲突」+ 7 P2；S6 硬审批：4 P1「子代理绕过、allowed-once 可复用、审批缺参数预览、运行时启用 fail-open」+ 3 P2「取消未清理 Bus pending、同进程重启未重新 apply policy、shutdown 窗口 fail-open」）均已修复并复核（S6 修复经针对性复验，见 §7）。S1 复核另修复了审批早期设计、锁竞态、Git 环境继承等问题。

## 2. 原计划 §14 最终交付物对照

| 原计划交付物 | 现状 | 证据 |
|---|---|---|
| 架构决策记录与消息 Schema v1 | ✅ | [ADR-04](adr/ADR-04-localgit-provider.md)（含 Windows portability §9、S2 §11、S3 §12）；消息信封 v1（`schema_version:1`）与全部 API 契约在 [README](../local-session-bus/README.md)；DB schema 已演进到 v3（迁移账本）。 |
| SQLite WAL 存储层、迁移与备份恢复脚本 | ✅ | `schema_migrations` 1→2→3 原地无损迁移（真实 v1/v2 fixture 测试）；`bin/bus-backup.mjs backup|verify|restore`；`docs/local-session-bus-operations.md` 备份恢复演练。 |
| REST/WebSocket/SSE/文件收件箱/CLI 实现与协议文档 | ✅ | REST（messages/worker-events/events/dead-letters/approvals/conversations/metrics）；WS：wake + 客户端 `send_message`/`approval_response`/`cancel_approval`（`no cancel_task`）；SSE `/v1/events`（Last-Event-ID、TTL、resync）；文件收件箱 `bin/bus-inbox.mjs`（in/done/failed/out + 游标）；`bin/busctl.mjs` CLI。文档见 README 各章 + 运维手册。 |
| fork 内 `src/sources/localsession.ts` 与插件注册 | ✅ | S1 已实现；S2 补 `threadContext`、`initialCursor`；构建入口/exports/patch/示例 profile 齐备（`tests/bundle-patch.spec.ts` 等）。 |
| Super-Agent Source/Sink 集成插件与端到端测试 | ✅（自动化 + 真实环境） | `tests/localgit-e2e.spec.ts`（真实 Bus 子进程 + 真实本地 Git 仓库/worktree/commit + 真实 Runtime/Engine/Store/Source/Outbox，4 条 E2E）；`tests/localsession.spec.ts`、`tests/worker-events.spec.ts`、`tests/tools.spec.ts`。**S8 已补真实模型 + 真实 DSH 0.3.0-rc.4 端到端验收，见 [真实环境验收](local-session-bus-real-environment-acceptance.md)。** |
| 审批队列、流式事件与恢复测试报告 | ⚠️ 部分 | 审批队列完整（REST + WS + CLI/console + Worker 工具）；**S6 硬审批已实现（opt-in `approvalMode:'ask'`，DSH tools/pre-execute ask → approval/request answerer → Bus 审批；见 §7）**；流式事件 = Worker 活动 SSE + Worker 桥（真实 Bus 测试）；恢复测试可在各验收文档/测试清单核对。**无独立“恢复测试报告”文件**；**审批通知已做（S7 WS approval 帧）；无多审批人/quorum**。 |
| 安全测试报告、压测报告、运维手册、故障排查指南 | ✅（报告形式） | [安全报告](local-session-bus-security-report.md)、[性能报告](local-session-bus-performance-report.md)、[运维手册](local-session-bus-operations.md)（含故障排查表、安全、备份恢复演练、指标）。安全报告为控制/测试证据整理，非渗透测试。 |
| CLI/TUI 与轻量 Web 控制台 | ✅（CLI + Web；无独立 TUI） | `bin/busctl.mjs` 即终端客户端（status/send/tail/events/conversations/approvals/dead-letters）；`/console` + `/console/app.js` 轻量诊断/审批页（token 存 sessionStorage、textContent、CSP）。未做独立全屏 TUI。 |
| 验收清单执行记录 | ✅ | 本文件 §3。 |
| fork 整合 ADR 与配置说明 | ✅ | ADR-04（localgit/Windows/S1–S3 记录）、`docs/006-deployment.md` Native Windows、`examples/profile.localgit.cordis.patch.yml`、README 的 localsession/审批/Worker 事件配置说明与 `docs/local-session-bus-operations.md`。 |

## 3. 原计划 §11 验收清单逐项

**功能**

| 条目 | 状态 | 说明/证据 |
|---|---|---|
| 人类/脚本/CI 可通过 REST/WS/文件/CLI 发送消息 | ✅ | REST `POST /v1/messages`；WS `send_message`（真实 WS 测试）；文件 `bus-inbox`（真实文件系统测试）；`busctl send`（含 stdin）。 |
| Router 可消费 `command`；Worker 结果写回；thread 可聚合多 Worker 消息 | ✅（自动化） | S1 E2E happy path；threadContext/消息 thread 过滤/thread 聚合由 fork Thread 模型 + 既有测试覆盖；未见多 Worker 同 thread 的本地端到端专项测试。 |
| WebSocket 只推 ID-only wake；客户端可按游标拉取正文 | ✅ | 广播 4 字段 wake，无正文；断线后 REST after_seq 补齐测试；WS 控制响应只发请求连接。 |
| SSE 支持 `Last-Event-ID` 续传 | ✅ | 真实 Bus SSE 测试：回放/实时/续传/容量/TTL resync（含跨重启中间空洞）。 |
| 审批请求持久化，重启可恢复，超时可重通知 | ✅（无到期前重复提醒） | 持久化/重启后决策/绝对过期 lazy+sweep 已测；**S6 硬审批（`approvalMode:'ask'`）把 Worker 工具调用阻塞到人工决定**（含子代理、参数预览、fresh grant、取消清理）；**S7 审批通知**：每次已提交 transition（requested/approved/rejected/cancelled/expired）向所有已认证 WS 连接广播 `{type:'approval', event, approval_id, approval_no, status, conversation, thread, version, updated_at}`（仅元数据、COMMIT 后一次；包含 lazy expire 与 sweep），`busctl approvals watch` 轮询变化。无到期前重复提醒、无多审批人/quorum。 |
| 未知 kind 进入死信；重复消息幂等 | ✅ | 202 死信 + 列表/replay；消息/事件/审批幂等与 409 冲突测试。 |
| fork 仓库中本地会话 Source 可注册、可构建、可运行 | ✅ | 构建/导出/插件注册测试；E2E 真实 Bus+Runtime；**S8 真实 DSH 0.3.0-rc.4 + 真实模型已验证**（DSH `tools.restrict`/`approval/request` 两个 0.3 兼容问题已修）。 |
| GitHub/飞书 Source 构建与测试不被破坏 | ✅ | 根 `pnpm check` 全量通过（GitHub/Feishu 精确断言保留；localgit 隔离）。 |

**安全**（详见安全报告）

| 条目 | 状态 |
|---|---|
| 未授权连接被拒绝；恶意 Origin 被拒绝 | ✅ 全端点/WS/SSE 测试 |
| 正文中凭证写入前被拒绝 | ✅ DLP 高置信度（消息/事件/死信/审批）；局限见安全报告 |
| 审计日志不含正文；Agent 不能自批 | ✅ body-free 日志/审计 + hash；审批 decide 仅 human、WS 同规则；S6 硬审批由 DSH `ctx.approval` 的 human answerer 经 Bus 审批决定，agent 无法自批（工具调用阻塞在 `approval/request`） |
| 默认仅监听 `127.0.0.1` | ✅ 强制；其他 host 启动失败 |

**可靠与性能**

| 条目 | 状态 |
|---|---|
| 多进程并发读写 SQLite WAL 无锁错误 | ⚠️ 按复核修订为**单写者 Bus 进程**（SQLite advisory lock 拒第二实例）；多个客户端/进程经 REST/WS 并发访问同一 Bus。基准 8 并发客户端零失败；未做多 Bus 共库（设计禁止）或直接 SQLite 多写者。 |
| 重启后消息、游标、审批、死信不丢 | ✅ Bus 重启/审批重启/消息与事件持久化测试；fork Runtime 重启 + KV 游标补齐 E2E；审批 pending 重启后可决策。 |
| localhost 唤醒 P95 ≤ 200ms；压测报告达标 | ✅ 实测 P95 6.2 ms（单次本机基准，报告已注明限制；非长稳/高负载/SLA）。 |
| 备份恢复演练通过 | ✅ 真实 Bus 运行中备份 → verify → restore → 启动恢复库验证消息/审批/审计/游标；运行中目标拒绝 restore；见备份测试与运维手册。 |

**集成与文档**

| 条目 | 状态 |
|---|---|
| Super-Agent Source/Sink 端到端闭环通过 | ✅ 自动化 E2E（4 条，含重启/幂等/反例）；✅ S8 真实环境验收（DSH 0.3.0-rc.4 + deepseek-flash + 真实 Bus/git；localgit+localsession+hard-approval 路径） |
| 部署、运维、协议、故障排查文档齐全 | ✅ README（协议/API/CLI/console/inbox）、运维手册、安全/性能报告、ADR-04、示例 profile |
| CLI/TUI 与轻量 Web 控制台可用 | ✅ CLI + Web；无独立 TUI（CLI 充当终端客户端） |
| fork 整合 ADR 与配置说明齐全 | ✅ ADR-04、docs/006 Native Windows、示例 profile、README |

## 4. 自动化验证覆盖亮点（代表性）

- **真实进程/真实 IO**：Bus 子进程 + 真实 HTTP/WS/SSE、真实 SQLite 文件、真实 CLI spawn、真实普通本地 Git 仓库/worktree/commit、真实本地文件系统（inbox）、真实 Runtime/Engine/Store/Outbox fixture。
- **E2E**：Bus command → localsession Source → Router accept → 本地 worktree/分支 → Worker 脚本提交 → `orchestrator_report ready(delivery)` → 宿主真实 git 校验 → Ticket completed → Outbox 经 SSE/REST 写回 Bus result（含 host footer）；还测了纯 REST 补齐/中断重试/重复/重启、Bus+Runtime 重启、ready 反例（缺/错 branch/commit/脏 worktree/错 base/零交付/空提交）。
- **幂等/竞态**：消息/事件/审批/死信幂等与冲突、并发 seq、审批 CAS 并发、Bus 单写者并发冷启动、WorkerEvents 队列 in-flight。
- **安全**：Host/Origin、Bearer（拒绝 query token）、角色矩阵、DLP 金丝雀（DB/-wal/-shm/audit/日志）、body-free 日志、审批权限、WS 控制限额、console CSP/textContent、after 游标校验。
- **硬审批（S6）**：`tests/hard-approvals.spec.ts` 9 tests（真实 Cordis waterfall + Runtime fixture + stub/真实 Bus）：off pass-through、Worker/子代理工具 ask、`orchestrator_*` 不拦、policy 在 preset 之后设 ask、approval 参数预览/摘要/action、fresh `hr_<uuid>` id（同 (tool,callId) 二次请求重新审批）、approved/rejected/expired/cancelled/错误映射（unavailable fail-closed）、abort/dispose 取消 Bus pending 与停止轮询、运行时 Settings 启用 localSession 后不重启即 gate 已存活 Worker、shutdown 窗口返回 cancel。
- **恢复**：schema v1→v3、v2→v3 真实迁移；重启持久化；备份/verify/restore。

## 5. 明确未完成 / 残余风险（接受为后续）

1. **硬审批为 opt-in 且有边界**：默认 `approvalMode:'off'`（localgit 下只挂 pass-through listener，不 `setPolicy`、不建审批、零网络）；`'ask'` 时对“有 localsession 渠道的 Worker ticket”及其子代理（沿 `parentSession` 回溯到仍在 `ctx.agents` 的 Worker，最多 8 跳）的所有非 `orchestrator_*` 工具 ask。未做真实 Desktop DSH 的端到端人工点击验证（真实 Cordis waterfall + fixture approval service + stub/真实 Bus 已测）；参数预览为统一 JSON 的有界脱敏摘要（≤1500 字符、敏感 key 脱敏，最终由 Bus DLP 422→unavailable fail-closed），可能截断、不覆盖非 arguments 信息；若父链断裂/父 agent 卸载则子代理不受 gate；父 Session 不是 Worker 的其他 agent 不拦。**审批推送通知/超时重通知/多审批人/quorum/委托/撤回未做**；协作式 `orchestrator_request_approval` 保留内容派生 id 的幂等语义（非硬边界，不执行工具）；硬审批每个新 `approval/request` 用 fresh `hr_<uuid>` id。
2. **真实模型 / 真实 DSH 进程 smoke 已由 S8 完成**（[真实环境验收](local-session-bus-real-environment-acceptance.md)）：DSH 0.3.0-rc.4 web profile + `deepseek-official/deepseek-flash` + 真实 Bus + 真实本地 Git，localgit + localsession + hard approval（9 次 Bus 审批）+ Worker 真实 `pwsh` prepare/写文件/commit + delivery 校验全链路。边界见该文 §4：审批经 `busctl` 的 human token 而非浏览器点击；仅单模型/单 ticket/单次；GitHub/Feishu/子代理审批在 0.3 未复验。S8 发现并修复：0.3 Windows `tools.restrict` 的 `bash`→`pwsh` 适配、`approval/request` waterfall `prepend` 顺序、`engines.dsh` 纳入 `^0.3.0-rc.4`。
3. **无独立 TUI**；CLI 为终端客户端。无浏览器 cookie 会话/CSRF 会话管理（Bearer 存 sessionStorage）。
4. **WS `cancel_task` 未实现**（返回 `unsupported_operation`）；没有 Bus 级任务取消/订阅/租约/ack/自动重投。
5. **多写者**不适用（单写者 Bus 设计）；无跨机/多用户/多租户。
6. **加固项未做**：TLS、每 conversation ACL、审批人 ACL、速率限制、HMAC/防篡改审计链、token 轮换/吊销、DPAPI/钥匙串 token 存储、备份加密/轮转/异地/PITR、retention/archive、HMAC 审计链、真实 Windows service 集成。
7. **CI 工作流已添加**（`.github/workflows/ci.yml`：windows-latest、Node 26.12.1、pnpm 11.7.0 → root `pnpm check` + `local-session-bus` check），但未在 GitHub Actions 上实际运行过；Linux/macOS POSIX 路径未在本机 Windows 复跑（17+1 skip 为 POSIX-only；分支逻辑保留但未在本环境验证），因此未添加 POSIX CI job。压测为单次本机基线；无长稳/慢盘/大 payload/多订阅者压测。
8. **旧债**：`SourceHost.repositoryKind` 类型可选为兼容旧 fixture；`accounts.provider` 为新增判别字段（旧字段保留为 null）；localgit prompt KV 键在 prompts.ts 派生；旧 GitHub stateDir orphan Source 卡片未过滤；localgit+Feishu 下如果 Feishu 在工具注册后才变为 syncable 不会热注册 `policy_sync`；Worker events 未加 `workerEvents` 开关（localgit+localsession 默认启用）。

## 6. 结论

在“单机 local-first、同一 OS 用户、loopback”的目标边界内，原计划的**功能主线**（无 GitHub 的 localgit 交付、Bus 消息/唤醒/SSE 活动事件、审批队列与 S6 硬审批门禁、S7 审批通知、CLI/Web 控制台、文件收件箱、备份/指标/运维）和**自动化验收 + S8 真实环境验收**已完成；安全与性能报告给出了证据和限制。距离“替代飞书/GitHub 作为长期稳定底座”的**最终**目标，剩余主要是：**浏览器 UI 人工点击审批、到期前重复提醒/多审批人、运维加固（TLS/ACL/限流/HMAC/token 管理）、CI 实际运行与长稳压测**。在这些完成前，应把它定位为“S1–S8 功能完整、自动化与真实环境验证通过的单机 local-first 原型”，而不是生产多用户安全网关。

## 7. S6：DSH 硬审批接入（2026-12-19）

依据运行中 DSH Desktop 的 `docs/subsystems/approval.zh.md`、`tools.zh.md`、`permission-presets.zh.md` 与安装包类型实现：

- **可选开关**：`localsession` Source config `approvalMode: 'off' | 'ask'`，默认 `off`（localgit 下安装 pass-through listener，但 `enabled()` 为 false → 不 `setPolicy`、不建审批、零网络）；`ask` 需要 localgit + localsession enabled + 合法 loopback busUrl + 绝对 tokenFile。
- **强制点**：`Sessions.ensure` 在 `ctx.permissionPresets.set(session,'danger-full-access')`（approval 默认 `never`）**之后**调用 `ctx.approval.setPolicy(agent,'ask')`；Runtime 注册 `tools/pre-execute` waterfall，对“有 localsession 渠道的 Worker ticket”的 agent（含 `parentSession` 回溯到的子代理）除 `orchestrator_*` 外的工具返回 `{kind:'ask', reason, displayReason}`，`preExecute` 也会幂等 `setPolicy(agent,'ask')`（覆盖运行中启用/旧 Worker）。Settings 保存 localsession source 后 `HardApprovals.refresh()` 安装/重新 apply live agents（无需重启）；`install()` 只在 localgit 时挂 listener。
- **应答者**：Runtime 注册 `approval/request` waterfall answerer（仅认领有 localsession 渠道的 Worker ticket 及子代理）。用 `Approvals` 客户端 `POST /v1/approvals`（conversation/thread 取 ticket 的 localsession 渠道，`correlation_id=ticket.id`，summary=`Worker tool approval: <tool> — <参数预览> (<reason>)`，action=`{tool, call_id, reason, arguments_preview}`，每个新请求的 id 为 `hr_<uuid>`）；500ms 轮询 GET 直到终态；`approved→'allowed-once'`、`rejected→'rejected'`、`expired/cancelled→'cancelled'`、Bus 错误/超时→`'unavailable'`（fail-closed）；`req.signal`/lifetime/stop abort → `'cancelled'` 并 best-effort `POST /v1/approvals/{id}/cancel` 清理 Bus pending；dispose 清理在途请求与 listener。
- **参数预览**：`tools/pre-execute` 的 `exec.arguments` 经有界脱敏预览（嵌套 key 敏感词 → `[redacted]`，字符串内凭据 pattern → `[redacted]`，每字符串 ≤400、对象 ≤24 key、数组 ≤12、深度 ≤4，总 ≤1500 字符带 `…[truncated]`），以 256 条/5 分钟 TTL 内存表在 pre-execute→answerer 间传递（一次性消费）；Bus DLP 仍扫描 summary/action（含 secret → 422 → `unavailable`）。console 审批卡展示 action JSON（textContent），`busctl approvals show` 输出完整 action。
- **shutdown 窗口**：`stopped/lifetime aborted` 时 qualifying Worker 的 pre-execute 返回 `{kind:'cancel'}`（不再 `next()` 放行）；`approval/request` 直接 `'cancelled'` 不建审批。
- **提示词**：`prompts/localgit/work.md` 说明启用后非 `orchestrator_*` 工具调用可能暂停等人工审批、不要重试/绕过、等待 tool result；rejected/expired/cancelled/unavailable 时按 blocked 报告。
- **测试**：`tests/hard-approvals.spec.ts` 9 tests；根 `pnpm check`：63 passed + 1 skipped files（64），**1270 passed / 17 skipped（1287）**，约 244s（S8 后机器负载较高）；Bus **132 tests / 131 passed / 1 skipped**（console action 预览改动后复跑）。
- **S6 复核与修复**：独立复核发现 4 P1（子代理绕过、allowed-once 复用、审批缺参数预览、运行时启用 fail-open）+ 3 P2（取消不清理 pending、同进程重启未重新 applyPolicy、shutdown 窗口放行）；已全部修复（见上）并做针对性复验。复验确认 4 P1 + 3 P2 均已实质关闭，另列 4 个低风险 P2：参数预览桥并发 key 冲突、POST 响应丢失时 orphan pending、approvalMode hint 旧文案、父链依赖 live registry；前三项已修（预览 key 加 toolName 并在消费时校验；请求前先生成候选 `hr_<uuid>`，失败时 best-effort cancel 该 id；hint 改为运行中即时生效），最后一项作为已知边界保留在 §5 与本节。
- **S6 已知边界（保留）**：`ticketFor` 的嵌套子代理回溯依赖 `ctx.agents` 中仍 live 的 parentSession 链（最多 8 跳）；父链断/中间父已卸载的少数组件、或真实 id 恰以 `worker-` 前缀而无对应 ticket 的子代理不被 gate。同一 `tool+callId` 重复 pre-execute 的预览取最后一次（设计如此）；POST 响应丢失时的 cancel 为 best-effort（404/网络错误被吞，无害）；预览为启发式脱敏/截断；真实 Desktop DSH 人工点击未验；协作式审批保留 content-derived id 语义。

## 8. S7：审批通知与 CI（2026-12-19）

- **Bus WS 审批广播**：新增 `type:'approval'` 服务端帧（与 `wake` 并列，非 response、无 request_id）：`{type:'approval', event:'requested'|'approved'|'rejected'|'cancelled'|'expired', approval_id, approval_no, status, conversation, thread, version, updated_at}`（精确 9 字段，无 summary/action/arguments_preview/note/reason/token）。每次已提交的 transition 向所有已认证 WS 连接广播一次；仅在 COMMIT 之后；幂等重放、409/403/DLP/校验失败、回滚不广播；expired 由事务内 lazy expire（list/get/create/decide/cancel）与后台 sweep 的 CAS 真正转换行驱动，每审批每条生命周期一次；同一事务内先按 approval_no 广播 expired rows，再广播目标 transition。有界投递同 wake（慢连接可跳帧，REST `/v1/approvals` 为 source of truth）；`approval_event` 元数据日志（id/no/event/status/version，无正文）。不占 message/event seq、无新 DB 行。
- **`busctl approvals watch`**：`[--status S] [--conversation C] [--interval MS] [--count N] [--once]` 轮询 `GET /v1/approvals`（自动翻页、全部状态、本地比较），启动快照打印当前 pending（或 `--status` 当前值），之后逐行 JSON 输出新增/状态变化（`--status pending` 会显示被观察审批的终态变化），`--count` 计启动后变化行后退出，`--once` 只打快照；每 interval 轮询会触发服务端 lazy expiry（文档说明）。
- **测试**：`test/approval-notifications.test.mjs` 5 tests（真实 Bus 子进程 + 真实 WS + 真实 busctl 子进程）：lifecycle 帧与无正文/幂等/409/403；lazy expiry 各路径先 expired 后目标 transition 的精确序列；后台 sweep 的 expired 帧一次；WS approval_response/cancel_approval 触发相同广播；busctl watch `--once`/`--count`/`--status` 行为。Bus 既有 approvals/ws-control/wake 测试适配并通过。
- **验收**：`pnpm --dir local-session-bus check`：build 23 ESM files；**137 tests / 136 passed / 1 skipped**，约 59s；根 `pnpm check` 未受 Bus-only 改动影响（仍 63 passed + 1 skipped files（64）、1270 passed / 17 skipped（1287）；docs 测试通过）。
- **CI**：新增 `.github/workflows/ci.yml`（push/pull_request/workflow_dispatch）：windows-latest、pnpm 11.7.0、Node 26.12.1、`pnpm install --frozen-lockfile` → `pnpm check`；`pnpm --dir local-session-bus install --frozen-lockfile` → `pnpm --dir local-session-bus check`。未在 GitHub Actions 实际运行过；Linux/macOS job 暂未添加（POSIX-only 测试未在 POSIX runner 复验）。
- **仍未做**：到期前重复提醒（“重通知”）、多审批人/quorum、审批 SSE（WS 广播已足够 S1–S7 的“可通知”）、真实模型/DSH Desktop 人工点击验收（S8 已完成真实 DSH 0.3.0-rc.4 + 真实模型 + `busctl` human 批准，未做浏览器点击）、TUI、限流/HMAC/token 轮换/ACL/TLS、Linux/macOS CI、长稳压测。

## 9. S8：真实环境验收（2026-12-21）

- **真实环境**：Windows 11 + DSH CLI **0.3.0-rc.4**（`web` 模板的全新 `superagent-acceptance` profile，链接本仓库构建产物）+ `deepseek-official/deepseek-flash`（high）+ 真实 Local Session Bus（4412）+ 真实本地 Git 仓库/worktree + `approvalMode: ask`。
- **结果**：Bus human command → localsession → Router 真实模型接受 Ticket `1d7371562a129dd61c25be8d62c0b922` → `executor.prepare` PowerShell `git worktree add` → Worker 10 步/11 次 tool call → **9 个 Bus hard-approval（fresh `hr_<uuid>`，summary 含参数预览）全部由 `alice` 经 `busctl approvals decide` 批准** → Worker 写 `hello.txt` 并 commit `1b0e1e6` 到 `agent/add-hello-file-two-1d7371562a12` → `orchestrator_report ready(delivery)` → 宿主真实 git 校验通过，Ticket ended，Bus result（含 `Local delivery: branch …, commit 1b0e1e6 (not yet merged into main).`）。无 `orchestrator_*` 工具触发审批。Worker 活动事件（44 条）经真实 Bus 写入。
- **发现并修复**（详见 [真实环境验收 §3.3](local-session-bus-real-environment-acceptance.md)）：
  1. `src/app/sessions.ts`：DSH 0.3 Windows 继承工具是 `pwsh` 而非 `bash`，主 Session `tools.restrict` 写死 `bash` → 抛 `unknown inherited tool "bash"`，插件激活失败。改为 `MASTER_TOOLS`（含 bash+pwsh）经 `agent.ctx.tools.get(name, parent)` 过滤；0.2 列表不变，0.3 Windows 得 `pwsh`。
  2. `src/app/hard-approvals.ts`：0.3 web profile 的 remote UI `approval/request` answerer 排在前面并挂起请求 → 我们的 answerer 未被调用、Worker 永久停在 `approval/asked`。改为注册 `approval/request` 时 `{ prepend: true }`。
  3. `package.json`：`engines.dsh` 由 `^0.2.1-alpha.2` 改为 `^0.2.1-alpha.2 || ^0.3.0-rc.4`（验收时已用 exact-version exemption 安装过 0.3.0-rc.4；`peerDependencies` 仍为 0.2 范围，pnpm 有 warning 未阻塞）。
- **测试**：补 S8 回归测试（`tests/runtime.spec.ts` 的 pwsh-only preset master 限制（92 tests）、`tests/hard-approvals.spec.ts` 的 prepend 注册/顺序（9 tests））。S8 后根 `pnpm check`：**63 passed + 1 skipped files（64）**、**1270 passed / 17 skipped（1287）**、约 244s，typecheck/build 通过；Bus 137 tests / 136 passed / 1 skipped。验收证据/限制见 [真实环境验收](local-session-bus-real-environment-acceptance.md) §4。
