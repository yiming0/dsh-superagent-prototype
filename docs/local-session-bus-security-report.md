# Local Session Bus 安全测试报告（S1–S5 实现现状）

- **日期**：2026-12-19
- **范围**：`local-session-bus/**`（独立 Bus 进程）与 fork 侧 `localsession`、Worker 事件桥、协作式审批工具、localgit provider 的信任边界。
- **性质**：对已实现控制与自动化测试证据的整理，不是第三方渗透测试或认证报告；未运行真实模型/真实 GitHub/Feishu 账号的端到端安全验证。

## 1. 信任边界与资产

- **单机 local-first 部署**：Bus 与 DSH、Worker、operator 在同一台机器的同一 OS 用户下运行。Bus 监听 `127.0.0.1` 的随机/指定端口；不面向网络。
- **资产**：Bus SQLite（messages、worker_events、dead_letters、approvals、audit）、principals/token 文件、Backup 文件、DSH stateDir（localgit gitconfig、worker shim、tokenFile 路径）、本地 Git 仓库与 worktree。
- **信任假设**：同 OS 用户下的进程彼此不能作为安全边界（Worker 与 operator 共用 OS 用户、可读 stateDir、可调用 git、可访问 token 文件）。威胁模型主要针对**本机上的其他浏览器/网页、被投递到消息/审批/事件中的恶意内容、误用时写错操作者/错角色、外部网络请求**。
- **外部网络**：Bus 不发任何外联；除 loopback HTTP/WS 外无出站调用。Worker 通过正常工具访问网络仍受 DSH 权限与 Policy 约束（`danger-full-access` 属现有预设）。

## 2. 已实现的控制与测试证据

### 2.1 传输与来源校验

| 控制 | 实现/证据 |
|---|---|
| 只监听 loopback | `cli.mjs`/`config.mjs` 只接受 `--host 127.0.0.1`，其他 host 退出 2；真实测试 `cli.test.mjs`。 |
| Host allowlist | 只接受 `127.0.0.1:<port>` 或 `localhost:<port>`（实际端口）；伪造 Host/错端口 → 403 `forbidden_host`。`http.test.mjs`、`sse.test.mjs`、`ws.test.mjs`。 |
| Origin 同源 | 若提供 Origin，必须严格等于 `http://<Host>`（含 null/跨源/跨端口/https 拒绝）；无 CORS 头。 |
| 无 URL token | REST/WS/SSE 只接受 `Authorization: Bearer` header；query 里的 token 不被接受；token 不进 URL/日志/错误。 |
| SSE/WS 升级同校验 | `/v1/events`、`/v1/ws` 升级均先鉴权与 Host/Origin 校验；失败返回 JSON 401/403/404，不泄露细节。 |

### 2.2 主体、角色与授权

- `principals.json` → 主体 `{id,kind:'human'|'agent',token}`；主体由 token 哈希查表（内存仅存 hash），`from` 字段被拒绝（400 `forbidden_field`），消息/事件/审批的 requester 均由服务端从 token 派生。
- 消息 kind 角色：human 只能 `command`；agent 只能 `status`/`result`；已知但不允许 → 403 `forbidden_kind`；未知合法 kind → 202 死信（不再当成功指令，仍需字段校验/DLP，不触发 wake）。
- 审批：创建仅 agent（human→403 `forbidden_role`）；决定仅 human；取消仅 human 或 requester agent（其他 agent→403）；`decide` 幂等但仅同 human+同 decision+同 note，其他终态/其他 human→409。`approval_response`/`cancel_approval` 经 WebSocket 走同一核心。
- 审批工具（fork）：仅当 ticket 有 `localsession` 渠道且运行时 localgit+localsession 启用时注册；`orchestrator_check_approval` 校验 `correlation_id === ticket.id`；工具结果不泄露 token；审批不自动完成 ticket。
- 消息幂等/冲突：同 `(conversation,id)` 同主体同 payload → 原信封；不同主体/内容 → 409；死信与 message 共享命名空间（双向 409，replay 唯一豁免）。避免“同 ID 不同内容被当旧请求成功/他人消息被回传”。
- `worker-events`：仅 agent；thread 必须已存在于同 conversation（不能借事件新建线程/注入未订阅会话）；payload canonical ≤16 KiB；DLP。
- 审批校验：thread 必须已存在；summary ≤1000；action canonical ≤16 KiB；`ttl_seconds` 上限；过期 lazy + sweep 由 version CAS 保证单一终态。

### 2.3 输入校验与资源上限（拒绝明显滥用/意外）

- HTTP JSON body 64 KiB 硬上限（>64KiB 到 4MiB 先 drain 再 413）；text ≤16384 UTF-16 units；`correlation_id` ≤128 无控制字符；ids 有 `ID_PATTERN`。
- SSE/事件分页 50/200；WS wake payload 只含 4 字段；SSE 连接默认上限 64、心跳 15s、慢客户端 >1MiB 断开、单帧事件 payload ≤16 KiB；WAL/DB 单写者。
- WS 控制（S4）：入站文本帧 ≤64 KiB（>64KiB 发 `message_too_large` 后 close 1009；超过 ws 硬上限直接 1009）；每连接 FIFO 在途 ≤8（超出 `too_many_requests`，不执行）；二进制帧/坏 JSON/未知 type → 安全错误响应不关连接/不崩；`request_id` 只回显，不是幂等键（重复会再次走业务幂等规则）；`cancel_task` 返回 `unsupported_operation`。
- `GET /v1/events` 的 cursor 连续性判定基于 `MIN(event_seq)>cursor == cursor+1`，可检测 TTL 中间空洞与 ahead cursor（resync_required）；SSE 相同规则；客户端 busctl/console 显示 resync 警告。
- `GET /v1/conversations?after=` 经 ID_PATTERN+DLP 校验（400 invalid_after，不把原始输入写日志/回显）；原始 path/query 从不进入日志。

### 2.4 凭证与敏感内容（高置信度 DLP）

- 写入前扫描：GitHub token 前缀（`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`、`github_pat_`）、PEM 私钥头、`sk-` 类测试样本等；命中 422 `dlp_rejected`，**不落库、不写审计、不 wake、不重试**；错误文案静态无命中片段；日志只记 code。
- 覆盖面：messages（text/id/correlation/conversation/thread/kind）、worker-events（canonical payload/ids/correlation）、dead letters（含 payload）、approvals（summary/action canonical/ids/correlation；decide note；cancel reason）。测试含 DB/-wal/-shm/audit/日志原始字节金丝雀扫描：消息、事件、死信、审批全生命周期 marker 均不出现。
- Worker 事件桥（fork）：payload 每事件 ≤4096 UTF-8 bytes 截断（含 `…[truncated]`）；只发 ticket 关联 Worker Session 的事件；不发 orchestrator/subagent 事件；不发送 token；Bus 422/非 2xx 丢弃不重试。
- Worker 环境（localgit）：worker gitconfig 无 GitHub credential helper/insteadOf；`gh` 为失败 shim；blocked 命令 provider 中立；`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM` 隔离；`gitProbe` 用 tombstone 隔离宿主继承的 `GIT_*`/`GIT_CONFIG_*`。
- DLP 是**高置信度模式**，不做解码/嵌套编码/熵/图片/压缩扫描，有误报/漏报；`payload_hash` 为未加盐 SHA-256（低熵正文可被猜测），不是 HMAC。

### 2.5 审计、日志与证据

- 日志（stderr JSON）：只含时间、route 模板、status、code、duration、actor（kind:id）、有限字段（conversation/message_id/seq/kind/…），**不含正文、token、query 原始串、审批 summary/action/note/reason、request_id**；请求路径不落日志；内部错误只记 `error_code`。
- 审计（SQLite `audit_log`）：`message.created`、`worker_event.created`、`dead_letter.received`、`dead_letter.replayed`、`approval.requested`、`approval.decided`、`approval.cancelled`、`approval.expired`；仅元数据 + `payload_hash`（SHA-256 over canonical stored payload，按动作不同覆盖 text/action+summary/decision+note/reason）；无审计读 API（仅 DB 访问）。
- 幂等重复、409、DLP 拒绝、403、校验失败不写审计/不增版本。
- 挂起审批 lazy expire（读/决定/取消/列表/幂等 create 前）与后台 sweep 都经 version CAS，只审计/增版一次。

### 2.6 浏览器控制台（`/console`）

- 静态壳无数据；无 Bearer 只能拿 HTML/JS；任何 API 调用要求 `Authorization: Bearer`；token 存 `sessionStorage`（不进 URL/localStorage）；登录后由用户粘贴 token。
- CSP：`default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`；`X-Content-Type-Options: nosniff`；`Referrer-Policy: no-referrer`；`Cache-Control: no-store`；无第三方 CDN/fetch 外部 URL。
- 所有动态内容 `textContent`/`createElement` 渲染（不含 `innerHTML` 写入用户数据）；HTML 不含嵌入 conversation/message 数据。
- 无 TLS：控制台只应在同一台机器用 `http://127.0.0.1:<port>/console` 使用；token 为 Bearer 明文传输于 loopback，浏览器扩展/本机其他进程可见风险未消除。

### 2.7 备份与恢复

- `bus-backup.mjs backup`：只读连接 `VACUUM INTO` 临时文件 → fsync → 校验 → 原子 rename；不触碰源库/锁；`--out` 指向源或 sidecar/锁 → `invalid_output`；拒绝覆盖已有 out（除非 `--force`）；备份是完整明文 SQLite（无加密）。
- `verify`：只读 `integrity_check`、`user_version==3`、必需表、`schema_migrations` 连续 1/2/3；缺失/损坏/版本不符 exit 1，stdout 空。
- `restore`：只读校验备份 → 检测 `<db>.lock` 是否被 Bus 持有（`bus_running` 拒绝）→ 临时文件复制+校验 → 清理旧 sidecar → 原子替换（Windows fallback）；目标存在须 `--force`；不修改备份文件。
- 运维手册要求备份文件/恢复目标按 OS 权限保护（备份含全部消息正文与审批摘要）。

### 2.8 Worker 事件桥与审批工具的隔离

- Worker 事件桥仅 localgit provider + localsession Source 启用且 busUrl loopback + tokenFile 为绝对路径时构造；GitHub/Feishu/未配置时零网络调用（测试 spy）。
- 桥按 `ticketOfSession` 识别 Worker Session；只处理该 ticket 的 localsession 渠道地址；busy 时丢弃（有界队列）不影响 Worker；token 不写日志/错误。
- 审批工具只在 Worker executorTools 中、且 ticket.channels 含 localsession 时存在；主 Session 永不添加；GitHub/无 localsession/Feishu ticket 无工具且零网络调用。
- 审批 id 稳定派生 `ar_<sha256(ticketId+summary+canonical action)>`：重试幂等，不产生重复 pending；summary/action 改变 → 不同 id。
- **协作式审批不是硬审批**：宿主不会拦截未经请求的工具调用；`orchestrator_request_approval` 只是请人确认的流程工具；批准不扩大 Policy 范围、不完成 ticket；Worker 仍受 `danger-full-access`（现有预设）执行权限约束。

### 2.9 S6 DSH 硬审批（opt-in `approvalMode:'ask'`）

- **强制点**：DSH `ctx.approval` seam（`tools/pre-execute` 返回 `ask` → DSH 工具管道调用 `ctx.approval.request` → `approval/request` waterfall answerer → 仅 `allowed-once` 才 dispatch）。Runtime 注册 pre-execute listener：对“有 localsession 渠道的 Worker ticket”的 agent（沿 `agent.session.header.parentSession` 回溯到所在 Worker，最多 8 跳，含子代理）除 `orchestrator_*` 外的所有工具返回 `{kind:'ask', reason, displayReason}`。`Sessions.ensure` 在 `permissionPresets.set(session,'danger-full-access')`（approval preset `never`）之后调用 `ctx.approval.setPolicy(agent,'ask')`；`preExecute` 亦幂等调用 `setPolicy(agent,'ask')`；install/refresh 对现有 live agents 重新 apply policy（含子代理）。Settings 保存 localsession 设置后 `HardApprovals.refresh()`，运行时从 disabled/未配置→enabled 也无需重启即生效（否则修复前为 fail-open）。
- **默认 off**：localgit 下仍会安装 pass-through listeners（为支持运行时启用），但 `enabled()` 为 false → 一律 `next()`，不 `setPolicy`、不建审批、零网络；非 localgit 不安装 listener。`ask` 需要 localgit + localsession enabled + 合法 loopback busUrl + 绝对 tokenFile。启用后不再有“Worker 未请求审批即可执行工具”的路径（除 `orchestrator_*` 协调工具与不属于本 fork Worker 的 agent）。
- **一次性授权**：每个新的 `approval/request` 在 Bus 新创建审批，id 为 `hr_<uuid>`（fresh），不复用旧的 approved/rejected/expired 审批；`approved` 仅映射为本次调用的 `allowed-once`。`callId` 不再作跨请求幂等键。销毁/取消时对 pending 的 Bus 审批 best-effort `cancel`；关闭窗口 qualifying Worker 的 pre-execute 返回 `{kind:'cancel'}` 而非放行。协作式 `orchestrator_request_approval` 仍保留内容派生 `ar_<sha256>` 幂等 id（非硬边界，不执行工具；terminal 重放返回当前状态）。
- **可见性与脱敏**：`tools/pre-execute` 的 `exec.arguments` 生成有界预览（敏感 key/凭据 pattern → `[redacted]`；每字符串 ≤400、对象 ≤24 key、数组 ≤12、深度 ≤4、总 ≤1500 字符带 `…[truncated]`），经 256 条/TTL 5 分钟内存表一次性传给 answerer，写入 Bus summary 与 action.arguments_preview；Bus DLP 仍扫描 summary/action（命中 422 → answerer 返回 `unavailable` fail-closed）。console 审批卡与 `busctl approvals show` 可看到 action 预览。预览是启发式脱敏、可能截断；不含未序列化/非 arguments 信息；无参数时为 null。
- **失败关闭**：Bus 不可用/创建失败/GET 失败/超时/异常 → `unavailable`（DSH 拒绝执行）；`req.signal`/lifetime/stop → `cancelled`；到期 → `cancelled`；只有 `approved` → `allowed-once`。日志只记 toolName/approvalId/outcome，不含 token、参数、reason/summary。
- **边界**：依赖真实 DSH `ctx.approval` 服务（缺失时 DSH 自身对 `ask` fail-closed deny，`applyPolicy` no-op）；子代理需沿 `parentSession` 能在 `ctx.agents` 找到父链（断链/父卸载的少数组件不拦）；S8 已在真实 DSH 0.3.0-rc.4 + 真实模型 + 真实 Bus 上验证 9 次 hard approval（人工 `busctl approvals decide`，非浏览器点击；见 [真实环境验收](local-session-bus-real-environment-acceptance.md)）；未实现到期前重复提醒/多审批人/quorum；`subagent` 委派本身也被 ask（若有父链）。
- **审批通知（S7）**：WS `type:'approval'` 帧只含元数据 9 字段（event/approval_id/approval_no/status/conversation/thread/version/updated_at），无 summary/action/arguments_preview/note/reason/token；仅对已认证连接广播；仅 COMMIT 后一次；幂等/回滚/冲突/403 不广播；`approval_event` 日志只含 id/no/event/status/version。慢连接 `bufferedAmount>64KiB` 时可能丢帧（best-effort hint，无 ack/replay；REST 列表是 source of truth）。未做到期前重复提醒/多审批人/quorum；无审批 SSE。

## 3. 自动化测试对安全属性的覆盖（代表性）

- `local-session-bus/test/http.test.mjs`、`v2.test.mjs`、`sse.test.mjs`、`ws.test.mjs`、`ws-control.test.mjs`、`approvals.test.mjs`、`clients.test.mjs`：Host/Origin、Bearer（含 query token 拒绝）、角色矩阵、字段/边界校验、DLP 金丝雀、死信、审批权限/状态机/并发、日志/审计无正文、SSE/WS 限额、console 头/CSP、conversations after 校验、WS 控制帧限制（真实 Bus 子进程 + 真实 HTTP/WS/SSE）。
- `tests/environment.spec.ts`、`tests/localgit.spec.ts`、`tests/runtime.spec.ts`、`tests/tools.spec.ts`、`tests/worker-events.spec.ts`、`tests/localsession.spec.ts`、`tests/localgit-e2e.spec.ts`：localgit 环境隔离/gh 失败 shim/无 GitHub 凭据、worker 事件只发 Worker/截断/失败不影响、审批工具权限/所属校验/幂等、本地 worktree delivery 校验、端到端无 gh/api 调用、token 不泄露。
- `tests/hard-approvals.spec.ts`（8 tests）：off pass-through、Worker/子代理（真实 parentSession）工具 ask、`orchestrator_*`/主 Session/Feishu worker/非 localsession 不拦、policy 在 preset 之后设 `ask`、fresh `hr_<uuid>` grant（同 (tool,callId) 第二次重新审批）、参数预览脱敏/截断、approved/rejected/expired/cancelled/unavailable 映射、abort/dispose 取消 Bus pending、Settings 运行时启用不重启生效、shutdown 窗口 cancel。
- `tests/store.spec.ts`/`tests/service-script.spec.ts` 的 POSIX 权限位测试在 Windows 显式 skip（17 skipped），未计为通过。

## 4. 残余风险与尚未实现项

| 项目 | 现状/风险 |
|---|---|
| 传输加密 | 无 TLS（loopback HTTP/WS/SSE 明文）；仅适合同一台受信机器。 |
| 主体隔离 | 所有已认证主体可读所有 conversation/审批；任意 human 可 decide/cancel 任意审批；无 conversation ACL、无审批人名单/quorum；同 OS 用户进程可读 Bus DB、token 文件、DSH stateDir、本地仓库（非隔离边界）。 |
| 令牌管理 | 无 token 轮换/吊销/过期；principals 文件明文 token；POSIX 过宽权限仅警告；Windows 需手动 ACL（无 DPAPI/凭据管理器中转）。 |
| 限流/滥用 | 无速率限制/配额/背压配额（除 body/SSE/WS 帧/连接数上限）；loopback 本机可信主体可大量写入。 |
| DLP | 高置信度模式；不解码/不解压/不扫图片；误报/漏报；无规则版本/申诉；`payload_hash` 非键控 HMAC、无防篡改审计链。 |
| 审计 | 无外部只追加/远程取证；DB 管理员可改审计；无 retention/归档。 |
| 审批 | S6 硬审批（opt-in `approvalMode:'ask'`）已接入 DSH `tools/pre-execute` ask → `approval/request` answerer → Bus 审批，Worker（含子代理）除 `orchestrator_*` 外的工具阻塞至人工决定；默认 off 为 pass-through。S7 增加 WS 审批元数据通知与 `busctl approvals watch`。仍是**可选**而非默认强制；未做到期前重复提醒/多审批人/quorum/撤回委托；未做真实 Desktop DSH 人工点击验证；参数预览为有界启发式脱敏；断链子代理/其他 agent 不拦；协作式工具保留内容幂等语义。 |
| 浏览器安全 | 无 cookie 会话/CSRF（Bearer 存 sessionStorage）；无多用户；token 需人工粘贴；无第二因素；静态资产无 SRI（同源内联常量，非外部）。 |
| Worker 事件 | 对 DLP 422 依赖非 2xx 丢弃（无专门自动化测试，风险低）；事件 TTL 1h，无跨重启补投；thinking 文本发送到本地 Bus（本机同 OS 用户可读）。 |
| 运维 | 无 CI 强制安全回归；无外部监控/告警集成；备份无加密/轮转/异地/时间点恢复；Bus 被强杀依赖 SQLite WAL 恢复（锁由内核释放）。 |
| 供应链 | 唯一依赖 `ws@8.18.3` pinned；无依赖漏洞扫描/SBOM 流程；Node 内置 SQLite 依赖运行时版本。 |

## 5. 结论

本地单机 threat model 下，已实现的核心控制（loopback 绑定、Host/Origin、Bearer 角色矩阵、严格校验与大小上限、DLP 金丝雀、body-free 日志/审计、审批 human-only 与 S6 opt-in DSH 硬审批、WS 控制限额、console CSP/textContent、备份校验与运行中保护）均有自动化测试证据；S1–S3、S6 独立复核发现的 P1/P2 已修复。该系统**不是**面向不可信本机多用户/公网的多租户安全网关：硬审批仍是 opt-in 且只有协作式 answerer、未做真实 DSH 人工点击验收；缺 TLS、ACL、限流、HMAC 审计链、token 轮换与真实环境/渗透测试。在把这些列为后续工作或接受为残余风险前，不应将其暴露到 loopback 之外或用于不可信多用户环境。
