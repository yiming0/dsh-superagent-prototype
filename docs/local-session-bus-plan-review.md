# 本地会话总线计划审查与落地拆解

- **审查对象**：[deepseek_markdown_20261216_bc5de4.md](../deepseek_markdown_20261216_bc5de4.md)（v1.0-final-target，389 行；下文 `Lnnn` 指该文件行号）
- **代码基线**：`E:\code\dsh-superagent-prototype`，commit `8c32a9d`（`feat: add the dsh-superagent research prototype`）
- **审查日期**：2026-12-16
- **性质**：只读代码审查 + 计划评审；本次没有修改产品或测试代码，仅新增本审查文档。

> **后续决策（2026-12-16，2026-12-17 修订）**：用户已确定 **必须无 GitHub 运行**，采用本地 Git 仓库替代代码远端；随后确认 **bare repo 可以不要**，localgit 最终采用**普通（非 bare）本地 Git 仓库 + git worktree**（仓库无 remote）。用户同时确认支持 **Windows 原生**，ADR-04 §9 的 Windows portability 工作包已实现并通过本机 `pnpm check`（typecheck/build 成功；1180 passed / 17 skipped，skip 为 POSIX-only service-script/askpass/mode 测试；详见 ADR-04 §9）。无 GitHub 的部署级方案见 [ADR-04：localgit provider（普通本地 Git 仓库 + worktree）](adr/ADR-04-localgit-provider.md)，首个纵向切片见 [Local Session Bus S1 原型范围](local-session-bus-s1-scope.md)。因此 §5 第 1 项中“保留 GitHub Setup 前置”的选项已被否决，走 ADR-04 的解耦路径。

## 0. 结论摘要

**总体判断：方向可行，但现稿不能直接进入 WP1“Schema v1 冻结”，也不能按“只新增 `localsession.ts`”的力度估算 WP7。** 需要先补一个决策闸门（WP0），并把“消息传输底座”和“工作路由/执行授权”的职责切开。

五条最重要的结论：

1. **独立的 Local Session Bus 本身可行**：独立进程、独立 SQLite、REST/WS/SSE、单写者、审批表、DLP/审计、CLI/控制台都能在单机实现；但现稿在身份、审批执行点、事件游标、幂等作用域上还有阻断性空白。
2. **Fork 侧真实接口不是计划描述的样子**：`SourceKind` 没有 `watch()`；`threadContext` 是对象；每个 kind 只有一个实例；`channel.send` 拿不到 Source 的配置；新增一个 Source 必须同时改构建入口、`package.json` exports、`src/kv.ts`、文档/测试索引，并更新精确断言的既有测试。
3. **“优先只加 Source、不改核心，就能 local-first 替代 GitHub/飞书”不成立**：当前 `Setup` 在启动时强制解析 GitHub 仓库、CLI 登录和 push 权限；失败时 Runtime 不启动主 Session、Effects 和 Passes。没有 GitHub，Local Source 即使注册了也不会运转。要么 v1 仍以 GitHub Setup 成功为前提，要么走 ADR 解耦 Setup/Deployment。
4. **审批必须拆成两个层次**：现有仓库只有持久化的“提问/交还（attention）”机制，Worker 使用 `danger-full-access` 且不经过审批；它不能拦住正在执行的工具调用。把 `human_action` 映射为审批，只能称为“协作式人工确认”；若要成为安全边界，必须增加宿主强制点并记录 ADR，超出纯 Source 插件范围。
5. **Worker 流式事件需要一个同进程的伴随桥接组件**：`SourceKind`/`SourceContext` 拿不到 `session/event`、`agent/status` 或 `agent/assistant-stream`；计划的接口清单也没有 Worker 事件的写入 API。原始 `thinking`/完整工具参数与结果不应默认落库或广播，应改为脱敏的活动/状态事件，并补齐统一事件序号与续传语义。

### 0.1 基线检查（本机实际运行）

> **历史基线说明**：下面记录的是 2026-12-16 portability 改动前的 Windows 基线；2026-12-17 完成 ADR-04 §9 的 Windows 工作包后，Windows 上 `pnpm check` 已通过（1180 passed / 17 skipped），原 42 个平台相关失败由跨平台命令/shim/测试夹具修复或显式标记 POSIX-only。平台缺口分析保留作对照。

环境：Windows `10.0.26300`，Node `v26.12.1`，pnpm `11.7.0`。执行了 `pnpm install --frozen-lockfile` 后分别运行：

| 命令 | 结果 | 说明 |
|---|---|---|
| `pnpm typecheck` | 通过（exit 0） | `tsc --noEmit` |
| `pnpm build` | 通过（exit 0） | 产出 `lib/index.js`、`lib/github-watch.js`、`lib/feishu-watch.js`、`lib/client.js` 及类型文件 |
| `pnpm test`（`pnpm check` 在此失败） | **9 个文件失败 / 50 个通过；42 个测试失败 / 1155 个通过（共 1197）**；另有 18 个未处理错误 | 失败集中在 `tests/commands.spec.ts`、`deployment.spec.ts`、`docs.spec.ts`、`environment.spec.ts`、`prompts.spec.ts`、`runtime.spec.ts`、`service-script.spec.ts`、`sources.spec.ts`、`store.spec.ts` |

失败样本是明显的平台依赖：测试调用 `sleep` / `sh` / `python3` 报 `ENOENT`，Feishu consumer 测试的临时脚本在 Windows 上无法直接 spawn，`store.spec.ts` 断言 POSIX 权限位 `0o700/0o600` 实际得到 `438/438`（十进制），以及路径分隔符差异。**结论：本仓库当前不是 Windows 可绿的测试基线**；在承诺“fork 可构建、可测试、可运行”前，先明确支持平台。若以 Linux/macOS 为目标，应使用对应 CI 复跑并以其为准；若需要 Windows 本地运行，先把可移植性修复列入 WP7/前置任务。本次安装的 `node_modules` 与生成的 `lib` 为检查产物（均被忽略），不是产品改动。

---

## 1. 计划与仓库代码的硬对照

| # | 计划的假设（行号） | 仓库真实情况（证据） | 影响 |
|---|---|---|---|
| 1 | `SourceKind` 实现 `watch()`、`threadContext`、白名单授权（L247、L256-261、L268） | `src/sources/kind.ts:85-113` 的实际成员为 `kind/title/description/schema/fields/health` 加可选 `facts/scope/channel/threadContext/find/repliesTo/policy/refreshLabels/environment`；**没有 `watch`、`take`、`poll`**。`threadContext` 是 `{ messageId(trigger), read(commands, trigger, part, cursor, config), images?, image? }` 对象（`kind.ts:62-75`）。轮询是插件自己的顶层函数（`src/sources/github.ts:127-146`、`docs/008-cookbook.md:252-297`） | 计划 §9.3 的“四项职责”描述应重写；`localsession.ts` 必须是“kind 对象 + Cordis 插件入口 + 自有 `watch` 循环”。消息入口是 `SourceContext.receive(trigger)`（`src/sources/host.ts:41-42`），不是 `take` |
| 2 | 新增 `src/sources/localsession.ts`、改 `cordis.patch.yml`、`tsdown.config.ts`（若需要）（L243-254） | 新增 Source 是独立构建 entry（`tsdown.config.ts:9-14`）、独立 `package.json` exports 子路径（`package.json:9-21`）、`cordis.patch.yml` 的 `insert` 行、`src/kv.ts` 的游标 key、`docs/007-architecture.md` 的 Modules/Tests 表。`tests/docs.spec.ts:58-67` 强制表与文件一一对应；`tests/bundle-patch.spec.ts:31-32` 精确断言当前 5 个顶层 row id | `pnpm build` 不产出插件、DSH 无法加载；测试会直接失败。`src/sources/webhook.ts` 在仓库中不存在（只是 cookbook 示例），不是可复制的“最小可运行模板” |
| 3 | Router/Worker 是常驻的 Router 进程与隔离 Worker 进程（L57-82、L225）；支持多 Router/Worker 进程并发写同一 SQLite WAL（L225、L330） | 主 Session（`orchestrator-*`）与 Worker（`worker-<ticketId>`）都是同一 DSH 宿主进程内的 DSH Agent/Session，由同一个 `Runtime` 创建和管理（`src/app/runtime.ts:59-73,104-105,208-216`；`src/app/sessions.ts:138-154`；`src/executor/dsh.ts:23-26,440-441`）。并发 Worker 只是同一 Node 进程内多个 Session，由进程内 `WorkerSlots` 限流（`executor/dsh.ts:165-199,228-235`）。`Runtime` 用 `proper-lockfile` 锁整个 `stateDir`，第二个 Runtime 启动即失败（`runtime.ts:90-98`；关闭顺序 `runtime.ts:228-251`） | 不能按“多进程直写 SQLite WAL”验收。近期唯一现实模型是：**一个 Bus 进程（唯一写 `bus.sqlite`）+ 一个 DSH 进程（内含 main Session 与多个 Worker Session）+ 多 CLI/Web/脚本客户端走 Bus API**。若真要多个 Router/Worker OS 进程，需要新的租约/认领/所有权架构，远超计划范围 |
| 4 | SQLite WAL 是唯一消息真相源，新增 messages/subscriptions/approvals/... 表（L101-121） | `orchestrator.sqlite` **已经**使用 `node:sqlite` + `PRAGMA journal_mode=WAL; synchronous=FULL`（`src/app/store.ts:2,58-64`），但它是单连接、单进程同步模型；只有 `trigger/thread/ticket/decision/outbox/effect/kv/...` 等 9 张表（`store.ts:64,71-87`），没有计划的 messages/approvals/worker_events/audit/dead_letters 等表。`Store` 没有显式 `busy_timeout` 或 `SQLITE_BUSY` 重试，也没有在线备份代码；`docs/006-deployment.md:233-242` 只是停机手拷主 `.db` 文件。现有记录无界增长（`docs/007-architecture.md:484`） | Bus 应使用**独立数据库、独立迁移器、独立进程**，不要把表塞进 `orchestrator.sqlite`，否则与独占锁和现有 `thread/outbox` 语义冲突。一条入站消息会同时存在于 Bus DB 与 `orchestrator.trigger`，一条最终回复存在于 Bus DB 与 `orchestrator.outbox`；没有跨库事务，必须明确以 Bus 为传输真相、orchestrator 为工作状态真相，并用确定性 ID 对齐。“唯一真相源”只能限定在 Bus 域内 |
| 5 | Local Source 成为一等 Source 后可替代飞书/GitHub 的沟通与状态底座（L12-23、L389） | **启动硬门**：`Setup.resolve` 先 `resolveDeployment(...)` 强制要求 GitHub repository + CLI + 可读且可 push（`src/app/setup.ts:76-98`；`src/deployment.ts:86-105`）；失败时 `Runtime.initialize()` 只注册 HTTP、置 paused 后直接 return，不安装 Session hooks、不创建主 Session、不 `executor.resume()`、不启动 Passes/Effects（`runtime.ts:201-218`）；`Passes.pump` 在 `!configured()` 时直接返回（`src/app/passes.ts:55-61`），`sourcesStatus` 把全局 setup 问题标到所有 Source（`src/app/views/sources.ts:30-39`）。`Deployment` 中的 `repository/github` 必填（`deployment.ts:53-58`） | **仅新增 Source 不能让本地通道在无 GitHub 的环境跑起来**。这是对计划 §9.1 最大偏差，必须单列 ADR 决定：v1 以 GitHub Setup 成功为前置（Local Source 先替换 IM 沟通），或解耦 Setup/Deployment 才能“不配 GitHub 也本地运行” |
| 6 | `conversation + thread` 为一等公民；`thread_id` 新线程可用根消息 ID（L15、L117-120、L140） | 领域模型是 `ThreadRef {source,id}`、`threadKey = source:id`、`ChannelRef {source,thread,address}`、`Trigger {id,source,threads[],actor,human,addressed,at,text,channel,url,meta}`（`src/core/model.ts:7-39`）；**Trigger ID 全局唯一**（`intake.ts:23` 直接 `triggers.get(id)` 去重）；`threadId` 只在 domain Thread 内唯一，而 Bus 计划规定消息 ID 只在 conversation 内唯一（L117） | 必须设计复合映射：Bus `(conversation_id, thread_id)` → 领域 `ThreadRef`；Bus `(conversation_id, message_id)` → 全局唯一 Trigger ID（如 `key('localsession', conversation, messageId)`，`src/core/ids.ts:3-5`）；Channel 地址必须带 conversation 与 thread。否则跨 conversation 的同名 ID 会串线或误去重 |
| 7 | `from.type=human` 且命中白名单才可触发授权操作；agent/system 只进入候选（L144-149、L259） | 真实的 `Policy.gate` 比这复杂（`src/policy.ts:167-240`）：`!human` 走 `machineGate`——非空 actor 必须在 Source Policy 的 `bots` 白名单才可能成为 inferred，否则拒绝；`human` 的 explicit 有 `allowed && addressed` 路径，也有 admission 表的 `unlistedAddressed='explicit'` 和已有 Ticket 的 followup 路径；`addressed` 必须由 Source 根据真实语义声明 `'mention'|'direct'`，不能把白名单消息都当已寻址；`inferred` 还需要 `eval.mode === 'auto'` 与启用规则。`from/to` 不是 Trigger 字段，只能进 `meta` 或用于 Source 过滤 | “白名单决定一切”会写错授权；`from.type` 不可信且仅 `human` 布尔值决定机器门。`approval_response` 不能出现在普通消息入口（否则会被当作 Trigger 或绕过决策）；Source 应过滤自身/系统生成的 `status/result/approval_*`，避免回灌 |
| 8 | `channel.send` 写回 Bus；`watch` 推进游标；流式/审批由 Source 转发或独立适配器（L256-274） | `SourceChannel.send(host, message)` 只拿到 `{ commands }`，拿不到 Source 的 config（`src/sources/kind.ts:46-56`；`src/sources/registry.ts:95-99`；`Outbox.deliver` 在 `src/app/outbox.ts:39-50` 调 `sources.send(receipt, commands)`）。`SourceKind` 没有事件/审批回调；`SourceContext` 只给 `receive/state/threads/tickets/triggers/notify/report` 等（`src/sources/host.ts:31-66`），不给 Store/Engine/Sessions/Cordis context。现有 `OutboundMessage` 只有 `id/channel/text/kind('acknowledgement'|'reply'|'notice')/ticketId?`（`src/core/ports.ts:71-72`），没有 `correlation_id`/`purpose` | 不加核心小改时，`channel.send` 无法按 Source 配置读取 Bus URL/token，只能靠模块全局/环境变量 hack。严谨方案：把 `SourceChannel<C>.send` 的 host 扩为 `{commands, config: C}`，`SourceRegistry.send` 用已有 `settings()` 解析当前 config 后传入（Outbox 不改），同步类型/测试并记录 ADR；详见 ADR-04 关联的 S1 文档。流式/审批更不能靠现有 Source 接口 |
| 9 | 审批请求持久化、人类应答、Worker 恢复；Agent 不得自批（L146-169、L215） | 仓库**没有审批表/状态机**。现有的是 `Ticket.attention` + `Assignment.report` 的 `progress/ready/blocked/failed/dropped`（`src/core/model.ts:211-233,274-299,345-353`）；Worker 调 `orchestrator_report` 可带 `human_action` 问题（`src/app/tools/executor.ts:74-100`），Engine 记录 report/attention 或触发主 Session relay（`src/app/notices.ts:115-129`），主 Session 用 `orchestrator_reply` 发出问题（`src/app/tools/main.ts:223-238`，`src/core/replies.ts:64-91`）。Worker 的 blocked/failed 结束 turn 并释放槽位，等待下一条普通人类消息作为新 Input 再唤醒（`executor/dsh.ts:476-511,601-628`；`assignments.ts:94-133`；`tickets.ts:234-269`）。所有托管 Session 被设置 `danger-full-access`（`sessions.ts:137-153`）；`docs/003-execution.md:27` 明确 Worker 无需审批运行。仓库未注册 `tools/pre-execute` 的 `ask` 监听，也没有 approval answerer；当前 Worker 工具白名单不含提问工具（`cordis.patch.yml:14-19`、`sessions.ts:55-62`） | 计划把“审批”当成已有 Source/Outbox 能力是高估。现有 `human_action` 只能做“协作式确认”：Worker 先自愿报告并结束 turn，问题被转发、人类答复以普通消息回来。它**不能阻止工具调用**，也不提供 allow/deny 机器语义、超时/取消/重启后可续的原 Promise。硬审批需要 DSH approval seam（本机完整 DSH 0.3.0-rc.2 有 `approval/request`；仓库解析到的 `@deepseek-ai/dsh-tools@0.2.1-alpha.2` 已有 `tools/pre-execute` 可返回 `ask`，并描述通过 `ctx.get('approval')` 解决 ask，见其 `lib/types/index.d.ts:36-47,816-827`），但该 seam 未被仓库使用，且必须按目标 DSH 版本做 spike |
| 10 | SSE 流式 `thinking/tool_call/tool_result/status/done/error`（L38、L158、L191、L270-275） | `SourceKind`/`SourceContext`/`DomainEvents`（`src/core/ports.ts:85-103`）都没有 Worker 事件；`DshExecutor.install` 只在内部消费 `agent/status`、`agent/inbox/claimed`、`session/event(user/message)`、`agent/error`（`executor/dsh.ts:476-511`）；`Sessions.install` 只用于 retry 健康（`sessions.ts:108-120`）。DSH 真实来源：`session/event` 的 `tool/call`、`tool/result`、`assistant/message`（带 stream 记录）、`turn/start/end`、`step/start/end`；实时 `thinking` 仅在瞬态 `agent/assistant-stream` 的 reasoning chunk 中；没有 `done` 事件，`idle` 不等于任务完成 | 需要额外同进程伴随插件，或 Runtime 窄 hook。Bus API 清单缺 Worker 事件写入入口。原始 thinking/完整工具参数与结果可能含敏感数据，不能默认持久化/广播 |
| 11 | 轻量 Web 控制台做会话查询、审批、状态查看（L42、L161、L301） | 现有 Web 面板是 DSH bundle 自带客户端（`package.json:34-44`、`src/client/*`），后端只注册 `/orchestrator/api/*` 同源 JSON 路由（`src/app/http.ts:230-245`），Host 必须 `127.0.0.1` 且带 `x-orchestrator-request: 1`（`http.ts:75-79`）；`src/app/api.ts:20-46` 没有 conversations/messages/approvals/healthz/metrics/SSE/WS。现有面板是管理与排障界面，不是 Bus 控制台 | WP9 要么做独立静态前端由 Bus 同源托管（推荐，认证/Origin 自洽），要么扩展 DSH 面板并复用其会话认证（更复杂）；不能直接复用 `/orchestrator/api`。同时计划 L51/L161“不做 IM”与 L301/L339“人类可发送”冲突，需统一口径 |
| 12 | 平台/权限：令牌文件 `0600`、SQLite WAL、默认 localhost（L211、L225、L330） | 当前代码的路径/权限假设是 POSIX：根 `Config.stateDir` 用 `/^\//` 正则要求以 `/` 开头（`src/deployment.ts:13-23`）；`Store` 用 `chmodSync` `0o600`（`store.ts:58-64`）；启动文档依赖 tmux（`docs/006-deployment.md:23`）；`scripts/dsh-superagent`、测试大量使用 POSIX 命令。基线测试在 Windows 42 个失败（见 §0.1） | Bus 计划若要在本机 Windows 使用，`0600`、POSIX 路径、信号/文件锁都要另定（Windows ACL/DPAPI、`\` 路径）；建议先声明支持平台为 Linux/WSL2/macOS，或把 Windows 可移植性纳入范围并重跑基线 |

补充：`SourceKind` 仍是很好的扩展点，以下部分**可以直接照真实接口实现**——`config` schema/fields/health、`scope` 返回 `{listened,observed,row?}`（`registry.ts:124-132`）、`policy`（`allowed`/`fields`/`explicit`/`rows`/`sync`，见 `kind.ts:28-41`）、`environment`、`find`、`channel.allowed/link`、`threadContext`、`ctx.state` 游标等。需要改的不是“Source 不可扩展”，而是计划对扩展面、进程模型和职责边界的描述。

---

## 2. 计划自身的缺口与风险

严重度：**P0** = 不解决就不能冻结 Schema v1 或不能交给 WP7 实现；**P1** = 对应工作包开工前必须解决；**P2** = 可在实现中细化，但现在应记录决策。

### 2.1 P0（阻断）

#### P0-1 身份与授权根缺失：`from` 自报，审批入口分散

- **问题**：信封的 `from` 由调用方填写（L132-141），但规则直接依赖 `from.type=human`、白名单和“仅人类可批”（L144-149、L163-169）。计划只要求“令牌文件权限 0600”，没有定义令牌→主体→角色→资源 ACL。若只有一个共享令牌，任何持令牌的 Agent/脚本都可以自称 `human:alice`，审批人与审计主体不可证。`POST /v1/messages`（kind=`approval_response`）、WS `approval_response` 与 `POST /v1/approvals/{id}/decide` 三条路径并列（L177-186），未定义哪条是权威，容易绕过校验。
- **修订**：定义服务端 `Principal` 模型（id、kind、角色、凭证、可访问 conversation/thread、是否可审批）。身份只从认证凭据推导；信封 `from` 若保留只做校验展示，审计写 `principal_id`。至少区分 `human`、`worker`（绑定 ticket/run/attempt）、`router`、`ci/script`、`admin`。**审批决策只走 `/v1/approvals/{id}/decide`**（WS 可作传输但语义必须调用同一授权处理器）；`approval_response` 消息只能由服务端在状态变更成功后生成/归属，不能由客户端经通用消息入口制造。`Trigger.human` 必须等于 Bus 认证出的主体类型，而不是信封文本。先确定令牌管理（见 §3.2 决策 1）。

#### P0-2 协议 v1 缺 kind 矩阵、路由/版本/线程作用域，当前无物可冻结

- **问题**：`from.type` 只有 `human|agent|system`，容纳不下计划后文的 Router、Worker、CI、脚本等角色；`to.type` 没有 `agent/system`。`to` 是路由、可见范围还是提示完全未定义。`kind` 只有 7 个枚举名，没有：每个 kind 的允许生产者、是否服务端生成、payload schema、是否成 Trigger、是否走 SSE、正常响应/错误码。`schema_version:"1"` 没有兼容/拒绝规则；`control`（取消/暂停/恢复）的目标、前置版本、重复语义未定义（L132-149）。`threads` 只有 `id+conversation_id` 却让新线程用根消息 ID（L117、L140），而消息 ID 仅在 conversation 内唯一（L117）——`GET /v1/threads/{id}` 无法安全定位。
- **修订**：产出协议 v1 文档（建议 JSON Schema + 错误码目录）：
  - kind 契约矩阵：生产者角色、认证要求、payload schema、大小/深度限制、是否服务端生成、目标解析、幂等键、对应事件/Trigger、HTTP 状态与错误码；
  - 角色与投递目标分离；`to` 若保留由服务端解析，不得参与授权；未知/离线目标语义明确；
  - 线程键改为 `(conversation_id, thread_id)` 复合唯一或线程全局 ID；消息/审批/事件引用统一复合键；
  - `schema_version` 定义主/次版本策略与未知字段策略；`created_at` 仅作客户端声明，排序/过期以服务端 `received_at`/`expires_at` 为准（L110、L140）。

#### P0-3 审批没有执行侧强制点，`message_id + correlation_id` 绑不住动作

- **问题**：计划宣称 Agent 不得自批、不得触发人类授权操作、审批后可恢复 Worker（L146-148、L163-169、L215），但没有定义 Worker 如何发起请求、如何暂停某个动作、决定如何回到 Worker、如何证明“批准的是这个动作”。Bus 中一条 `approval_response` 只是消息：Worker 可以先执行再审批、忽略拒绝、或用批准 A 的 ID 执行 B。仅关联 `message_id/correlation_id` 只标识任务，不绑定参数/目标/次数。
- **修订（二选一，写 ADR）**：
  - **A. 协作式人工确认（可先做）**：明确为“人类答复/问题恢复”，映射现有 `ticket.attention`/`human_action` 与普通 human Input；不宣称拦住工具。验收只验证“请求持久化、人类答复后 Worker 收到并继续、超时/取消可通知并降级”。这符合“不重写 Worker 核心”，但不能满足“Agent 无法绕过审批”的安全表述。
  - **B. 宿主强制审批**：新增 `tools/pre-execute` 敏感工具返回 `ask`，并接入/实现 approval answerer（按目标 DSH 版本核验）；Worker 会话的 approval policy 从当前 `danger-full-access`/`never` 改为受控的 ask 策略；审批请求绑定 `approval_id + action_digest（工具名+规范化参数+目标+范围）+ ticket/run/attempt + 过期时间`，只签发一次性 `allowed-once`；Bus 超时/取消通过 answerer 的 AbortSignal/定时器映射到 DSH 的 rejected/cancelled。需要评估对现有 Worker 工具能力与安全边界的影响。

#### P0-4 审批状态机缺少竞态、取消、重启恢复与多审批者规则

- **问题**：`pending → approved|rejected|expired|cancelled`（L163-169）只是箭头。“超时进入 expired 并可重通知”未说明 expired 后还能否批准、是事前提醒还是事后重发；`approvals` 只有一个 `approver`（L109），谁指定、可否多人/会签/否决、重复/冲突决策如何处理未定义。没有版本/CAS、Worker 重启后如何取得结果、取消者和任务结束的级联取消。`worker_events.ttl` 是相对时长还是绝对时间也未定义。
- **修订**：完整转移表；终态不可复活，再次询问建新审批并关联旧 ID；`UPDATE ... WHERE status='pending' AND version=?` CAS，同事务写审计/事件/outbox；绝对 `expires_at`，启动时扫描逾期 pending，定时器只是加速器；决策与到期竞态由事务定胜负，过期提交返回 409。明确取消权限、任务取消/结束时自动取消 pending；对单一审批者强制唯一或另建 `approval_votes`（唯一 `approval_id+approver_id`），至少禁止请求人自批。Worker 通过 `approval_id` 幂等查询/等待，结果持久化到 Bus 后再投递。`ttl` 拆成 `ttl_ms` 与 `expires_at`。

#### P0-5 进程与写入模型自相矛盾，“多进程直写 WAL 无锁错误”不可作为目标

- **问题**：Gateway 统一校验后写入（L88-94），A 方案又让 fork 只做 REST/WS 客户端（L239、L264-268）；但验收要求 Router/Worker/CLI 并发读写同一 SQLite WAL（L225、L330），风险表又有“SQLite 写队列”（L354）。若外部进程直写 DB，就绕过认证、DLP、审计、幂等与 `seq` 分配。B 方案说“watch 循环嵌入 dsh，经 REST/WS 访问 Bus”，这仍是独立 Bus 进程，不是“嵌入 Bus”；L371 却把它列为“独立进程还是嵌入 dsh”的待决策项。当前 Runtime 的 stateDir 独占锁进一步否定同一 `orchestrator.sqlite` 的多进程写。
- **修订**：写死：**Bus 是独立进程，且是 `bus.sqlite` 唯一拥有者/唯一写入者；所有客户端经 API；fork 插件只做客户端。**删除“B 方案/嵌入模式”或另立真正库模式 ADR。SQLite 的 `seq` 在插入同一事务中分配（conversation 计数器或等价方式），加 `UNIQUE(conversation_id, seq)`；允许回滚/清理造成空洞，客户端用 `> cursor`。WAL 要配置 `busy_timeout`、短 `BEGIN IMMEDIATE` 事务、有界重试与写队列；`synchronous` 按 RPO 选择，Bus 备份用 SQLite 在线备份 API/`VACUUM INTO` 并做恢复校验。验收改成“单写者 + 多并发客户端无错；若测 SQLite 锁争用，允许内部有限重试，但不丢消息、不出现重复副作用”。

#### P0-6 幂等作用域与冲突语义不足，且只覆盖了消息

- **问题**：`messages.id` 在 conversation 内唯一，重复写入返回已有消息（L117），但同 ID 不同 kind/payload/发送者时如何？直接返回旧消息会把新请求当旧请求成功，甚至回传他人旧消息。`Trigger ID = conversation+id`（L149）使误发到另一 conversation 的同 ID 变成全新触发。保留/归档（L368）未定，去重记录一旦清理，旧 ID 可重新触发。审批决策、取消/控制、通知、审计的重复语义完全没定义。现有 Outbox 的 `receipts.add` 也是“同 ID 静默保留第一条”（`src/app/store.ts:262-269`），不能把它当跨系统幂等保证。
- **修订**：区分服务端 `message_id` 与客户端 `Idempotency-Key`：唯一 `(principal_id, operation, idempotency_key)`，保存规范化请求摘要、响应资源 ID、结果；同主体同键同摘要返回原结果且无新副作用，同键不同摘要 409；不同主体不互相回旧消息。服务端消息 ID 可全局唯一，Trigger ID 由来源+消息 ID 派生。审批创建/决策、取消/暂停/恢复、外部回复、Worker 事件写入各有幂等键。消息/幂等/审计/事件/outbox 同事务；去重墓碑保留到“消息保留期 + 最大重试窗口”。

#### P0-7 投递游标与确认没有唯一所有者，WS 补偿存在丢失窗口

- **问题**：Thread Router“投递并推进 `subscriptions.cursor_seq`”（L90、L108），Source 插件又在 `watch()` 中“推进游标”（L261、L268）。计划没有定义 `cursor_seq` 是已发送、已收到还是已处理；服务端发送前推进则断线丢失，客户端推进又需要 ack 协议。若 WS 只是 wake，先拉后订阅或先订阅后拉之间仍有竞态，未定义订阅握手与高水位。原型真实设计是 Source 用 `ctx.state` 存读位置，`await ctx.receive(trigger)` 成功后才推进（`docs/008-cookbook.md:299-326`；`docs/001-domain.md:27`）。
- **修订**：选定一种模型。推荐：**Bus 的 WS 只是可能丢的提示，不做可靠队列**；fork Source 自己持有每个 conversation 的 `after_seq` 游标（存在 `src/kv.ts` 的 typed KV），`ctx.receive` 成功后推进，至少一次 + Trigger ID 去重。WS 建连后客户端发送 `hello{subscriptions:[{conversation,after_seq}]}`，服务端校验权限并返回当前高水位/`resync_required`；客户端用 REST `GET /v1/conversations/{id}/messages?after_seq=` 补齐，并保留周期性拉取的兜底，不能只等 wake。若未来要做多消费者竞争消费，另建持久投递/lease/ack 表，不要与领域 Ticket–Thread Subscription 或读游标混名。

#### P0-8 SSE 续传与数据模型不匹配，事件持久化仍是待决策项

- **问题**：`messages.seq`（conversation 内）被当作 SSE `Last-Event-ID` 基础（L118），但 SSE 承载 Worker 事件（L158、L191）；`worker_events` 只有 `event_id, worker_id, thread_id, type, payload_json, ttl, created_at`（L110）——没有排序 `seq`，没有 `conversation_id`，无法按 conversation 过滤或用消息 seq 续传；事件有 TTL 而是否落库仍是待决策（L367），验收却要求 SSE 可续传（L297、L315）。浏览器 `EventSource` 只在同连接自动重连带 `Last-Event-ID`；刷新/新连接要客户端自己保存并传；不能把事件 ID 当消息游标。终态 `done/error` 与瞬态 thinking 的保留级别也不同。
- **修订**：为事件流建独立、持久、单调的序号（全局 `event_seq` 或 `(stream,epoch,seq)` 不透明 ID）；事件表补 `seq, conversation_id, thread_id, run_id, attempt, event_type, payload_json, schema_version, created_at, expires_at`；SSE `id:` 使用带流范围与代次的不透明 ID。定义“可续传窗口”：窗口内无缺口重放；超出保留期或恢复旧备份后返回/发送 `resync_required` 与快照游标，而不是静默跳过。恢复备份改变 `stream_epoch`，拒绝旧游标续接。终态事件（`done`/`error`/审批状态变化）至少保存到会话保留期；高频 activity 可短 TTL（建议默认仅保留脱敏摘要，见 P1-2）；`thinking/tool_*` 级别必须在 WP1 前定。

#### P0-9 WP1“冻结且无阻塞歧义”与 8 个待决策项冲突，依赖关系不成立

- **问题**：WP1 DoD 是“Schema v1 冻结；评审通过；无阻塞歧义”（L293），但 L363-372 仍开放令牌管理、事件持久化级别、保留/归档、多 conversation 路由、SSE/WS 分工、Bus 独立/嵌入、Source 命名/schema 等至少 6 项直接决定协议/表结构的决策。“WP6 贯穿、WP10 最终验收”（L304）不可执行；WP8/WP9 依赖未列；安全若等到最后验收，WP3/WP7 会返工。全部工作包“不设阶段”（L289）只有大爆炸式最终交付，没有纵向切片。
- **修订**：增加 **WP0 决策闸门**，冻结前产出并签字：所有权/进程 ADR、Principal/令牌/浏览器鉴权契约、协议 v1（kind 矩阵、线程复合键、幂等、seq/事件、审批状态机与动作绑定、保留窗口）、Fork 流式/审批可行性 spike、支持平台与范围裁剪。安全控制前移到 WP3 及各入口条件，WP10 是独立验收活动而非兜底开发包。先定义一个最薄纵向切片（见 §4.3）。

### 2.2 P1（对应 WP 开工前必须解决）

#### P1-1 浏览器鉴权、Origin/Host/CSRF 与 Windows 文件权限没有落地

- 浏览器 `EventSource` 不能设置 `Authorization` 头，WebSocket 握手也不能自定义头；长期令牌放 query 会进日志/历史。计划只说“校验 Origin，防 DNS rebinding”（L211-212），未定义 Host 允许列表、缺失/`null` Origin、CORS、cookie CSRF、同源前端地址、WS Upgrade 校验。
- 建议：CLI/原生客户端用 `Authorization: Bearer <per-principal token>`；浏览器用同源 `HttpOnly; SameSite=Strict` 会话 cookie + 写操作 CSRF 令牌/自定义头；WS/SSE 握手同样校验 cookie 与严格 Origin；若 SSE 必须用短票据，由已认证 POST 签发单次/短时/绑定主体和用途的票据，不用长期令牌放 URL。Host 只接受配置的 loopback 主机和端口；CORS 默认拒绝，拒绝 `Origin: null`；只绑 `127.0.0.1`/`::1`，失败不回退 `0.0.0.0`。令牌按角色可轮换/吊销；`0600` 仅 POSIX，Windows 用仅当前用户可读 ACL 或 DPAPI；令牌不出现在 URL、日志、CLI 参数中。

#### P1-2 Worker 流事件没有生产者，且“ID-only/不侵入核心”与原始 thinking/tool_result 流冲突

- 计划 L150/L217 承诺推送只传 ID 元数据，L158/L313-315 又把 `thinking/tool_call/tool_result` 经 SSE 发给 Web；L273-274 只说“可由 Source 转发或独立适配器”。Source 接口无事件回调，Outbox 只承载最终文本。原始 thinking、工具参数与结果可能含内部推理、源码、凭据与 prompt injection。
- 建议：先做技术 spike 并明确事件生产者是“同进程伴随 Cordis 插件”还是“Runtime 窄 hook”（推荐伴随插件，避免扩大核心接口；若伴随插件绕开 SourceHost，需 ADR 记录并限制它只读事件/只写 Bus，不授予新能力）。默认事件内容边界：`event_id`、`type`、`stage`、计数、状态码、脱敏短摘要、时间、`correlation_id/thread_id`；**禁止默认广播/落库原始内部 thinking 与完整工具参数/结果**；详情如需展示，走独立按 run 授权的限额查询并做 DLP。事件绑定 worker session (`worker-<ticketId>`) → ticket → origin trigger/thread 的映射（`executor/dsh.ts:23-26`；`model.ts:277-305`）。在 DSH 事件循环中不能同步 `await POST Bus` 阻塞所有 Session：桥接器需要自己的有界缓冲/持久 outbox/幂等重试/背压，明确 `agent/assistant-stream` 瞬态 chunk 与 `session/event` 持久事件的丢失语义。`done` 不由 `idle` 简单映射：可用 `orchestrator_report(state=ready|dropped)` 与 `ticket.ended` 区分“本轮结束”“报告就绪”“任务结束”；`error` 区分工具错误 `tool/result.isError`、模型 `assistant/attempt`、瞬态 `agent/error`。

#### P1-3 “凭证写入前拒绝”与 `payload_hash` 不是可保证的安全性质

- 计划 L213/L324-325 把“API key、PAT、PEM 私钥命中即拒绝”作安全验收，但正则/熵规则天然误报（测试样例、哈希、公开证书、占位符）与漏报（新格式、编码、拆分、压缩、图片）。没有定义扫描范围（REST 正文、嵌套 JSON、WS/SSE、文件、审批字段、Worker 事件、最终回复）、归一化、规则版本、误报处置、残余风险。`payload_hash` 若为普通 SHA-256 是低熵正文的离线猜词校验器；且只存哈希不能防审计行被删改（L214、L356）。
- 建议：定义有边界的 DLP：规则包版本化；对所有入口在写消息/审计/DLQ/错误响应/日志前扫描解码后的文本/字段；高置信度规则拒绝或隔离，不回显命中原文，提供有审计的误报处置。Worker 事件/工具输出/最终回复也必须扫描（否则 Bus 拒绝但 `orchestrator.sqlite`/Outbox 仍存敏感正文）。审计摘要用服务端独立密钥的 HMAC-SHA-256（带密钥版本），被拒凭证不计算普通哈希；审计行加 id、前序哈希/MAC 链，密钥不与 DB 同处，写入与状态变更同事务，保留策略独立于普通日志。用金丝雀凭证测试其不出现在消息表、事件表、HTTP 日志、WAL、备份。备份文件同样权限/加密要求。

#### P1-4 文件收件箱只有目录布局，原子性与 `out/` 路径未定

- 计划 L159、L193-200 只给 `in/done/out`；L349 只说“原子写 + 锁”，未定义临时文件命名、落盘时点、锁失效、重复文件、部分写/截断、崩溃恢复；`done` 是文件还是高水位游标？高水位若先处理文件 2 就推进会漏掉未写完的文件 1。`out/` 多写者并发、多读者各自如何追踪、何时删除未定义。L260 说 `channel.send` 可走 REST 或文件，L272 又说最终回复走 `channel.send` 写回，契约不唯一。
- 建议：文件入口只是 API 桥接，不另写 SQLite。生产者写同卷临时文件并 `fsync`，`rename` 原子发布到 `in/`；消费者 `rename` 认领到 `processing/`，校验 conversation 与文件名/消息 ID，经统一幂等/认证/DLP/审计提交，再写逐消息 `done/` 或 `rejected/`（含结果、原因、时间）；启动重扫 `processing/` 与未认领文件。若坚持高水位，只能单消费者按连续有序文件推进，不得越过缺口。`out/` 每回复唯一不可变文件、临时写+原子改名、读者各自维护偏移，不互删未读文件。拒绝路径穿越/符号链接/越权 conversation/超限文件；同 ID 不同内容必须拒绝，不能当重复成功。推荐最终回复只走 REST，`out/` 明确为只读导出或后续功能。

#### P1-5 领域边界重叠：Bus 自建 Thread Router，写回还可能被重新摄入为 Trigger

- 计划 L23 让任何授权主体直接向 Router 发指令；L64-72/L90 又让 Bus 有 Thread Router、subscribers 和游标；Worker 结果经 `channel.send` 写回 `/v1/messages`，Source 的 `watch` 按 `after_seq` 读同一消息流（L259-261、L313）。这会把本系统自己的回复、Worker 结果、审批/控制消息当新 Trigger 回灌；领域规定 Source 丢弃 bot 自己的消息（`docs/001-domain.md:27`），计划却写 agent/system“进入候选”。两套路由会产生双重授权。原型的“多 Worker 协作”由 Engine 的 Ticket/Subscription/fanout 完成，不是自由群聊：同一 Thread 的消息先 fan-out 给已订阅 Tickets，未归属的进 Eval（`src/core/intake.ts:19-61`）。
- 建议写死职责：**Bus 只负责可信传输、持久化、实时通知与人类审批状态；工作授权、Eval、Ticket/Assignment 路由只属于 fork Engine。** Bus 的“subscription”仅通知兴趣，不决定谁能接任务；Source 只消费外部输入 kind（如 `command` 与白名单 human 文本），丢弃本系统发出的 `status/result/approval_request/approval_response/control` 等（或由 Bus 标明 `origin/direction`/server-generated）；`from.type=agent` 不自动成为候选，必须走 Source Policy 的显式 `bots`/observed/admission 规则。计划中的“多个 Worker 围绕同一线索协作”验收应改为“同一 Bus thread 的后续消息能到达对应 Ticket 的 Worker，多个 Tickets 可按现有 Engine 规则订阅/关联”，不要承诺现有原型没有的群聊式协作。

#### P1-6 范围矛盾与 DoD 不可度量

- 范围：Web 控制台“不做 IM/不做聊天”（L51、L161）vs WP9“人类可完成发送”（L301、L339）；“保留 GitHub/飞书并存”（L21、L241）vs 最终“替代飞书/GitHub”（L389）；“轻量控制台/TUI/文件入口/CLI/详细事件流”全都要，易膨胀成迷你 IM。建议明确 Must/Should/Defer（见 §3.3）。
- DoD：`无锁错误`、`安全测试通过`、`可部署、可监控、可排障`、`压测报告达标`（L294-302）没有硬件/OS/文件系统、并发量、写入速率、消息大小、时长、错误率、分位数、样本量、通过阈值。“P95≤200ms”（L224、L332）没有说明测量边界。建议定义“Bus 提交到 WS 通知发出”的 P95/P99（不含模型执行），报告 p50/p95/p99、错误率；另定端到端时限或明确不承诺。崩溃注入点、恢复 RPO/RTO、威胁—控制—测试对应表写入 WP；`pnpm check` 与所有验收命令可重复执行。

### 2.3 P2（实现期需补，但决策现在就记录）

- **生命周期与 API 完整性**：表有 `conversations`/`threads`（L106-108），但没有创建/列出/归档 conversation、订阅管理/线程创建 API；写入不存在的 conversation 是自动创建还是拒绝？缺统一错误体、分页上限、限流、请求大小与幂等响应约定。`dead_letters` 只有 `message_id, reason`（L112），无法表示无 ID 的畸形 JSON；未知 kind 支持重放又必须保存正文，需定义受限隔离、权限、保留与 DLP。区分“合法但未知 kind 可重放”和“畸形请求只记哈希/原因/来源 ID”，后者不进普通日志。
- **保留/归档/恢复会反向破坏幂等、审计与 SSE 游标**：删除消息影响 Trigger 去重、审批关联、审计可追溯和 Last-Event-ID；`retention_policy` 类型/粒度未定义。恢复旧备份后客户端 `seq` 可能高于库内 seq，继续 `after_seq` 会静默漏数据。保留优先级：待决审批、必要审批请求/决定、审计优先于普通消息清理；幂等墓碑覆盖保留期+最大重试窗口；归档带清单/范围/加密/完整性校验，导入不能复活终态审批或绕过去重；流游标带 epoch，越界/恢复后 `resync_required`。备份范围包含 Bus 全部表/WAL 一致性快照，明确 RPO/RTO 与恢复后完整性检查；不能只拷主 `.db`。
- **运维/可观测只有标题**：`/healthz`、`/metrics`、日志轮转（L182、L229、L294-300）未定义 liveness/readiness、依赖失败语义、探针/采集器如何认证（L212 说所有 REST 需令牌）、指标标签低基数约束、告警阈值。建议 `/livez`、`/readyz`（DB 可用、迁移完成、busy/待投事件/最老未决审批等），指标不含令牌/正文/原始高基数 ID，安全暴露或单独 loopback 端口；访问日志屏蔽 Authorization/Cookie/query/正文；审计与运行日志分离、权限/保留独立、轮转失败可观测、备份/恢复结果入指标。
- **术语与时钟**：统一 Bus 术语与原型术语映射（主 Session/Executor Session、Ticket/Assignment、领域 Subscription vs Bus notification subscription、conversation seq vs event seq、`ttl_ms` vs `expires_at`、`created_at` 客户端声明 vs `received_at` 服务端时间）。表中 `worker_events.ttl` 语义不明；`created_at` 不能参与排序/过期/审计时间。

---

## 3. 建议的目标边界与关键决策

### 3.1 推荐边界（一句话版）

**Bus 独立进程、独立 `bus.sqlite`、唯一写者，只做可信消息传输/通知/审批状态；fork 的 DSH 进程仍由现有 Engine 决定工作授权与分派；`orchestrator.sqlite` 继续保存工作状态；两者用确定性 ID 与 Outbox 对齐。**

```text
人类 / 脚本 / CI / CLI / 轻量 Web 控制台
                    │ REST / WS / SSE（localhost + 凭据）
                    ▼
        local-session-bus（独立进程，唯一写 bus.sqlite）
        Gateway / Principal / DLP / Audit / Approvals / Event Log
                    ▲
                    │ REST/WS 客户端（localhost）
                    ▼
DSH 进程：dsh-superagent Runtime
  主 Session（评估/路由） + 多个 worker-<ticketId> Session
  localsession Source（入站 watch + Channel.send + threadContext）
  + 同进程伴随桥（可选：脱敏 Worker 事件 → Bus / 审批 answerer）
                    │
                    ▼
       orchestrator.sqlite（领域状态、Ticket、Effect、Outbox）
```

- **不采用“Bus 和 DSH 同一进程/同一 DB”作为 v1**；方式 A 是唯一默认。DSH 侧主 Session 与 Worker 不是独立进程，不承诺多个 Router/Worker OS 进程。
- **最终回复路径**（现状）：`Worker → orchestrator_report → relay → 主 Session → orchestrator_reply → Replies → Outbox → Channel.send → Bus POST /v1/messages`。Worker `ready` 不会自动发最终回复；`OutboundMessage` 没有 `correlation_id/thread_id/purpose`（§1 #8），要用 `ticketId` 回查 `ticket.origin`/`channels` 或扩展该契约；`reply` ID 含文本哈希（`src/core/replies.ts:75-86`），改写文本会生成新消息，不能当稳定 correlation 使用。适配器应显式建立映射。
- **跨 DB 一致性**：Bus 按消息 ID 幂等接收；Outbox 本地 receipt 幂等只覆盖本地，必须在 Bus 端再次幂等才能覆盖“Bus 已写、Outbox 未 settle 崩溃”窗口。Outbox 的 `dropped`/`withdraw` 不撤回已在 Bus 的消息；如需撤回，另设显式协议。
- **Observations/资源**：`threadContext` 只影响评估读取的有限分页上下文，不会自动给 Worker 新资源；计划若希望 Worker 能读 Bus 线程历史，需要另增资源/工具或通过 Source 把上下文注入 Trigger，不要误以为实现 `threadContext` 就够了。

### 3.2 对原 §13 待决策项的建议（供拍板）

| # | 原待决策项（L365-372） | 建议结论 | 理由 |
|---|---|---|---|
| 1 | 令牌管理：文件/环境变量/keychain | **按主体签发令牌文件**（POSIX `0600`，Windows 当前用户 ACL/DPAPI）；原生客户端用 Bearer；CI 用短期/独立 token；浏览器用同源 HttpOnly cookie，不放 URL | 单一共享令牌无法防冒充 human/审批自批；主体必须可区分、可轮换吊销 |
| 2 | Web 控制台内置还是独立静态前端 | **独立静态前端由 Bus 同源托管**；DSH 现有面板继续只管 orchestrator 管理；v1 控制台只读查询 + 审批 + 简单“发起请求”表单（或明确发送由 CLI 完成） | 现有 `/orchestrator/api` 同源且为 DSH 认证设计，不与 Bus 认证混用；避免重复构建 IM 式 UI |
| 3 | Worker 事件持久化：全量/短 TTL/仅流式 | **默认只发脱敏活动/状态事件；终态事件（完成/错误/审批状态变化）持久化到会话保留期；高频 thinking/tool 细节短 TTL 且默认不存原文（仅元数据/摘要）；可配置关闭** | 原始 thinking/工具结果敏感且量大；SSE 续传至少需终端状态与事件序号 |
| 4 | 保留与归档：永久/截断/定期导出 | **v1 不自动删除消息/审批/审计**（原型亦无删除），只对活动事件设 TTL；后续按 conversation 策略清理，保留待决审批/必要审计/幂等墓碑；实现带清单/加密的导出与恢复校验 | 删除会破坏幂等、审计与 SSE 续传；先避免引入删除 bug，满足单机可控增长 |
| 5 | 多 conversation 路由：静态/动态订阅 | **单 `localsession` kind 静态配置 `conversations[]`（id + observe 开关），Scope 按 conversation 返回 row；动态订阅延后** | `SourceRegistry` 每个 kind 只有一个实例/config（`registry.ts:45-52`），不能直接注册多个 localsession 实例；先静态可控 |
| 6 | SSE/WS 分工边界 | **固定：WS 双向控制/发送 + 服务端只推 ID-only wake；SSE 服务端→客户端只读脱敏事件；消息正文/历史一律 REST 拉取** | 边界清晰可测；WS 不承载正文，避免 prompt injection 传播与重放混乱 |
| 7 | Bus 独立进程还是嵌入 dsh | **独立进程，唯一写 `bus.sqlite`；否决“嵌入 Bus”选项** | 与现有 stateDir 独占锁/单连接兼容；A/B 的 B 只是 watch 循环位置，仍是独立 Bus |
| 8 | 本地 Source 命名与配置 schema | kind/实例 id `localsession`（满足 `/^[a-z][a-z0-9-]*$/`，`src/app/http.ts:147`）；构建/导出子路径 `localsession-watch`；配置见下 | 与现有 Source 命名一致；默认不监听任何 conversation，插件默认 `disabled: true`，配置后启用 |

建议的 localsession 配置形状（待 WP1 冻结，不是现状）：

```ts
{
  busUrl: 'http://127.0.0.1:8787',          // 仅允许 loopback，校验 scheme/host
  tokenFile: '/absolute/path/to/bus.token',  // 不把 token 存进 orchestrator.sqlite 的 settings
  conversations: [{ id: 'ops', observe: false }], // 静态；observe=false 时只接 addressed
  pollSeconds: 30,                           // 作为 WS 断开时的兜底轮询
  failuresBeforeError: 3
}
```

`token` 不进入 `Settings`/日志/URL；若 DSH 配置字段需要 secret，应使用令牌文件并限制其权限；Windows 上绝对路径不要照抄仓库 `Config.stateDir` 的 POSIX 正则。

### 3.3 建议的最小范围（Must / Should / Defer）

- **Must（v1 可信闭环）**：独立 Bus + REST 消息发送/历史/线程聚合 + WS ID-only wake/控制发送 + SSE 脱敏状态事件与续传 + Principal 认证/Origin/Host 校验 + DLP/审计 + SQLite 单写者 + 审批状态机（按 P0-3 A 或 B 口径）+ CLI 核心（send/tail/status/approve）+ fork `localsession` 入站/回信/策略映射 + 基本健康检查 + 备份恢复脚本 + E2E/安全/并发/重启测试。
- **Should**：文件收件箱、独立 Web 控制台（查询/审批/发起请求）、TUI、metrics/日志轮转、取消任务控制、`threadContext` 分页、审批超时重提醒与降级。
- **Defer/需单独 ADR**：原始 `thinking`/完整工具输出、硬审批（若采用协作确认 A 则延后）、多审批者/会签、多 Router/Worker 进程、动态多 conversation 订阅、多租户 RBAC、自动消息删除/归档 UI、与 DSH 面板深度融合。

---

## 4. 落地拆解

### 4.1 修订后的工作包与依赖

原 WP 编号保留对照；新增 WP0，原 WP7 拆为两个可独立验收的交付，安全前移。

| 建议编号 | 对应原计划 | 依赖 | 主要交付（文件/位置为建议） | 可验收 DoD |
|---|---|---|---|---|
| **WP0 决策闸门** | 新增（原 §13） | — | `docs/adr/`：ADR-01 进程/DB 所有权；ADR-02 Principal/令牌/浏览器鉴权；ADR-03 协议 v1 与审批语义（A/B）；ADR-04 Fork 是否解耦 GitHub Setup/核心接口变更；平台支持（Linux/WSL2 或 Windows）；两个 spike：DSH 事件源能否拿到、approval seam 在目标 DSH 版本是否可用 | 所有 P0 有结论；每条 ADR 有回退路径；产品/运维/安全负责人认可；不再有阻塞协议/表结构的待决策项 |
| **WP1 协议与 Schema v1** | WP1 | WP0 | `docs/local-session-bus/protocol-v1.md`（kind 矩阵、信封/错误码、JSON Schema、状态机、游标/事件、保留窗口）；SQL DDL 草案；测试向量（正反例） | Schema 冻结；kind 的生产者/消费者/幂等/错误码逐项可测；线程复合键与事件 ID 无歧义；评审通过 |
| **WP2 存储层** | WP2 | WP1 | 独立子包（建议 `local-session-bus/` 或 `packages/local-session-bus/`，独立 `package.json`/锁，不进入根 bundle）：`store`、迁移器、`bus.sqlite` WAL、单写者写队列、`busy_timeout`、事务内 seq 分配、idempotency/去重墓碑、在线备份/恢复 CLI、崩溃恢复扫描 | 多客户端并发无未处理 `SQLITE_BUSY`；强杀/重启后消息/游标/审批/死信不丢；备份恢复到新目录后校验一致；迁移可回退/拒绝未知版本 |
| **WP3 安全基础（前移）** | 原 WP6 一部分 | WP1 | `principals`/令牌签发轮换吊销、auth middleware、Origin/Host/CSRF、CORS 拒绝、DLP 规则包与版本、body-free/HMAC 链审计、日志脱敏、请求大小/限流 | 负向测试：无令牌/错角色/恶意 Origin/Host/DNS rebinding/Agent 冒充 human/自批全部拒绝；金丝雀凭证不进 DB/日志/备份；审计可验证且无正文 |
| **WP4 网关与实时通道** | WP3 + WP4 的传输部分 | WP1、WP2、WP3 | REST：conversations、messages POST/GET after_seq、threads、approvals 查询/决策、worker-events 写入（或内部 endpoint）、healthz/metrics；WS：握手鉴权、wake、send/control、hello/高水位；SSE：独立 event_seq、Last-Event-ID、心跳、背压、`resync_required` | 契约测试：REST/WS/SSE 一致认证与错误码；ID-only wake 无正文；断线重连+REST 补齐无丢无重；SSE 窗口内续传无缺口、超窗明确 resync；慢消费者不拖垮写入 |
| **WP5 审批** | WP5 的 Bus 部分 | WP1、WP2、WP3、WP4 | `approvals` 状态机（CAS、绝对 deadline、提醒/过期扫描、取消、终态不可复活、幂等、审计/事件同事务）；审批查询/决策 API；通知 outbox；按 A 或 B 决定执行侧语义 | 重启后 pending 可查/可决策；到期/决策竞态只一个赢家；重复决策幂等或 409；超时不复活；取消/任务结束级联；Worker 收到决定（A 为消息，B 为 answerer 许可） |
| **WP6 运维与可观测** | WP8 | WP2（备份）/WP4 | `/livez`、`/readyz`、低基数指标、结构化访问日志与脱敏、日志轮转、备份/恢复手册与定时任务、故障排查 | 可部署、可按手册演练恢复；指标不含正文/令牌/高基数 ID；轮转失败可告警；RPO/RTO 达标 |
| **WP7A Fork Source 入站/出站** | WP7 核心 | WP4、ADR-04（如改核心） | `src/sources/localsession.ts`（kind+plugin+watch）；`src/kv.ts` 游标；`SourceChannel.send`/`SourceRegistry.send` 小改（传 config，Outbox 不改）；`tsdown.config.ts`、`package.json` exports、`cordis.patch.yml`、`examples/profile.cordis.patch.yml`；`tests/localsession.spec.ts`、`tests/bundle-patch.spec.ts`、docs 模块/测试表 | 真实 DSH 加载构建产物后 Source 可注册/开关/健康上报；REST command → Trigger（Policy 正确）→ Ticket → Worker → `channel.send` → Bus 回执；重复消息不重复触发；Source 中断不推进游标、重启补齐；不破坏 GitHub/飞书构建与测试（Linux 基线） |
| **WP7B Fork 事件/审批桥接** | 原 WP5 流式 + §9.5 + 审批执行侧 | WP4、WP5、ADR-01/03 | 同进程伴随插件（建议 `src/sources/localsession-stream.ts`；审批另 `localsession-approval.ts`）：订阅 `session/event`、按需 `agent/status`/`agent/assistant-stream`；`worker-<ticketId>`→ticket/thread/correlation 映射；脱敏投影与有界本地缓冲/重试；若选 B：approval answerer + 工具 ask 策略 | 仅收到白名单映射事件；默认无原始 thinking/工具正文；Bus 断线/重启不丢终态（可重试/幂等），瞬态事件丢失语义符合文档；软确认 A 能往返；若 B 选定则动作摘要绑定且重启后策略已测试；不影响主 Session/其他工具 |
| **WP8 CLI / 轻量 Web / TUI** | WP9 | WP4、WP5（审批） | CLI：`bus send/tail/status/approve/replay/backup` 等（先 CLI 后 TUI）；Web 控制台由 Bus 同源托管，只做查询/审批/发起请求；按决策 2 确定是否内置；CLI 不把令牌放 argv/URL | 人类可通过 CLI/控制台完成发送、查看、审批；Web 认证与 Bus 同源；无聊天/富文本等非目标功能；错误提示可操作 |
| **WP10 测试与验收** | WP10 | 全部，持续执行 | `pnpm check`（支持平台）；Bus 单测/集成/E2E（真实 Bus 进程 + 尽量真实 DSH runtime 或可控 fake host）；并发/崩溃/重启/备份恢复/安全/性能报告；验收清单逐项带命令与结果 | 验收清单全部通过且每项有自动化证据；P95/P99/错误率/资源使用可复现；支持平台 CI 全绿；独立评审不通过不得发布 |

依赖图（简化）：

```text
WP0 ─► WP1 ─┬─► WP2 ─┬─► WP4 ─┬─► WP7A ─┐
             │       │        ├─► WP8 ──┤
             │       │        └─► WP7B ──┤
             ├─► WP3 ┘                  ├─► WP10
             └─► WP5（依赖 WP4/2/3）──────┤
                    WP6（依赖 WP2/4）──────┘
```

### 4.2 Fork 具体改动文件（按真实代码）

| 路径 | 动作 | 内容 / 注意点 |
|---|---|---|
| `src/sources/localsession.ts` | 新增 | `localsessionKind: SourceKind<LocalConfig>`（strict schema、默认 `conversations: []` 不监听、`fields`、`health:['localsession']`、`scope`、`policy`（至少 `allowed`、`fields`、`explicit`、`rows(config)`；如需 bot 加 `bots`）、`channel.allowed/send/link`、`threadContext`、可选 `find`、`environment`）＋ Cordis 入口 `name='dsh-superagent-localsession'`、`inject=['orchestrator']`、`apply(ctx)` 两个 `ctx.effect`（注册 kind；AbortController 启动顶层 `watch(source, signal)` 并在清理时 abort+await；异常写 health）。不要照抄 `if(!configured()) return` 后称“local-first 可用”，原因见 §1 #5 |
| `src/kv.ts` | 修改 | 加 `localsession: { cursor: family<number, [conversation: string]>('localsession-cursor:') }`（实际 key 命名自定但需经 KV 回归测试，`tests/store.spec.ts:133-145` 要求 key 字面量不散落） |
| `src/sources/kind.ts`、`src/sources/registry.ts` | 修改（小核心改动，ADR） | 让 `SourceChannel.send` 获得当前 config：`send(host: Pick<SourceContext,'commands'> & { config: C }, message)`；`SourceRegistry.send` 内部用已有 `settings()` 解析当前 config 并传入，**Outbox 无需改动**；同步相关类型/测试（GitHub/Feishu 实现可忽略额外字段）。否则 Bus URL/token 只能靠全局 hack；`threadContext.read` 已有 `config` 参数不需改。若不想改，必须明确记录替代方案与风险 |
| `src/sources/host.ts`、`src/app/source-context.ts`、`src/app/runtime.ts` | 条件修改 | 只有选择“Runtime 窄 hook”而非伴随插件时才改，用于暴露只读 Worker 事件流/审批接缝/控制端口；需 ADR 并保持最小可回退。若走伴随插件，则不应把 Session 能力加进 `SourceContext` |
| `src/app/tools/executor.ts`、`src/core/model.ts`、`src/core/ports.ts`、`src/app/notices.ts`、`src/executor/dsh.ts`、`cordis.patch.yml` 的 Worker 预设 | 条件修改（仅硬审批 B） | 若选 A（协作确认）：优先在适配器层将 `human_action`/attention 映射为审批视图与答复消息，不改 Engine 状态机。若选 B：新增受保护工具/`tools/pre-execute` 返回 `ask`、Worker approval answerer、`danger-full-access` 策略调整；重新评估 Worker 工具能力与安全边界，不能以“纯 Source 插件”宣称 |
| `src/sources/localsession-stream.ts`、`src/sources/localsession-approval.ts` | 新增（建议拆分） | 事件桥/审批桥与 kind 定义分离，便于单测、默认关闭/按需启用；模块需在 `docs/007-architecture.md` 模块表登记（否则 `tests/docs.spec.ts:58-61` 失败） |
| `tsdown.config.ts` | 修改 | 第一构建对象 entry 加 `'localsession-watch': 'src/sources/localsession.ts'`（如另有 bridge 入口同样加），并按需加 package exports |
| `package.json` | 修改 | `exports` 加 `"./localsession-watch": "./lib/localsession-watch.js"`（及 bridge 入口）；根 dependencies 不引入 Bus 的重依赖（独立子包隔离） |
| `cordis.patch.yml` | 修改 | 在 `insert` 加 `- id: dsh-superagent-localsession`、`name: dsh-superagent/localsession-watch`，建议 `disabled: true` 由 profile 配置后开启；若开启 bridge 再加行/引用。更新 `tests/bundle-patch.spec.ts:31-32` 精确 row 列表 |
| `examples/profile.cordis.patch.yml`、`docs/006-deployment.md`、`docs/007-architecture.md`、`docs/009-*.md` 或 `docs/local-session-bus.md` | 修改/新增 | profile 启用 localsession 并填 `stateDir`；新增配置/Bus 启动/认证/排障/ADR；`007` 的 Modules/Tests 表必须与实际文件双向一致（`tests/docs.spec.ts:58-67`）；若新增编号文档须从 `009` 起并只链接更早编号文档（`tests/docs.spec.ts:38-48`） |
| `tests/localsession.spec.ts`（及可选 `localsession-stream.spec.ts`、`tests/local-bus-e2e.spec.ts`） | 新增 | 覆盖契约：消息→Trigger（id/thread/actor/human/addressed/text/meta）、scope/Policy rows、白名单/未列/已寻址/未寻址/bot/system、发送幂等（同 ID）、间歇失败 throw vs 永久 gone、游标中断不推进/重启补齐、threadContext 分页、插件 `apply` 注册/清理/health、Bus token 不进 settings/日志。E2E 建议放单独包/脚本并纳入根/CI 命令；真实 DSH 宿主由现有 mock fixture 起步 |
| `tests/bundle-patch.spec.ts`、`src/kv.ts` 有关测试、现有 `tests/docs.spec.ts` | 修改 | row 断言、KV key 校验、模块表；本次 Windows 基线已红的测试若选 Linux CI，则保留并在 CI 运行；若选 Windows，先修平台问题 |

**入站映射必须冻结的字段**（计划 §5.1 与真实 `Trigger` 的桥）：

| Bus 信封（计划） | 领域 `Trigger`（真实，`src/core/model.ts:23-39`） | 规则 |
|---|---|---|
| `id` + `conversation` | `id` | 确定性全局 ID：`key('localsession', conversation, message.id)`；不直接用原始 `id`，避免跨 conversation 碰撞；重复返回已有 Trigger |
| `conversation` + `thread` | `threads[0] = {source:'localsession', id: <复合标识>}` | `threadKey` 为 `localsession:<复合标识>`；必须包含 conversation 或对 thread ID 全局约束；后续回复写同一 ThreadRef |
| `from` + 认证主体 | `actor:{source:'localsession', id}`、`human`、`addressed` | `human = 服务端认证主体 kind==='human'`；`addressed` 只在真正直达/Router 目标或明确 mention 时设置；Agent 自己的消息不声明 addressed 并被过滤 |
| `kind`、`to`、`payload` | `text`、`meta`、是否接受 | 只接受外部输入 kind；`payload` 提取文本到 `text`，其余保留到 `meta`（非可信）；`to/kind/correlation_id/schema_version` 不成为 Trigger 顶层字段，进入 `meta` 或用于过滤 |
| `created_at` | `at` | Source 做 ISO 规范化；排序/游标以 Bus 服务端 `received_at`/seq 为准 |
| `channel` 地址 | `channel: {source:'localsession', thread, address:{conversation, thread,...}}` | `allowed(address,config)` 只允许仍被监听/可回复的地址；`link` 最多生成 Bus 控制台深链（非回复路径） |

**出站映射必须补的契约**：`OutboundMessage.kind` 只有 `acknowledgement|reply|notice`，无法区分 `answer/result/attention/error`；要么扩展 `OutboundMessage`/receipt 加 `purpose` 与 `correlation_id/thread_id`（核心改动，需 ADR），要么在 `localsession` 适配器维护 `ticketId→origin/correlation/thread` 映射，并从 `Store`/Ticket 状态推断。推荐为最终回复扩展显式元数据，否则计划“最终回复与流式事件共享 `correlation_id` 与 `thread_id`”只能靠启发式反查。无论哪种，Bus 端必须用 OutboundMessage.id 作为幂等键；永久不可达才返回 `gone`；网络/5xx 抛错让 Outbox 重试。

### 4.3 建议的首批纵向切片（依赖驱动，不是按天排期）

1. **S1 走通骨架（风险最高，先做）**：WP0 的进程/认证/协议三个 ADR → WP1 最小 kind（`command`/`status`/`result`）→ WP2 独立 Bus DB + 单写者 → WP4 最小 REST `POST/GET messages` + WS ID-only wake + 登录/Origin/DLP → WP7A `localsession` 入站/出站 + `SourceChannel.send` config 小改 + KV 游标 + 构建/导出/patch/测试更新。验收：**人类经 REST 发 `command` → Source 收为 Trigger → 现有 Engine（可用真实/模拟主 Session）→ Ticket → Worker（或测试替身）→ `orchestrator_reply` → Outbox → Bus → 历史查询可见；重复重放不产生重复 Ticket；Bus/DSH 重启补齐**。这条最先暴露 Setup 强依赖 GitHub 与 channel config 两个真风险。
2. **S2 可观察**：WP4 SSE 事件表/序号/续传 + WP7B 伴随桥接（脱敏活动状态） + `threadContext` + 独立 CLI `tail/status` + 基础健康检查；验收事件续传窗口、无原始敏感内容、Bus 断开重连不丢终态。
3. **S3 人工决策与运维**：WP5 审批状态机（按 A 或 B 的拍板）+ WP7B 审批桥 + 取消/控制（若保留）+ 文件收件箱 + 控制台查询/审批 + WP6 指标/日志/备份恢复 + 全量 WP10 安全/并发/重启/压测验收。

### 4.4 测试与验收补强清单

- **契约/安全**：无令牌/错角色/跨 conversation 访问；Agent/Worker 令牌自称 human、自批、替他人批全部拒绝；恶意/缺失 Origin、Host 伪造、DNS rebinding、`Origin:null`、CSRF；同幂等键同/不同 payload；重复消息；未知 kind 死信与受限重放；DLP 正反例与编码/嵌套绕过；审计 HMAC 链、金丝雀不进 DB/WAL/日志/备份。
- **消息/游标/事件**：`after_seq` 分页与并发写入单调；重复/乱序/空洞；WS 断线期间写入 → 重连补齐；先订阅后拉取握手无丢失；SSE `Last-Event-ID` 窗口内无缺口、超窗/恢复备份后 `resync_required`；慢消费者/背压；大 payload 上限；`schema_version` 未知主版本拒绝。
- **审批**：pending 重启可查可决策；到期与决策同毫秒竞态唯一赢家；过期后决策 409 不复活；重复/冲突决策；取消与任务结束级联；提醒次数/退避/不重复通知；A 口径验证 Worker 收到普通 human Input 并继续；B 口径验证工具调用确实被阻塞、允许一次、拒绝/取消变错误结果、参数变更不匹配、重启重跑策略。
- **Fork/E2E**：真实构建产物可被 DSH/bundle patch 加载；真实 Source 注册/开关/健康；映射/Policy/admission/过滤/重复；最终回复幂等与 Bus gone/5xx；`orchestrator.sqlite` 重启恢复；备份恢复；GitHub/飞书既有测试；基线平台（Linux CI）`pnpm check` 全绿，若 Windows 纳入则修 §0.1 并保持绿。
- **并发/性能**：明确环境（CPU、磁盘、OS、Node、WAL `synchronous`、payload 大小、并发连接/写者数、测试时长）。测 Bus 写提交→WS 通知 P95/P99、SSE 端到端延迟、吞吐、错误率；用多客户端并发 + 慢订阅者 + 写入期间在线备份；报告样本量与可复现脚本。不在同一 `orchestrator.sqlite` 上做多进程直写测试，除非先完成架构 ADR。
- **验收口径修订**：把 WP1-10 的 DoD 每条改成“命令 + 通过条件 + 报告证据”；独立测试集评审，不接受“功能已写”代替通过。

---

## 5. 需要先拍板的事项（按影响力排序）

1. **本地通道是否必须在不配置 GitHub 的情况下运行？**
   - 若否：v1 保留 `Setup` 强依赖 GitHub，Local Source 定位为“新增一等 IM Source；GitHub 仍负责仓库交互”，成本最小、最贴合现有架构；
   - 若是：批准 ADR 解耦 `Setup/Deployment`（`configured()`、`Deployment.repository/github`、`schedules/resources/executor tools` 中的 GitHub 特化都要梳理），这是核心改动，不能藏在“只加 localsession.ts”里。
2. **审批的语义是“协作式确认”还是“安全边界”？**
   - A 可复用 `human_action`/attention，不拦工具，需改验收措辞；B 需接入/实现 DSH approval seam、修改 Worker 权限策略，并处理重启后的 pending 恢复；不能两者混为一谈。
3. **v1 支持哪些平台？** 本机 Windows 基线 `pnpm test` 为 42 失败；若以 Linux/WSL2 为主，请把它写入环境要求并用 CI 验证；若必须原生 Windows，请把路径/权限/子进程可移植性列入前置工作，不能承诺“现在可测试”。
4. **流式事件的范围与内容边界**：是否只做脱敏的活动/状态时间线（推荐），还是必须展示原始 thinking/工具结果（需要额外安全评估、授权查询与保留策略）？
5. **令牌/主体模型与 Web 控制台形态**：是否接受“多主体令牌 + 浏览器同源 cookie + 独立 Bus 控制台”（推荐），还是复用 DSH 面板认证（需额外集成设计）？

建议下一步：先产出 **WP0 的 4 份 ADR + 协议 v1 草稿**，同时做一个 **S1 走通骨架的 spike**（真实 Bus 进程 + 当前 DSH 安装 + localsession Source 的最小入站/回信），用结果反推最终工作包估算，再决定是否冻结 Schema。不要在未解决 P0-1～P0-9 的情况下直接开始大规模写 Bus。

---

### 附：本次审查的范围与限制

- 完整阅读了计划文档、`README`、`docs/001-003`、`docs/006-008` 相关章节，以及 `src/sources/*`、`src/core/{model,ports,intake,replies,ids,stage}.ts`、`src/app/{runtime,store,outbox,source-context,http,api,setup,sessions,passes,notices,delivery,effects,views/sources}.ts`、`src/executor/dsh.ts`、`src/policy.ts`、`src/deployment.ts`、`src/kv.ts`、`cordis.patch.yml`、`tsdown.config.ts`、`package.json` 和相关测试/类型声明。
- 未修改产品、测试或已有文档；仅新增本报告。运行了依赖安装、类型检查、构建、测试作为基线（结果见 §0.1）。
- DSH 平台级 `approval/request` 机制的部分细节来自本机完整 DSH `0.3.0-rc.2` 安装包；仓库声明并实际解析到的是 `0.2.1-alpha.2` 的开发依赖（`@deepseek-ai/dsh-tools` 已有 `tools/pre-execute`/`ask` 接口）。**硬审批 B 的具体 API/answerer 组合需在目标 DSH 版本做 spike 后确认**，本报告只把它列为可行方向，不作为已实现事实。
