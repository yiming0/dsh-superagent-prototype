# Local Session Bus 真实环境验收记录（S8，2026-12-21）

本文记录在**真实 DSH Desktop 安装的 CLI 运行时 + 真实模型 + 真实 Local Session Bus + 真实本地 Git**上的端到端验收。
与 [最终验收记录](local-session-bus-final-acceptance.md) 的自动化 E2E（脚本化 DSH host/Worker）互补：本次没有 fake host、没有脚本化 Worker。

## 1. 环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 专业工作站版（NT 10.0.26300.0） |
| Node / pnpm | Node v26.12.1 / pnpm 11.7.0（与 `pnpm check` 相同） |
| DSH | 安装的 DeepSeek Harness Desktop（`D:\Program Files\DeepSeek Harness\DeepSeek Harness.exe`）的 CLI 运行时；`dsh --version` = **0.3.0-rc.4** |
| DSH profile | 新建隔离 profile `superagent-acceptance`，从自带 `web` 模板创建（`dsh superagent-acceptance --from-default-profile web --dump-config`），`dsh plugin --profile superagent-acceptance add link:E:/code/dsh-superagent-prototype` 链接本仓库构建产物（`lib/`） |
| 模型 | `deepseek-official` / `deepseek-flash`，`reasoningEffort: high`，`maxTokens: 256000`（从 worker Session 的 `request/header` 事件读取） |
| Bus | 独立 `node local-session-bus/bin/bus.mjs --host 127.0.0.1 --port 0 --db … --principals … --port-file …` 进程（本次端口 4412），随机 token 的 `alice`（human）与 `orchestrator`（agent）主体 |
| 本地仓库 | `.artifacts/acceptance/repo`（`git init -b main`，seed commit `c1dc620`，无 remote） |
| 状态目录 | `.artifacts/acceptance/state`（DB `orchestrator.sqlite`、`work/`、`worker-bin`、`worker-gitconfig`） |
| 人工审批 | `busctl approvals decide`（`alice` human token；在每次审批后立即批准，未使用浏览器点击） |

以上 `.artifacts/acceptance/**` 为 gitignored 的本次验收现场；Bus DB、state DB、DSH 日志、仓库与 worktree 均保留以便复查。DSH Session 日志在 `~/.dsh/sessions/--E-code-dsh-superagent-prototype-.artifacts-acceptance-state-work-add-hello-file-two-1d7371562a12--/worker-1d7371562a129dd61c25be8d62c0b922/session.v4.jsonl.zstd`。

## 2. Profile / 配置

`~/.dsh/profiles/superagent-acceptance/cordis.patch.yml`（除 webserver 端口/dsh-superagent 配置/禁用 GitHub/启用 localsession 外均为 web 模板默认）：

- `webserver`: `127.0.0.1:31082`
- `dsh-superagent`: `stateDir: …\.artifacts\acceptance\state`；`repositoryProvider: {kind: localgit, path: …\.artifacts\acceptance\repo, baseBranch: main, authorName: "Acceptance Agent", authorEmail: "agent@example.invalid"}`
- `dsh-superagent-github`: `disabled: true`
- `dsh-superagent-localsession`: `disabled: false`

经 Management API（`http://127.0.0.1:31082/orchestrator/api/…`，`x-orchestrator-request: 1`）保存的 Source/Settings：

- `policy.sources.localsession.allowed = [{id: "alice", name: "Alice"}]`
- `source:localsession`: `enabled: true`，`config: {busUrl: "http://127.0.0.1:4412", tokenFile: "…\\.artifacts\\acceptance\\orchestrator.token", conversations: [{id: "acc-main2", listen: "mentions"}], initialCursor: "latest", pollSeconds: 2, failuresBeforeError: 3, approvalMode: "ask"}`
- `executor`: `model: null`（用 profile 默认模型），`maxWorkers: 3`，`directory: ""`，`blockedCommands: []`，`prepare`: 文档 §3.3 的 PowerShell 7 worktree 命令（`$ErrorActionPreference='Stop'`；`git -C $env:DSH_SUPERAGENT_LOCALGIT_REPO worktree add --no-track -b "agent/$env:DSH_SUPERAGENT_NAME" $env:DSH_SUPERAGENT_DIR "refs/heads/$env:DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"`；随后在 worktree 设 `user.name`/`user.email`）。

**DSH 0.3 的 web 认证**：启动日志给出一次性 URL `dsh web: http://127.0.0.1:31082/?token=…`；访问它得到 `dsh-auth-*` cookie 后，Management API 才返回 200（仅 `x-orchestrator-request: 1` 在 0.3 会 401）。这不是插件问题，但真实环境调用 API 时需带该 cookie。

## 3. 过程与结果

### 3.1 第一次尝试（修复前）——卡在硬审批

- 12:26:57Z：human `alice` 在 Bus 会话 `acc-main` 发 command（root 消息 `27270c79-…`）→ 约 3s 后 Router 用真实模型接受工单 `502dc293f44ef8c6051b31198289d8b4`，`orchestrator_ack`，启动 Worker，`executor.prepare` 成功创建 worktree（`state/work/add-hello-file-502dc293f44e`），worker-事件流正常。
- Worker 第 2 步用真实模型决定调用 `pwsh`；worker Session 日志出现 `approval/asked`（`seq 31`，`id 0d02316f-…`，reason 为我们的 hard-approval 文案）——**但 Bus 上没有任何审批创建，Session 永久停在 `approval/asked`**。
- 根因：**DSH 0.3 的 web profile 把 `approval/request` 作为 remote waterfall 转发给浏览器 UI 回答者，而该应答者排在插件监听器之前**并等待浏览器交互；我们注册的 root `approval/request` answerer 根本没有被调用（`approval/asked` 之后无 `approval/decided`，Bus 无 `POST /v1/approvals`）。
- 修复：`src/app/hard-approvals.ts` 注册 `approval/request` 时传 `{ prepend: true }`（Cordis 支持的监听器选项），让 hard-approval answerer 先认领本 fork 的 Worker ticket 请求；其他请求仍 `next()` 交给后续（浏览器）应答者。

### 3.2 第二次尝试（修复 + 重新启动，全新 state）——成功

12:33:58Z 在**全新 stateDir** 重新开始（旧 ticket 与 worktree 清理：`git worktree prune`，旧分支保留；Bus 复用同一 DB 但改配置监听新会话 `acc-main2`）：

| 时间（UTC） | 事件 |
|---|---|
| 12:33:58.262Z | `alice` 在 `acc-main2` 发 command（root 消息 `1530c382-0db9-4945-9a21-9ee3a4ef57e4`，seq 1） |
| ~12:34:00Z | Router 用真实模型接受：Ticket `1d7371562a129dd61c25be8d62c0b922`「Add hello.txt at repository root」，发出 acknowledgement（Bus seq 2），启动 Worker；`prepare` 成功建 worktree `state/work/add-hello-file-two-1d7371562a12`、分支 `agent/add-hello-file-two-1d7371562a12` |
| 12:34:13.553Z | 第一个 hard-approval 出现在 Bus（`hr_569a43b0-…`，#1，`pwsh`，summary 含参数预览）——**证明 `{prepend:true}` 后链路打通** |
| 12:34:35Z–12:35:24Z | 人工（`alice`）逐个查看 Bus 审批 summary/action，用 `busctl approvals decide <id> approved` 批准 **9 个**审批：#1 pwsh、#2 glob、#3 read、#4 pwsh、#5 write、#6 pwsh、#7 pwsh、#8 pwsh、#9 job_output。每个审批是 fresh `hr_<uuid>` id、`status: approved`、`decided_by: alice`。**没有任何 `orchestrator_*` 工具触发审批**（ack/read/report 等直接执行） |
| 12:35:38.896Z | Worker（10 步、11 次 tool call、9 对 approval/asked+decided）`orchestrator_report ready(delivery)` → 宿主真实 git 校验通过 → Ticket **ended** |

**交付验证**（宿主真实 git 校验 + 事后人工核对）：

- Ticket report：`state: "ready"`，`delivery: {branch: "agent/add-hello-file-two-1d7371562a12", commit: "1b0e1e60986d79e888af7f2eb2693c48efce16bb", base_branch: "main", base_commit: "c1dc6205ebf6e791de8fafc0ccb00a68413d1ad7"}`。
- `git -C repo log --oneline --decorate -3`：`1b0e1e6 Add hello.txt at repository root`（分支）、`c1dc620 seed: acceptance repository`（main）。
- `git show agent/…:hello.txt` → 一行 `Hello from the real acceptance run.`；`--stat` 仅 `hello.txt | 1 +`；worktree `git status --porcelain` 为空，HEAD = delivery commit。
- Bus 最终 `result` 消息（seq 3）含正文与宿主 deterministic footer：

  > Local delivery: branch agent/add-hello-file-two-1d7371562a12, commit 1b0e1e6 (not yet merged into main).

- Bus 审计（`bus.sqlite`）：`approval.requested` 9、`approval.decided` 9、`message.created` 5、`worker_event.created` 54（两次运行合计）；`worker_events` 表确认 Worker 活动事件桥在真实 DSH 0.3 下正常（`thinking`/`tool_call`/`tool_result`/`status` 等）。
- Worker Session 日志：115 行；`approval/asked` = 9、`approval/decided` = 9；`request/header` 的模型为 `deepseek-official/deepseek-flash`（high）。

### 3.3 真实环境发现并修复的问题

| # | 现象 | 根因 | 修复（本次已改，见 git） |
|---|---|---|---|
| 1 | 插件激活失败：`dsh-superagent … failed to create session: Error: tools.restrict() names unknown inherited tool "bash"; known inherited tools: job_kill, …, pwsh, read, read_image, skill, team_task_*` | DSH 0.3 在 Windows 的 preset 继承工具是 `pwsh` 而非 `bash`；主 Session 的 `tools.restrict({allow})` 列表写死包含 `bash`（Worker 的 `WORK_TOOLS` 已有 `tools.get` 过滤，主 Session 没有） | `src/app/sessions.ts`：新增 `MASTER_TOOLS = ['skill','bash','pwsh','read','read_image','job_output','job_list','job_kill']`，用 `MASTER_TOOLS.filter(name => agent.ctx.tools.get(name, parent))`（`parent = scopeParentOf(agent)`）。0.2 仍得到原列表（`skill,bash,read,read_image,job_output,job_list,job_kill`）；0.3 Windows 得到 `pwsh` 替代 `bash` |
| 2 | 硬审批开启后 Worker 永久停在 `approval/asked`，Bus 没有审批 | DSH 0.3 web 把 `approval/request` 转发到浏览器 remote waterfall 应答者，其监听器排在插件 root listener 之前并持有请求等待浏览器；我们的 answerer 没被调用 | `src/app/hard-approvals.ts`：`events.on('approval/request', …, { prepend: true })`；仅认领本 fork Worker（含子代理）请求，其他仍 `next()`。非 localgit 不注册；DSH 0.2 无影响 |
| 3 | `dsh plugin add link:…` 被拒：`Plugin dsh-superagent@0.1.0 is incompatible with dsh 0.3.0-rc.4: requirements {"engines.dsh":"^0.2.1-alpha.2"}` | `package.json` 的 `engines.dsh` 只声明 0.2.1-alpha.2 系列；而本机 DSH 是 0.3.0-rc.4 | 验收时先用 `dsh plugin --profile superagent-acceptance allow-version dsh-superagent@0.1.0 --dsh-version 0.3.0-rc.4 --accept-risk` 显式豁免完成验收；验收后把 `engines.dsh` 改为 `^0.2.1-alpha.2 || ^0.3.0-rc.4`。`peerDependencies` 仍写 `^0.2.1-alpha.2`（pnpm 安装有 warning，本次真实运行未受影响，未扩大声明范围） |
| 4 | Management API 只带 `x-orchestrator-request: 1` 返回 401 | DSH 0.3 web 有浏览器会话 cookie（启动日志的 `?token=` URL） | 不是插件 bug：先访问启动日志的 token URL 建立 cookie，再带 `x-orchestrator-request: 1` 调用。已写入本文 §2 |

## 4. 限制与未覆盖

- 审批由脚本化的“human”通过 `busctl approvals decide` 完成（真实 `alice` human token + Bus 审批 API + 真实 summary/action 预览）；**没有在浏览器 UI 中人工点击**，也没有验证 DSH 自带审批弹窗路径（0.3 的 web remote answerer 被我们的 prepend answerer 绕开属预期——Bus 才是本流程的审批界面）。
- 只验证了 **localgit + localsession + approvalMode ask + Windows + DSH 0.3.0-rc.4 + deepseek-flash** 这一条路径；GitHub/Feishu Source、Worker 子代理审批、`approvalMode: off`、SSE/Web console 等仍只有自动化测试证据（S1–S7）。
- 单 ticket、单次成功运行、单模型；耗时含人工批准间隔，不是性能基线。`approvalMode: ask` 会对**每个**非 `orchestrator_*` 工具（包括 read/glob）要审批，本次 9 次审批即由此产生；若嫌噪声可等后续考虑只读工具白名单（当前设计为全拦）。
- 验收使用 `link:` 链接本仓库构建产物（不是 npm 发布包）；`lib/` 是 `pnpm build` 产物、gitignored。
- 验收后 `~/.dsh/profiles/superagent-acceptance` 仍在（含 exact-version 豁免记录）；如不需要可删除该 profile。验收进程（DSH 31082、Bus 4412）在记录完成后已停止；`.artifacts/acceptance/**` 保留。

## 5. 结论

在真实 DSH 0.3.0-rc.4（web profile）+ 真实 deepseek-flash 模型 + 真实 Bus + 真实本地 Git 上，成功走通：

**Bus human command → localsession Source → Router 用真实模型接受 → Ticket/Worker → `executor.prepare` 建 worktree → Worker 真实工具调用被 DSH `approval/request` 硬审批门禁（Bus 审批、人工批准 9 次）→ Worker 写文件并 `git commit` → `orchestrator_report ready(delivery)` → 宿主真实 git 校验 → Ticket ended → Bus result（含 host footer）。**

真实环境验收发现并修复了 2 个代码级兼容问题（master `tools.restrict` 的 `pwsh`、`approval/request` 的 waterfall 顺序）和 1 个版本声明（`engines.dsh` 纳入 `^0.3.0-rc.4`）；这两个修复已补回归测试（见 `tests/runtime.spec.ts` / `tests/hard-approvals.spec.ts` 的 S8 用例）。原先最终验收里“未做真实模型/真实 DSH 进程 smoke”的缺口，**已由本次验收关闭（范围见 §4）**。
