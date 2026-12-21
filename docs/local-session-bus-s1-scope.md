# Local Session Bus S1 原型范围：无 GitHub + 普通本地 Git 仓库 + 最小本地消息闭环

- **状态**：**S1 已实现并验证（2026-12-18）**；见 §7 验收记录
- **日期**：2026-12-16
- **依赖**：[ADR-04：localgit provider（普通本地 Git 仓库 + worktree）](adr/ADR-04-localgit-provider.md)；[计划审查报告](local-session-bus-plan-review.md) §4.3 的 S1 纵向切片
- **性质**：范围与验收定义；实现与验收结果记在 §7。S1 是走通骨架/风险验证，不是完整 v1 交付。

## 1. 一句话目标

**在没有 GitHub、没有 `gh`、没有 GitHub 凭据/网络的新 profile 中，用普通本地 Git 仓库（非 bare，无 remote）+ Local Session Bus 的最小实现，完成一次：**

> 人经 Bus 发 command → `localsession` Source 收为 Trigger → 现有 Engine/主 Session 接受为 Ticket → Worker 在本地仓库上用 `git worktree add` 得到 ticket 工作目录与 `agent/<name>` 分支 → 实现并 commit（直接更新共享仓库分支，无需 push/origin）→ `orchestrator_report ready` 带结构化 `delivery` 且宿主验证通过 → Ticket `completed` → 主 Session 经 Outbox/`localsession` Channel 把“本地分支 + commit，未合并”的结果写回 Bus。

全程不依赖 GitHub PR/Issue/CI/Review，不创建 PR，不调用 `gh`。

### 1.1 必须证明的四件事

1. **Setup 可在无 GitHub 条件下 ready**：`repositoryProvider.kind: localgit` 走通，不出现隐藏的 `resolveDeployment` 或 GitHub credential helper，也不会调用真实 `gh`（`gh` 是失败 shim）；Runtime 启动主 Session/Effects/Passes（当前失败路径见 `src/app/runtime.ts:201-218`）。
2. **Fork 只加窄适配可接入**：`localsession` 用真实 `SourceKind`（无 `watch` 方法，轮询在插件入口，见 `src/sources/kind.ts:85-113`、`docs/008-cookbook.md:252-297`）、`ctx.receive`、`ctx.state`、`SourceChannel.send` 工作；新增 Source 的构建/导出/patch/KV/文档/测试约束全部满足。
3. **Agent 工作在普通本地 Git 仓库**：Worker 在共享本地仓库的 ticket worktree/分支完成提交（无 push）；`ready` 经宿主对本地仓库 ref/commit/worktree 的验证；`ready` 后 Ticket 以 `completed` 结束（`src/core/assignments.ts:99-132`）；Base 分支不被自动更新。
4. **消息闭环可重放且幂等**：Bus 重复消息不重复触发；Source 中断不推进游标；Bus/DSH 重启后按持久游标补齐；Outbox 的 `channel.send` 以消息 ID 幂等写回 Bus。

## 2. 假设与边界

### 2.1 S1 假设（已确认 / 已实现）

- **平台**：Linux / WSL2 / macOS 与 **Windows 原生**。Windows portability 工作包已完成（ADR-04 §9）；S1 完成后本机 Windows（Node v26.12.1、pnpm 11.7.0）`pnpm check` 通过（**1236 passed / 17 skipped**；61 files passed + 1 skipped / 62）。skip 为 POSIX-only service-script 15、POSIX askpass 1、POSIX mode 1。Windows 上 prepare 需 PowerShell 7（`pwsh`）；POSIX `scripts/dsh-superagent` 仍仅 POSIX，Windows 用 `scripts/dsh-superagent.ps1`/`.cmd` 或直接启动 DSH。
- **全新 `stateDir`**：localgit 部署不使用已有 GitHub 数据库；provider 标记/拒绝旧库规则按 ADR-04 §6 实现。
- **一个部署一个 Git provider**：`repositoryProvider.kind` 固定为 `localgit`；不做运行时热切换；不新增数据库 schema 版本（仅新 KV 标记）。
- **Bus 单进程、本机、单写者**：Bus 持有独立 `bus.sqlite`（WAL），不与 `orchestrator.sqlite` 合并；CLI/脚本/DSH 只经 localhost HTTP/WS 访问。
- **最小主体模型**：S1 的 Bus 主体文件至少包含两类主体——一个 `human`（如 `alice`）和一个 `agent`（如 `orchestrator`）；各自独立 token。S1 不做多人类审批/多角色 ACL，但**不允许** `from` 自报或单共享 token 让 Agent 冒充 human（这是后续协议 v1 的最小前置验证）。
- **入站通道唯一**：S1 只通过 `localsession` 的 `command` 进入；Feishu 可选但不在验收路径；GitHub Source 必须被禁用/不加载。
- **手工合并**：S1 没有自动合并、PR 绑定、分支保护或合并通知；人用本地 Git 审查/合并 ticket 分支是流程外动作。

### 2.2 S1 明确不做（Out of Scope）

- 审批队列/状态机/超时/取消（`approval_request`/`approval_response` 等不进入 S1）；`human_action`/attention 仍是现有问题答复，不是硬审批。
- SSE 流式事件、Worker `thinking/tool_call/tool_result/status/done/error` 投影、Worker 事件持久化、`Last-Event-ID` 续传。
- `threadContext`（`localsession` 线程分页上下文）——放 S2；S1 的 `command` 为显式请求，不依赖主动评估上下文。
- WS 客户端→服务端控制（`send_message`/`cancel_task`/`approval_response`）；S1 的 WS 仅服务端 ID-only wake，且只用于辅助轮询。
- 文件收件箱、Web 控制台、TUI、完整 CLI 命令集；S1 用 `curl`/测试脚本 + 可选最小 `bus send/status` 作为调用方式。
- 审计 HMAC 链、完整 DLP 规则包、指标、日志轮转、在线备份/恢复演练、P95 压测报告（S1 只做最小安全护栏，见 §3.3）。
- 本地 PR/MR/评审对象、分支合并自动关闭 Ticket、CI、自动 reviewer、本地 repository 读取（`orchestrator_eval_read` 的 file/directory 在 S1 禁用）。
- GitHub/飞书既有行为的任何变更（GitHub 模式保持默认且测试通过；Feishu 可选保留）。

## 3. S1 子系统契约

### 3.1 仓库 Provider（localgit）

按 ADR-04 的 S1 必须项完成：

- 根配置 `repositoryProvider.kind = 'localgit'` + `path/baseBranch/authorName/authorEmail`；`path` 指向**普通（非 bare）本地 Git 仓库根目录**，且仓库没有 remote URL/pushurl；`resolveLocalGit` 做只读校验（`is-inside-work-tree`、非 bare、`--show-toplevel` 等于 canonical、无 remote、base 存在、身份/写权限）；错误码 `localGit*`（含 `localGitBareUnsupported`、`localGitNotRepositoryRoot`、`localGitRemoteConfigured`）+ `repositoryChanged`。
- `Deployment` 为判别联合：`GithubDeployment` 保留 `repository`/`github`；`LocalGitDeployment` 只有 `localGit: LocalGitConfig & {canonicalPath}`，**没有同名 `repository: string`**（让所有 GitHub 假设由编译器暴露）。
- Worker 环境：localgit `worker-gitconfig` 写本地 `[user]` 身份、无 GitHub credential helper/insteadOf；`gh` 为失败 shim；`lark-cli` 按 Feishu 可选；blocked 文案 provider-neutral。
- 执行变量：`DSH_SUPERAGENT_LOCALGIT_REPO`、`DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH`、`DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME`、`DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL` 进入 `environmentOf`/prompt/prepare/settings 视图。
- localgit 提示词 profile：独立 `prompts/localgit/*.md` + profile 隔离的版本/默认/base；不注册 `skill/github`；拆分 Feishu/GitHub CLI notes；最小集见 ADR-04 §4.3。
- 工具/资源能力收窄：`orchestrator_report` 无 `pr_number`，增加 `delivery` 与宿主验证；禁用 `orchestrator_eval_read` 的 file/directory repository 读取与 `github/...` 资源；恢复/重试文案中性化；`pullEndNotices`/links 只走 GitHub 分支。
- `SourceHost.repositoryKind` + GitHub 插件在非 github 不注册/不启动 watcher；local profile 禁用 `dsh-superagent-github`。

### 3.2 最小 Bus（`local-session-bus/`）

**位置/形态**：仓库内独立子包（建议目录 `local-session-bus/`，独立 `package.json`/锁/测试命令；不把 Bus 运行时依赖加进根 bundle）。可使用 Node 内置 `node:sqlite`（仓库已用，`src/app/store.ts:2`）与 `ws` 等轻量依赖；实现一个独立进程、独立 DB。S1 不要求子包进入根 `pnpm check`，但需提供可复现的 `build/test` 脚本并在 S1 验收中运行。

**S1 最小数据模型**（可在最终 Schema v1 上扩展；不追求完整）：
- `conversations(id, created_at)`；
- `messages(id, conversation_id, thread_id, seq, from_type, from_id, kind, payload_json, correlation_id, created_at, payload_hmac?)`：PK/唯一约束保证 conversation 内 `id` 幂等、`seq` 单调；thread 使用 `(conversation_id, thread_id)`；`payload_json` S1 仅 `{text}` 等小对象；拒绝未知/超限字段（S1 可先只接受 `{text}`）；
- `audit_log(id, actor_type, actor_id, action, conversation_id, message_id, kind, timestamp)`（body-free；S1 不要求完整哈希链）。
- 无消息/订阅表与 orchestrator 的领域订阅混用；S1 无 `subscriptions`/`approvals`/`worker_events`/`dead_letters` 表。

**S1 主体与认证**：
- 启动配置：`--host 127.0.0.1 --port <port> --db <bus.sqlite> --principals <principals.json>`（或等价环境变量；`principals.json` 是可选设计，文件 `0600`）。每项 `{id, kind:'human'|'agent', token}`；token 不进日志/响应/URL。`server` 拒绝非 `127.0.0.1` 绑定。
- REST 业务端点要求 `Authorization: Bearer <token>`；由 token 查主体，服务端派生信封 `from {type: kind, id: principal.id}`，忽略/拒绝请求体里的 `from`。`/healthz` 仅返回存活布尔，不含业务数据（可不鉴权）。
- 校验 `Host` 必须为配置的 loopback host:port；任何提供的 `Origin` 必须是允许的 loopback 同源，默认拒绝跨源/`null`；S1 不接受浏览器查询参数 token。

**S1 端点**（维持最终计划形状的子集）：
- `POST /v1/messages`：请求体 `{conversation, thread?, kind, payload:{text}, correlation_id?}`，可选客户端 `id` 作为消息 ID（缺省服务端生成）；`human` token 仅允许 `kind='command'`，`agent` token 仅允许 `kind='status'|'result'`（`S1` 不接受审批/控制/未知 kind；不把非法 kind 写库）。`command` 且未给 `thread` 时服务端以该消息 id 为新线程根；其他调用必须给已存在 thread（或由服务端在同一 conversation 下校验存在）。对重复 `(conversation,id)`：同主体/同规范化 payload 返回原消息与 seq、不重复入队/wake；不同内容/不同主体返回 409（S1 至少实现此冲突语义）。插入在同一事务内分配 conversation 内 `seq`。
- `GET /v1/conversations/{id}/messages?after_seq=<n>&limit=<n>`：按 `seq > after_seq` 升序返回信封（含 `seq/from/created_at/kind/payload/correlation_id/thread`）；分页 `limit` 有上限；token 可读已配置 conversation（S1 单 conversation 或所有已存在 conversation；写权限按主体 kind 控制）。
- `GET /healthz`：存活。
- **WS `/v1/ws`（服务端→客户端只推 ID-only wake）**：握手要求 Bearer 且通过 Host/Origin 校验；消息提交并提交事务后推 `{type:'wake', conversation_id, seq, message_id}`（不含正文/kind 之外的不可信内容）；提供 ping/heartbeat；慢客户端有界丢弃，客户端必须用 REST `after_seq` 补齐。S1 可仅支持订阅全部/指定 conversation；不支持客户端发控制消息。Native Node `ws` 客户端可带 Authorization 头；不实现浏览器鉴权（S1 无 Web 控制台）。
- 最小安全护栏：正文写入前拒绝高置信度凭据模式（S1 至少覆盖计划中的 GitHub PAT/`ghp_`/`github_pat_` 形 token、PEM 私钥头、常见 `sk-` API key 测试语料）；错误/日志/审计不包含正文，不回显命中片段；拒绝超限 body（如 64 KiB）；审计仅元数据。完整 DLP/SQLite HMAC 链/保留策略不在 S1。

**S1 简化（明确记录为待还债）**：
- `seq` 初值/游标：Source 首次无 KV 游标时从 `after_seq=0` 读取（会重放该 conversation 历史；S2 改为显式初始游标/now 策略）；Bus 不在服务端保存 Source 游标或 ack（Source 是唯一游标所有者）。
- S1 的 `status`/`result` 映射：Outbox `acknowledgement`→Bus `status`，`reply`→`result`，`notice`→`status`；最终协议 v1 的 kind/矩阵待 WP1 冻结。
- 只实现单机/单进程；不做客户端并发压测的 P95 报告；不做备份恢复演练；不做浏览器控制台/SSE/审批。

### 3.3 Fork `localsession` Source（S1 最小入站/回信）

**新文件与模块**（建议）：
- `src/sources/localsession.ts`：`localsessionKind: SourceKind<LocalSessionConfig>` + Cordis 插件入口 `name='dsh-superagent-localsession'`、`inject=['orchestrator']`；导出纯映射函数供测试。顶层 `watch()` 循环是模块内部函数，不是 `SourceKind` 成员。
- 配置 schema（strict；默认不监听任何 conversation）：
  ```ts
  {
    busUrl: string,            // 仅 loopback http://127.0.0.1:<port> 或 http://localhost:<port>（拒绝其它 host/path 注入）
    tokenFile: string,         // 绝对路径；内容为 agent token 纯文本；不存入 orchestrator.sqlite
    conversations: [{ id: string, listen: 'mentions' | 'all' }], // 静态；S1 可只测一个
    pollSeconds: number,       // WS 断开/兜底轮询，默认 30，S1 测试可用小值
    failuresBeforeError: number // 默认 3
  }
  ```
  `fields` 用现有 `FieldSpec`（`text` 的 `busUrl`/`tokenFile`，`rows` 的 conversation id + `listen` select，必要时高级轮询参数）；`health: ['localsession']`；`facts` 不依赖 GitHub deployment。
- `policy`：`allowed`（Bus 主体 id，如 alice）、`fields`、`explicit`（说明：名单内 human 经 Bus 发 `command`）、`rows(config)` 每个 configured conversation 一行；`scope(meta, config)` 按 `meta.conversation` 返回 listened/observed/row。S1 只接收 human 的 `command`（服务端认证主体 kind=human）；`human=true`、`addressed='direct'`（发往 Router 的 command 视作直达；按 `listen` 可决定 observed，unlisted 需要 admission 配置才能成为 inferred）；Agent 的 `status/result` 自己在 Source 层过滤，绝不能成为 human/权威 Trigger，也绝不回灌。
- `environment` 可暂不注册（S1 的 `busUrl` 等只用于插件客户端；以后需给 eval/worker 读线程再定义）。
- 映射：`Trigger.id = key('localsession', conversation, message.id)`（`src/core/ids.ts:3-5`）；`threads:[{source:'localsession', id: '<conversation>/<thread>'}]`；`actor:{source:'localsession', id: from.id}`；`human = from.type === 'human'`；`addressed='direct'`；`at` = Bus `created_at` 经 `isoTime` 规范化；`text = payload.text`；`channel = {source:'localsession', thread: threadComposite, address:{conversation, thread: threadId, message_id: message.id}}`；`url` 可空；`meta` 只放非权威传输字段（conversation/thread/message id/kind/correlation_id/schema 版本等）。`to/kind/correlation_id` 不是 Trigger 顶层字段（`src/core/model.ts:23-39`）。
- `channel`：`allowed(address, config)` 仅允许当前配置且 enabled 的 conversation；`send(host: {commands, config: C}, message)` 通过 host 拿到当前 Source config（见 S1 核心小改），以 `message.id` 为 Bus 消息 id 发 `POST /v1/messages`（conversation/thread 来自 `channel.address`），`message.kind` 映射如上；200 且 id 相同（含重复）返回 `'sent'`；Bus 404/410（conversation/thread 永久不存在/已关闭）返回 `'gone'`；网络/5xx/超时/401/403 抛错交 Outbox 退避重试；Bus 返回 id/seq 校验一致。`link` 在 S1 返回空 URL/固定标签（无 Web 控制台）。
- `threadContext`：**S1 不实现**（S2 再做 `read` 映射 thread 聚合/ContextPart；评估可读线程上下文暂缺）。
- 轮询循环（插件 `apply` 两个 `ctx.effect`：注册 kind；AbortController 启 `watch` 并捕获为 health）：
  1. `await source.ready`；若 `!source.configured()` 不开始（但 S1 localgit Setup 成功时 configured=true；不能像 GitHub/Feishu 暗示无 GitHub 就被跳过，因为 localgit 下 Setup 已成功）。
  2. 每轮读取 `source.config<LocalSessionConfig>('localsession')`；关闭/未配置时报告 `paused/sourceOff` 并等待。
  3. 读取 `tokenFile`（不在日志输出 token；文件不可读报 health error 并按失败阈值处理）；对每个 conversation 从 `src/kv.ts` 的 typed KV 游标（如 `localsession.cursor(conversation)`）开始，`GET .../messages?after_seq=...` 分页；对每条 `command`（过滤其他 kind）映射并 `await source.receive(trigger)`；**成功接收（含 `duplicate/filtered` 返回）后再持久化推进该 conversation 游标**；同一轮中断不推进未完成项；每条可 `ctx.threads.describe` 写线程展示信息（可选）。
  4. WS `wake` 只是提示：建立/重连 WS 后立刻按游标 REST 补齐；每收到 wake 安排一次补齐（debounce/coalesce）；另有 `pollSeconds` 兜底；断线指数退避并保持 health；abort 时关闭 WS/取消 fetch 并 await 循环退出。
  5. `report('localsession', {state:'ready'|'error'|'paused',...})` 遵守 `health` 只报已声明 entry；连续失败阈值后报 error。
- **核心小改（ADR 允许）**：`SourceChannel.send` 目前只收到 `{commands}`（`src/sources/kind.ts:46-56`、`src/sources/registry.ts:95-99`；`Outbox.deliver` 调 `sources.send(receipt, commands)`，`src/app/outbox.ts:39-50`），无法按 Source 读取 Bus URL/token。S1 将 `SourceChannel<C>.send` 的 host 参数扩为 `Pick<SourceContext,'commands'> & {config: C}`；`SourceRegistry.send` 内部已有 `settings()`，用 `resolve(kind, settings.sources[kind.kind]).config` 解析当前 config 并传入，**Outbox 无需改动**；GitHub/Feishu channel 实现仍可只使用 commands（不需要 bus 配置的 Kind 不受影响），同步调整类型/测试并写 ADR。不要用模块全局变量或把 token 放环境变量 hack。
- `src/kv.ts`：新增 `localsession: { cursor: family<number,[conversation:string]>('localsession-cursor:') }`（key 名自定但只能经 KV 定义；`tests/store.spec.ts:133-145` 检查字面量散落）。
- 构建/导出/patch/文档/测试同步：
  - `tsdown.config.ts:10` 第一构建对象加 `'localsession-watch': 'src/sources/localsession.ts'`；
  - `package.json:11-21` 加 `"./localsession-watch": "./lib/localsession-watch.js"`；
  - `cordis.patch.yml` `insert` 加 `- id: dsh-superagent-localsession`、`name: dsh-superagent/localsession-watch`、`disabled: true`（默认保持关闭；localgit profile 里设 `disabled: false`）；不在根 Config 改 GitHub rows；
  - `tests/bundle-patch.spec.ts:31-32` 的精确 row id 列表加入新 row（原 5 个保持顺序，新增 localsession）；
  - `docs/007-architecture.md` Modules/Tests 表加入新模块/spec（否则 `tests/docs.spec.ts:58-67` 失败）；新增编号文档只从 `009` 起且只链接更早编号（`tests/docs.spec.ts:38-53`）；本文件与 ADR 为非编号文档，不影响编号规则；
  - `examples/profile.localgit.cordis.patch.yml`（与 ADR-04 共用示例）展示禁用 github、启用 localsession，及 root `repositoryProvider` 配置；通过 DSH 管理设置写入 localsession config（或测试脚本直接写 Store），不把 token 写进 settings 示例。
- 已核对的真实契约提醒：`SourceKind` 无 `watch` 方法；`threadContext` 不是 S1 范围；`channel.send` 需要 config；`ctx.state` 存全局 KV（`src/app/source-context.ts:47-52`），不是 Bus DB；`ctx.receive` 经 `Passes.receive` 进 Engine（`src/app/runtime.ts:157-161,194`）；不要从 `SourceContext` 拿 Store/Engine。

### 3.4 S1 场景中的消息流与结果格式

- 入站：human token `POST /v1/messages` → Bus 持久化并分派 wake；Source 拉取 `command` → Trigger（human/alice，thread 根或已有 thread）→ Engine gate（allowed + addressed direct → explicit）→ 主 Session route accept → Ticket；S1 不强求主 Session 的主动推断（Eval）路径，使用 explicit accept。
- 工单：`orchestrator_ack`（可选）经 `localsession` Channel 写回 Bus `status`（id=Outbox message.id，幂等）；最终 `orchestrator_reply` 写回 `result`；本地无 PR 绑定，ticket 结束不依赖外部 thread closure。
- Worker 交付：prepare 在普通本地仓库上执行 `git worktree add --no-track -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/heads/$DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"`（并设置 worktree 的 user.name/email）；Worker 在 ticket 目录正常 `git add`/`git commit`，提交直接更新共享仓库的 `agent/<ticket.execution.name>` 分支；**不执行 `git push`、不配置/使用 origin/remote**；`orchestrator_report ready` 带 `delivery:{branch, commit, base_branch?, base_commit?}`；宿主验证（branch=`agent/<name>`、本地仓库 ref=commit、worktree HEAD=commit 且 `git status --porcelain` 空、base 信息一致）；否则拒绝 ready。
- 主 Session 的最终结果交付给 Bus 的文本必须明确“**本地分支 `<branch>`，commit `<short SHA>`，尚未合入 `<base>`**”，不能出现 PR 链接/“已合并”/“去 GitHub 看”。人工在本地仓库用 `git diff <base>...<branch>` 审查并本地 merge（S1 流程外）；合并后由人手工 `git worktree remove`/`git branch -d`，S1 不自动清理/不改 Ticket 状态；这是 S1 已知限制。

## 4. 工作包与依赖（S1 内）

| ID | 工作包 | 依赖 | 主要交付/文件 | DoD |
|---|---|---|---|---|
| S1-0W | Windows portability 前置（**已完成**） | — | ADR-04 §9：`src/infra/platform.ts`、`src/deployment.ts`/`env`/`commands`/`dsh`/`feishu-loops`/`skill-files`/`policy` 适配、Windows `.cmd` shim + `worker-shim.cjs`、`scripts/dsh-superagent.ps1/.cmd`、跨平台测试夹具/`tests/fixtures/program.ts`、文档 | Windows 上 `pnpm check` 通过：typecheck/build 成功，1180 passed / 17 skipped（skip 为 POSIX-only，见 §2.1）；Linux/macOS POSIX 路径保持兼容 |
| S1-00 | 范围与 ADR 确认 | S1-0W | ADR-04 + 本文；评审记录 | P0 决策（无 GitHub/平台/安全级别）明确；无阻塞 S1 的歧义 |
| S1-01 | localgit provider 与 Setup | S1-00 | ADR-04 §5 步 1-2：`src/repository.ts`、`src/localgit.ts`、`src/deployment.ts`、`src/setup.ts`、`src/app/setup.ts`、`src/infra/environment.ts`、`src/infra/commands.ts`、`src/kv.ts`（provider 标记）及测试/夹具 | 普通本地 Git 仓库（非 bare、无 remote、base 存在）合法配置通过；非法/空/非 Git 目录/bare/子目录/有 remote/无 base/无写权限/身份非法各报对应 `localGit*`；无 GitHub/gh 时 Setup 成功并 configured；GitHub 默认不变；fresh localgit 可启动、旧 github 库切换拒绝 |
| S1-02 | Worker 环境、执行变量与 localgit 提示词 | S1-01 | ADR-04 §5 步 3：`execution-environment.ts`、`prompts.ts`/`context.ts`/`skill-files.ts`、`prompts/localgit/*.md`、CLI notes 拆分、`sessions.ts` skill 绑定；测试 | worker-gitconfig 有本地身份、无 GitHub helper；`gh` 失败；prompt/prepare 看到四个 localgit 变量；localgit prompt 无 PR/gh/CI 强制指令、GitHub 默认文本/版本不变；`skill/github` 不注册；Feishu CLI notes 不丢 |
| S1-03 | Runtime 能力收窄、工具/资源/面板 | S1-01、S1-02 | ADR-04 §5 步 4：`runtime.ts`、`tools/executor.ts`（`pr_number` 移除、`delivery` + verifier）、`tools/main.ts`/`tool.ts`、`assessment.ts`、`resources.ts`、`http.ts`、client 显示/路由/locales、`github.ts`/`host.ts`、恢复文案 | localgit 无 GitHub API 调用；`orchestrator_report` 无 `pr_number`、`ready` 无合法 `delivery` 被拒；`orchestrator_eval_read` 无 file/directory；`github/...` 资源/skill 不可见；面板显示 localgit path/baseBranch/author 且无 `@undefined`；`pullEndNotices` 不触发 |
| S1-04 | 最小 Bus 进程 | S1-00（可与 S1-01 并行） | `local-session-bus/` 独立子包：存储/主体/认证/`POST /v1/messages`/`GET .../messages`/WS wake/`/healthz`/最小 DLP/审计；单元与进程测试；启动脚本/README | 真实进程跑通；重复 ID/不同 payload 409；seq 单调；token 主体派生；坏 Origin/Host 拒绝；无正文审计/日志；id-only wake；重启数据保留；独立 `pnpm --dir local-session-bus test` 通过 |
| S1-05 | `localsession` Source + Channel 小改 + 打包接线 | S1-03、S1-04 | `src/sources/localsession.ts`（kind+plugin+watch）；`src/kv.ts` 游标；`kind.ts`/`registry.ts`/GitHub/Feishu channel 类型；`tsdown.config.ts`、`package.json`、`cordis.patch.yml`、`bundle-patch.spec.ts`、`docs/007` 表、`tests/localsession.spec.ts`、`examples/profile.localgit.cordis.patch.yml` | 真实插件加载/注册/清理/health；REST command → Trigger 正确映射；own agent result 被忽略；未授权/未配 Policy 被拒；游标 `receive` 后推进且中断不推进；channel.send 幂等/conflict/5xx 抛错/gone；重启补齐；构建产物可被 DSH bundle patch 加载 |
| S1-06 | 端到端走通与基线验证 | S1-01～S1-05 | 真实 Bus 进程 + 临时普通本地 Git 仓库（无 remote）+ 真实 Engine/Store/Source/Outbox + 可控 DSH fixture/scripted Worker；`tests/localgit-e2e.spec.ts`（或扩展 localsession spec）；`pnpm typecheck`、`pnpm build`、目标平台测试；S1 验收记录 | §5 场景自动通过；重复/重启无丢无重；GitHub 模式既有测试/构建不回归；`gh`/GitHub API 调用次数为 0（测试 spies/failing gh）；base 分支未变、ticket 分支有交付 commit、Ticket completed、Bus 历史含 result |

> S1 可按 01/02/03 与 04 并行；05 等 03+04；06 汇总。每个工作包先写/更新测试再声明完成；不得以 mock 生产代码代替真实 git/Bus 进程集成。

## 5. 验收场景与测试矩阵

### 5.1 自动验收（最低门槛）

**A. Provider/Setup（`tests/localgit.spec.ts`、`tests/deployment.spec.ts` 等）**
- 默认无 `repositoryProvider` → GitHub 旧行为/文本/测试不变；旧根键 `repository` 仍给 MOVED 提示。
- 合法临时普通本地 Git 仓库（`git init` + seed commit + 显式 baseBranch；无 remote）→ `resolveLocalGit` 成功，返回 canonical path/身份；`Setup` 在无 `gh`、无 GitHub token、`PATH` 无 `gh`（或 failing gh spy）时 `configured=true`，`runtime.health.runtime` ready；不会调用 `resolveDeployment` 的 GitHub 探测路径（仅可选 Feishu 的 `resolveFeishuBot`）。
- 错误：path 空/相对/不存在/非目录/非 Git 目录/仓库子目录/bare repo/损坏 repo/空 repo/配置了 remote/非法 base/不存在 base/不可写/身份缺失或非法，错误码/place 正确且无真实 gh/credential 写入（`gh` 为失败 shim）；`dubious ownership` 保留 stderr 提示。
- Worker 环境：localgit `worker-gitconfig` 无 GitHub credential helper/insteadOf、有 `[user] name/email`；`worker-bin/gh` 非零并明确提示；blocked command 文案不指向 gh；`verifyEnvironment` 正确校验；GitHub 分支 helper/gitTooOld 等既有断言不变。
- provider marker：fresh localgit 首次启动成功；fresh github 成功；旧 github 库（有 masterId 无 marker）配 localgit 被拒；localgit 库配 github 被拒；错误信息/测试覆盖（见 ADR §6）。

**B. 提示词/工具面**
- GitHub profile：现有 `tests/prompts.spec.ts`、`prompt-config.spec.ts`、`cards.spec.ts`、`model-surface.spec.ts` 中 GitHub 默认文本/工具预算/skills 断言原样通过。
- localgit profile：合成 orchestrator/worker prompt 不含 `GitHub` 操作指令、`gh `、`pull request`/`PR`、`auto-merge`、`draft PR`、`CI`/bot review/Co-authored-by 流程、`DSH_SUPERAGENT_GITHUB_*`（可保留通用词说明“不要创建 PR”之类白名单；建议按 pack 精确断言）；包含本地分支、git commit（明确**不 push**）、不 reset/base、ready/blocked/dropped 语义；`skills()`/`builtin`/`preview`/`prompts/defaults` 不含 `skill/github`；Feishu skill 仍含 lark-cli 且不含 gh；profile 版本键/历史/GitHub override 不串线。
- 工具：localgit `orchestrator_report` schema 无 `pr_number`，传 `pr_number` 被 strict 拒绝且 `Commands.api` spy 未被调用；`pr_number` 字段在 localgit 下从描述中消失；`orchestrator_eval_read` 无 file/directory；`orchestrator_read` grammar 不含 `github/...`；访问 `github/...` 返回明确错误；`pullEndNotices`/GitHub API spy 0。
- 客户端/HTTP：`GET state`/`GET prompts` localgit 形状正确；Deployment 页显示 path/baseBranch/author 无 `@undefined`；localgit setup error 显示在 Deployment 页并有可读文案；无 GitHub Source 卡片（新 stateDir 无该实例）。panel fixtures 同步。

**C. 最小 Bus（`local-session-bus/` 测试）**
- 真实独立进程 + 临时 DB：启动/关闭；非法 host 拒绝；`/healthz` 可达；无 token/错 token 401；human token 发 `command` 成功，agent token 发 `command` 403/400；agent 发 `status`/`result` 成功；请求体伪造 `from` 被忽略/拒绝；坏 Origin/Host 403。
- 幂等：同 `(conversation,id)` 同主体同 payload 返回原消息/原 seq，不增加 seq、不重复 wake；不同 payload/不同主体 409；`seq` 在并发/重复提交下单调且唯一；thread 新根/已有 thread 规则；分页 `after_seq` 不丢不重；body 大小上限/未知 kind 拒绝。
- 安全：高置信度凭证样本被拒且不出现在响应/日志/DB/审计/错误；审计行仅元数据；WS wake payload 无 text（精确字段白名单）；慢/未连接客户端不影响 REST 提交；服务重启后消息与 seq 保留。
- WS 重连：ws 断开期间写入，重连后 REST after_seq 读到全部；wake 仅提示。

**D. `localsession` Source（`tests/localsession.spec.ts`）**
- 使用真实 `SourceRegistry`/`Engine`/`Store` 或按 `docs/008-cookbook.md:357-411` 的 host fixture：消息 → Trigger（id 稳定、thread composite、actor/human/addressed、text、channel、meta）；own agent `status/result` 被忽略；非 configured conversation 忽略/过滤；allowed alice direct command 成为 explicit candidate（或经测试 route accept）；unlisted 按 Policy/admission 不成为 explicit。
- watch 循环：首轮从 0 拉取；`receive` 成功后才写 KV cursor；模拟中途失败/abort cursor 不前移；重启从 KV 游标补齐，重复触发由 Engine id 去重；WS wake 触发补齐，WS 断开时周期轮询兜底；健康 ready/paused/error 阈值；清理 abort 后无悬挂定时器/WS。
- channel.send：用 `message.id` 发 Bus，ack/reply/notice→status/result/status 映射，200 重复返回 sent；404/410→gone；5xx/网络/401/403→throw；body/from 正确；token 来自 `tokenFile` 不写入 settings/log；`SourceChannel.send` 签名改动后 GitHub/Feishu 发送测试仍过。

**E. S1 端到端（`tests/localgit-e2e.spec.ts` 或扩展）**
- 真实 Bus 子进程（临时端口/临时 DB/主体文件）+ 真实临时普通本地 Git 仓库（seed main + 一个 seed commit、无 remote）+ 真实 Engine/Store/Source/Outbox + 现有 DSH fixture/scripted worker（测试中不调用真实模型也可；手动 smoke 可选真实 DSH profile + 模型）。以环境变量/`PATH` 确保无 `gh` 或让 `gh` 调用失败并记录。
- 场景：human POST command → wake → Source Trigger → route accept（测试驱动主 Session 接受 explicit candidate）→ Ticket/Assignment → prepare 在本地仓库创建 ticket worktree/分支 → Worker（测试脚本/真实 worker）在目录中修改文件、`git commit` 到 `agent/<name>`（不 push）→ `orchestrator_report ready` 带 delivery → 宿主验证通过 → ticket `completed` → Outbox Channel 写回 Bus result；bus 历史 = command + 可能有 ack status + result；result 文本含 branch + short SHA + 未合入 base。
- 反例：错 commit/脏工作区/错 branch/缺 delivery/只改了另一个分支的 ready 被拒且 ticket 不 completed；重复 human message 不重复触发/Ticket；Source 重启/中断不会重复处理同一 command；Bus 重启后继续；Outbox 在 Bus 已收但未 settle 的重复 POST 返回原消息不重复 result；base ref 未被自动更新；断言 `gh`/GitHub API 调用计数为 0。
- 人工步骤（若真实 DSH 模型可用）：按 `examples/profile.localgit.cordis.patch.yml` 配 profile，启动新 Bus + DSH，用 curl 发 command，观察 Ticket/Worker，人工验证分支提交并手工合并；记录在 S1 验收记录（可选项，不阻塞自动 E2E）。

### 5.2 S1 完成标准（DoD）

- 上表 S1-0W、S1-01～S1-06 的 DoD 全部满足；§5.1 A-E 自动用例通过；`pnpm typecheck`、`pnpm build` 通过；Linux/WSL2/macOS 与 Windows 原生均以 `pnpm check` 为门槛（Windows 显式跳过 POSIX-only service-script/askpass/mode 测试，不算通过）。S1 完成时（复核修复后）Windows `pnpm check`：**1236 passed / 17 skipped（1253；61 passed +1 skipped files / 62）**，Bus 子包 **32 passed / 1 skipped（33 tests）**。
- 端到端自动场景全绿且证明无 GitHub/`gh`/网络依赖；Bus/DSH/local repo 重启恢复测试通过；重复消息/重复 outbox 不产生重复副作用。
- 文档：ADR-04、本 S1 文档、localgit profile 配置/启动/排障说明、`docs/007` 模块/测试表、`tests/bundle-patch` 同步。
- 明确记录 S1 未完成项（S2+）：`threadContext`、SSE/Worker 事件、审批、控制/取消、完整 DLP/审计链、Web 控制台/TUI、指标/备份、本地 PR 审查流、多 conversation/多主体 ACL；Windows 原生 portability 已完成（S1-0W），POSIX-only 服务脚本不在此列。

## 6. 风险与待确认

- **真实模型/Worker 不在自动测试中**：现有测试多用 mock DSH host；S1 自动 E2E 用真实 Bus + 真实 git + 真实 Engine，Worker/主 Session 用脚本化或现有 fixture 代替 LLM；需在验收记录中区分“自动化合同测试”与“真实模型手动 smoke”，不要把 mock 结果说成完整产品验收。
- **`SourceChannel.send` 核心签名改动**：需 ADR 记录并更新 `kind.ts`/`registry.ts` 与相关类型/测试（Outbox 不变）；这是 S1 唯一计划外核心接口改动（另有 localgit provider 的核心改动）。
- **`delivery` 验证的实现路径**：`orchestrator_report` 需要异步调用 git 校验（`runAsWorker`/子进程）；不要在 tool 层直接同步阻塞 DSH 事件循环；验证器应接受 `signal` 并在 Tool 执行内 await。若实现困难，S1 至少保留 `delivery` schema 并在测试/宿主中先做只读 git 校验，不得退化为只信 summary。
- **Bus 子包与根依赖**：独立子包需明确 Node 版本、`ws` 依赖、启动/测试命令；不要影响根 `pnpm-lock`/bundle 的构建。S1 需在 Linux/WSL2/macOS 与 Windows 原生上可运行；Windows 上 Bus 的 token 文件权限需用当前用户 ACL/DPAPI 或明确的 NTFS 权限，不要依赖 POSIX `0600` 生效；进程停止用跨平台 Node/HTTP 而非 POSIX 信号/脚本。Worker 启动器 `scripts/dsh-superagent.ps1` 是轻量版，不等价于 POSIX 控制器的 tmux/退出码行为。
- **协议兼容性**：S1 的 minimal kind/seq/thread 规则只是最终协议 v1 的子集，必须在 S1 结果评审后再冻结 WP1，不要把 S1 实现直接当最终 schema。
- **状态目录误用**：若为了省事跳过 provider 标记/共用旧 stateDir，会把旧 GitHub tickets/outbox/提示词拖入 localgit，可能尝试向 GitHub 投递；S1 至少按 ADR-04 §6 实现标记并在测试中覆盖。

## 7. S1 实现与验收记录（2026-12-18）

### 7.1 工作包完成情况

- **S1-0W / S1-00**：前置 Windows portability 与范围/ADR 已确认并实现（ADR-04 §9）。
- **S1-01 localgit provider/Setup**：已实现 `src/repository.ts`、`src/localgit.ts`、根 `repositoryProvider`、判别 `Deployment`、`resolveLocalGit`、Setup 环境/identity/marker；`tests/localgit.spec.ts` 23 tests。
- **S1-02 提示词/环境**：`prompts/localgit/` 15 个英文文件 + `Prompts` profile 隔离与团队默认；四个 `DSH_SUPERAGENT_LOCALGIT_*` 变量进入 env/prompt/prepare；Feishu/GitHub 文本按 profile 隔离。
- **S1-03 运行时/工具/面板**：localgit 下 `orchestrator_report` 无 `pr_number`、新增 `delivery` 与真实只读 git 校验、`orchestrator_eval_read` 禁用 file/directory、`github/...` 资源与 GitHub skill 隐藏、`policy_sync` 无 syncable Source 时隐藏、HTTP/客户端 `accounts.provider` 判别显示与 setup 错误路由、恢复文案中性化。
- **S1-04 最小 Bus**：`local-session-bus/` 独立子包（Node ESM + `node:sqlite` + pinned `ws@8.18.3`）已实现并测试（见 `local-session-bus/README.md` 与 ADR-04 §10）。
- **S1-05 localsession Source/打包**：`src/sources/localsession.ts`、KV 游标、`SourceChannel.send` 获得 `config`（`kind.ts`/`registry.ts`，Outbox 未改）、coverage 的 build/exports/patch/profile 示例与真实 Bus 测试。
- **S1-06 E2E**：`tests/localgit-e2e.spec.ts` 4 个测试真实运行 Bus 子进程、本地普通仓库/worktree/commit、Runtime/Engine/Store/Source/Outbox、`orchestrator_report` delivery verifier 与回信；覆盖 happy path、纯 REST 补齐/中断重试/重复幂等/Source 重启、Bus+Runtime 重启、ready 反例（缺 delivery、错 branch、错 commit、脏 worktree、错 base）。

### 7.2 最终验收（lead 独立复跑，Windows / Node v26.12.1 / pnpm 11.7.0）

| 命令 | 结果 |
|---|---|
| `pnpm check` | **通过（exit 0）**：typecheck 通过；test **61 passed + 1 skipped files（62）**，**1236 passed / 17 skipped（1253）**，约 122s；build 通过（生成 `lib/localsession-watch.js` 等） |
| `pnpm --dir local-session-bus check` | **通过**：build 通过；**32 passed / 1 skipped / 0 fail（33 tests）**（skip 为 POSIX-only 权限测试） |
| 跳过项 | 17 个显式 POSIX-only：service-script 15、POSIX askpass 1、store mode 1；不算通过 |

E2E 断言证明：Bus 历史为 `command(seq1) + ack status(seq2) + result(seq3)`；result 文本含本地分支、短 SHA、尚未合入 base，不含 PR/已合并/GitHub 字样；base SHA 未变；ticket 分支有交付 commit；无 `gh`/`api` 调用；重复 result POST 幂等不新增消息；ready 反例（含零交付/空提交）不把 ticket 标为 completed。

### 7.3 已知偏差 / 遗留（与 ADR-04 §10 对应）

- **独立复核修复**：① P1 零交付/空提交已修复：`verifyLocalGitDelivery` 始终以配置 baseBranch 求 merge-base，要求 commit≠merge-base 且 `git diff --quiet merge-base commit` 退出 1（有净变更）；`tools.spec` 与 E2E 已加真实 git 反例。② P2 Bus 锁竞态已修复：锁改为 SQLite advisory lock（独立锁库、`BEGIN IMMEDIATE` 持有至进程结束、内核释放），新增并发冷启动/旧锁迁移测试。③ P2 localgit Setup git probe 继承 `GIT_*` 污染已修复：新增 `gitProbeEnvironment`/`localGitProbe` tombstone 隔离，remote 检查 `--local`，并加真实污染测试。
- **S1 剩余已知债**：已验证的 `delivery` 结构尚未持久化到 Assignment.report/Ticket；最终结果“分支+短 SHA+未合入”文案由 localgit prompts 约束（自动化 E2E 的主 Session 为脚本化回复），重启后主 Session 仅能从 summary 取；S2 可持久化并校验/附加 result。Windows 下 Bus 被强杀不走优雅关闭（SQLite WAL 恢复；残留 port-file 需按 pid 匹配；新锁无需 stale 回收）。独立复核曾列出的其余 P2（无真实模型 smoke、本地仓库共享 `.git` 非隔离等）保留在验收限制中。
- Bus S1 契约细节（POST 新建也返回 200、`next_seq` 是页游标、`from` 字段被拒、未知 conversation 空页、无 410 等）记录在 `local-session-bus/README.md` 与 ADR-04 §10.3；这是 S1 子集，不应直接当作最终协议 v1。
- `SourceHost.repositoryKind` 类型可选以兼容旧 fixture（Runtime 始终赋值）；localsession WS 用 Node v26 全局 WebSocket 的 `{headers}` 形式，REST 轮询兜底；未加根运行时依赖。
- localgit 下 `accounts.provider` 为新判别字段，旧 `accounts.repository/agent` 保留为兼容（localgit 为 null）；localgit prompt key 在 `prompts.ts` 内派生，`src/kv.ts` 只新增 localsession 游标/provider marker；旧 stateDir 的 GitHub orphan Source 卡片未做视图过滤；Feishu syncable 在工具注册后变化不重新注册 `policy_sync`。
- **未做真实模型/真实 DSH 进程的手动 smoke**：自动 E2E 使用真实 Bus + 真实 git + 真实 Runtime/Engine/Store/Source/Outbox，但 MCP/LLM 部分由脚本化 fake DSH host/worker 代替；不能把自动测试结果称为真实模型产品验收。
- S1 范围外仍包括：`threadContext`、SSE/Worker 事件、审批、WS 控制/取消、Web 控制台/TUI、文件收件箱、指标/日志轮转/备份恢复、本地 PR 审查流、多 conversation/多主体 ACL、真实 GitHub/Feishu Windows 账号 smoke、真实模型 smoke。

### 7.4 S2 已处理的 S1 欠账（2026-12-19）

S2 已实现 `localsession.threadContext` 与首轮游标策略（`initialCursor` 默认 `latest`），并持久化已验证的 `delivery`（`Assignment.report.delivery`）、在 resources 暴露、在 localgit result 回复上由宿主追加确定性 footer；Bus 同步升级到 schema v2（迁移、`schema_version`、thread/head 查询、worker events + SSE、死信、审计 hash）。详见 [Local Session Bus S2 验收](local-session-bus-s2-acceptance.md) 与 ADR-04 §11。S1 §7.3 中“delivery 未持久化/threadContext 未实现”的欠账已关闭；其余（真实模型 smoke、审批、WS 控制、CLI/Web、备份指标等）仍属后续工作。
