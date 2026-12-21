# ADR-04：无 GitHub 运行的 localgit provider（普通本地 Git 仓库 + worktree）

- **状态**：已采纳（Accepted）；S1 已实现并验证（2026-12-18，见 §10）
- **日期**：2026-12-16
- **关联**：[计划审查报告](../local-session-bus-plan-review.md) §1 #5、§3、§5；[S1 原型范围](../local-session-bus-s1-scope.md)
- **决策请求**：用户明确要求 **必须无 GitHub 运行**；最初接受本地 bare Git 仓库作为代码远端，随后进一步确认 **bare repo 可以不要**。本修订版改为使用**普通本地 Git 仓库 + git worktree**；bare repo 不再是 localgit 的要求或 S1 范围。Local Session Bus 继续按原方向推进。
- **修订**：2026-12-17 从“bare repo + clone/push”改为“普通本地 Git 仓库 + worktree”；2026-12-16 初稿为 bare Git 方案。同日完成 Windows portability 工作包（§9），原生 Windows 成为支持平台。2026-12-18 完成 S1 实现与真实 E2E 验收（§10）。
- **本文性质**：设计决策与接口/改动清单，不包含实现代码。`S1` 指首个“无 GitHub + 本地普通 Git 仓库 + 最小 Local Session Bus”走通骨架。
- **术语**：Git 交付后端（provider）称为 `repositoryProvider.kind = 'github' | 'localgit'`；消息 Source 仍叫 `localsession`，两者不是同一个概念。

## 1. 背景

当前仓库是“一个 GitHub 仓库的主动式编码代理”，GitHub 不是可替换的消息源，而是部署的必填底座：

1. `Setup.resolve` 强制调用 `resolveDeployment`，要求 GitHub 仓库、agent `gh` CLI、账号登录和 push 权限（`src/app/setup.ts:76-98`、`src/deployment.ts:86-105`）；失败时 `Runtime.initialize()` 只注册 HTTP 后停在 paused（`src/app/runtime.ts:201-218`），`Passes.pump()` 不运行（`src/app/passes.ts:55-61`）。`Deployment.github`/`repository` 是必填字段（`src/deployment.ts:53-58`）。
2. Worker 环境会写 `gh` 包装器、GitHub credential helper、GitHub `insteadOf` 规则，并验证 GitHub credential 配置（`src/infra/environment.ts:79-115,137-143`）；`gh`/`lark-cli`/`git` 被列在不可 block 的 `WORKER_COMMANDS`（`src/infra/environment.ts:18`）。
3. 工具与资源有 GitHub 假设：`orchestrator_report.pr_number` 读取/认领 PR（`src/app/tools/executor.ts:74-101`）；评估可读 GitHub repository（`src/app/assessment.ts:266`、`src/sources/github-read.ts`）；`github/...` 资源与 `skill/github` 始终呈现（`src/app/resources.ts:54`、`src/app/tools/tool.ts:28`、`src/app/prompts.ts:69,121,147`）；`pullEndNotices`、`links` 等直接读 `deployment.repository`/`github`（`src/app/runtime.ts:147-152,183-187`）。
4. 默认提示词与团队交付要求以 GitHub PR/CI/`gh` 为中心：`prompts/worker.md:5-8`、`prompts/orchestrator.md:14-15`、`prompts/work.md:10-15,29-30,35-37,43-49`、`prompts/team/delivery.md:1-28`、`prompts/dispatch.md:21-29,54-57` 等。尤其 `work.md:35` 的“无 PR 的代码改动不算 ready”会让 localgit Worker 永远无法合法报告 ready；`work.md:29-30` 要求 push + PR + 等 CI/review。
5. 恢复提示也写死 GitHub：`src/core/assignments.ts:21` 的恢复说明要求检查 “GitHub state”；`src/executor/dsh.ts:132-136` 的 RESUMED/RETRIED 要求检查 “PR state”。
6. 原审查已确认：主 Session 与 Worker 都在同一个 DSH 进程内；仅新增 Source 插件无法解除 GitHub 启动硬门（审查报告 §1 #5、§2 P0-9）。

**本地 Git 的能力边界**：普通（非 bare）本地 Git 仓库保存完整对象/分支/引用历史，并可用 `git worktree` 为每个 Ticket 提供独立工作树；它没有 Issue、PR、Review、评论、通知、CI、账号审批/ACL API。因此本 ADR 把本地 Git 仓库定位为“代码仓库后端”，不把它当消息或审批平台。无 GitHub 的请求、答复、状态、审批由 **Local Session Bus + `localsession` Source** 承载；S1 仅实现不含审批的最小消息闭环。**不需要 bare repo**：Ticket worktree 直接提交到共享本地仓库的 `agent/<name>` 分支，没有 clone/push/远端环节。

## 2. 决策

1. **引入部署级 Repository Provider 边界**，支持 `github`（默认、保持现状）与 `localgit`（新增）两种 `kind`。Provider 选择放在根插件配置的 `repositoryProvider` 字段（与 `stateDir` 同属部署级、非 volatile；不叫旧顶层键 `repository`，避免与 `MOVED` 中旧的 GitHub 配置迁移提示冲突）。改变 kind/path 等会由 DSH 重启/重新挂载插件。**不放在** `localsession` 等消息 Source 的 settings 中——仓库是执行环境属性，不是消息来源属性，也不应依赖某个消息源是否启用。
2. **`localgit` 只接受本机已存在的普通（非 bare）本地 Git 仓库根目录绝对路径**（不接受 URL/ssh/https，S1 不接受 bare repo），要求显式配置 `path`、`baseBranch`、`authorName`、`authorEmail`（不静默猜 `main`/身份，便于审计与错误定位）。S1 不执行网络 Git 操作，不要求 `gh`、GitHub token、GitHub 远端或 GitHub Source。为避免 Worker 通过仓库既有 remote 误推到真实 GitHub，S1 要求该仓库**不配置任何 `remote.*.url`/`pushurl`**；若主仓库已有 `origin`，请使用不带 remote 的专用本地仓库/副本（或先移除 remote）。
3. **`Setup` 按 `machine.repositoryProvider.kind` 分派**：`github` 走现有 `resolveDeployment`；`localgit` 调用新的 `resolveLocalGit(...)` 并用本地版本写入/校验 Worker 环境。`Feishu` 仍作为可选 Source 独立解析，不因无 GitHub 被禁用。`Setup.checkAccounts` 在 localgit 下绝不调用 `resolveDeployment`；`source:feishu` 仍可解析。
4. **Worker 仍用现有 `executor.prepare` 获得 Ticket 目录**：provider 只注册本地执行变量、校验普通本地仓库与身份、写入隔离的 worker 环境；不在 provider 里偷偷 clone/建 worktree，不改变“ticket 目录存在即已准备”的语义（`docs/003-execution.md:49-53`、`src/executor/dsh.ts:424-438`）。典型 prepare 用 `git worktree add` 在本地仓库上为 Ticket 创建工作树与 `agent/$DSH_SUPERAGENT_NAME` 分支；Worker 直接 commit 到共享仓库分支，无需 push/`origin`。
5. **localgit S1 没有 PR/Issue/Review/CI 绑定**：`orchestrator_report` 不带 `pr_number`，改为可选的 provider 交付字段 `delivery {branch, commit, base_branch?, base_commit?}`；`ready` 必须带 `delivery` 且宿主验证通过；没有 `follows` 时 Ticket 在 Worker `ready` 后以 `completed` 结束（`src/core/assignments.ts:99-132`、`docs/007-architecture.md:88`）。结果由主 Session 经 Outbox 回 Local Session Bus；人工在该本地仓库审查分支并手工合并（`git merge` 等本地 Git 操作）。PR 式本地评审流程是后续可选项。
6. **Provider 决定提示词 profile 与能力集合**：`github` 模式保持现有内建提示词与 `skill/github` 完全不变；`localgit` 使用独立的 localgit 提示词包（不作为 GitHub 文本的运行时删句），版本/覆盖/base 也按 profile 隔离；localgit 不注册 `skill/github`。`skill/feishu` 与 GitHub skill 现在共用 `prompts/cli.md`（`src/app/prompts.ts:68-69`），必须拆分 GitHub/Feishu 的 CLI notes，避免本地化后 Feishu 失去 `lark-cli` 指引或保留 `gh` 指令。
7. **GitHub Source 在 localgit profile 中必须被禁用**：localgit 部署 bundle 仍保留 GitHub row 以维持默认模式与 `tests/bundle-patch.spec.ts:31-32`，但 local profile 将 `dsh-superagent-github` 设为 `disabled: true`；同时 `SourceHost` 暴露只读 `repositoryKind`，GitHub 插件的 `apply` 在非 github 模式下直接不注册/不启动 watcher（防止漏配 profile 时出错）。旧库里的 orphan `github` Source 卡片不应展示给 localgit 用户（可在 `SourceRegistry.instances()` 按 provider 过滤；S1 使用新 stateDir 时自然没有）。localgit **不是消息 Source**；若既无 Feishu 也无 localsession，Setup 能成功但 orchestration 会因没有入站源/没有允许的发送者而无法工作（`src/app/views/overview.ts:45-52`、`src/policy.ts:127`）。
8. **默认 `repositoryProvider.kind = 'github'`**：现有 GitHub 部署、配置、测试与数据库行为不改变；localgit 是增量路径。localgit 使用新的 `stateDir`；增加 provider 标记防止旧 GitHub 库被 localgit 误接管（见 §6）。
9. **安全边界诚实声明**：Worker 与主 Session 同为操作者 OS 用户、`danger-full-access`（`docs/003-execution.md:27`、`src/app/sessions.ts:137-154`）；localgit 的 Setup 检查、`gh` 失败 shim、提示词与本地分支约定是**防误用/协作护栏，不是 OS 隔离或强制审批**。Worktree 与主仓库共享 `.git`，Worker 可修改本地仓库的 base/工作区/钩子；不声称恶意或被提示注入的 Worker 无法写 base，也不把“无 push”当作隔离。

### 2.1 非目标（本 ADR / S1）

- 不实现 GitHub API、`gh` 兼容层、PR/Issue 模拟；不把本地 Git 仓库当消息队列或审批存储。
- 不实现 bare repo 兼容（S1 直接拒绝 bare repo；如后续需要，可另设 clone/push 模式的 provider 变体/ADR）。
- 不实现本地 PR 托管、自动合并、代码评审 UI、CI 系统、分支保护服务；S1 的合并由人在本地仓库上手工执行。
- 不实现真正的多用户/多租户 Git 权限隔离；强制 Worker 只能推 ticket 分支需另立 OS 用户/ACL/受控 git 写代理/服务端 hooks 的 ADR。
- Windows 原生兼容由配套 portability 工作包实现（§9）：`stateDir`/`executor.directory` 接受 Windows 绝对路径，probe 不再依赖 `env` 可执行文件，prepare 在 Windows 用 PowerShell 7（`pwsh`），Worker shim 用 `.cmd` + Node helper；POSIX `scripts/dsh-superagent`（Python/tmux/fcntl）仍仅 POSIX，Windows 使用 `scripts/dsh-superagent.ps1` 或直接启动 DSH。
- 不包含审批硬强制、Worker 流式事件、Web 控制台、文件收件箱、TUI/完整 CLI 等；这些按 Local Session Bus 计划后续切片推进。
- 不在 S1 实现本地 repository 读（`orchestrator_eval_read` 的 file/directory 在 localgit 下禁用/隐藏）；不改 schema-10→11 历史迁移代码；不迁移旧 GitHub stateDir/提示词。

## 3. 接口设计

> 下列类型/签名是 ADR 级契约，具体 Schemastery/TypeScript 细节可在 S1 首个 PR 调整，但职责和字段语义不得悄悄改变。

### 3.1 配置与部署类型

```ts
// src/repository.ts（建议新增；如 S1 想减少文件也可先放 deployment.ts，导出符号保持一致）
export type RepositoryKind = 'github' | 'localgit'

export interface LocalGitConfig {
  /** 已存在的普通（非 bare）本地 Git 仓库根目录绝对路径；仅本机路径，不接受 URL/bare repo。 */
  readonly path: string
  /** 该本地仓库中已存在的基础分支（显式配置，不默认 main/master）。 */
  readonly baseBranch: string
  /** Worker 提交的专用 git 身份（必填；不含控制字符/换行）。 */
  readonly authorName: string
  readonly authorEmail: string
}

export type RepositoryConfig =
  | { readonly kind: 'github' }
  | ({ readonly kind: 'localgit' } & LocalGitConfig)

export interface ProviderCapabilities {
  readonly pullRequests: boolean          // orchestrator_report.pr_number / PR 绑定
  readonly githubResources: boolean       // orchestrator_read github/... / skill-github
  readonly evalRepositoryReads: boolean   // orchestrator_eval_read 的 file/directory 仓库读取
  readonly githubShims: boolean           // worker-bin/gh + GitHub credential helper
}

export const capabilitiesOf = (kind: RepositoryKind): ProviderCapabilities =>
  kind === 'github'
    ? { pullRequests: true, githubResources: true, evalRepositoryReads: true, githubShims: true }
    : { pullRequests: false, githubResources: false, evalRepositoryReads: false, githubShims: false }
```

根插件配置（`src/deployment.ts`）示意：

```ts
export const Config = s.object({
  stateDir: absolute('...').required(),
  // 非 volatile：修改 kind/path/baseBranch 等会重启插件。
  // 不用旧顶层键名 repository，避免与 MOVED 中旧的 GitHub 根配置提示冲突。
  repositoryProvider: s.object({
    kind: 'github' | 'localgit',
    // localgit 时：path, baseBranch, authorName, authorEmail
  }).default({ kind: 'github' }),
  promptMaxChars: /* 现有 volatile 字段不变 */,
  admissionContextMaxPages: /* ... */,
  admissionContextTimeoutMs: /* ... */,
})
```

- 兼容性：未配置 `repositoryProvider` 的现有 profile 解析为 `{kind:'github'}`；`machineOf` 的未知键检查仍保留。`localgit` 的 `path` 用跨平台的绝对路径判定 + `realpathSync.native` 校验，不用仅支持 POSIX 的 `/^\//` 正则；根 `stateDir`/`executor.directory` 的路径校验也已改为同样的跨平台规则（`src/infra/platform.ts` 的 `ABSOLUTE_PATH`），见 §9。
- `Machine` 保存 `stateDir`、既有 limits 与 `repositoryProvider: RepositoryConfig`。`Deployment` 不再简单 `extends Machine`（避免与部署后的 GitHub 字段混淆），抽公共 `DeploymentBase`：

```ts
interface DeploymentBase {
  readonly stateDir: string
  readonly promptMaxChars: Volatile<number>
  readonly admissionContextMaxPages: Volatile<number>
  readonly admissionContextTimeoutMs: Volatile<number>
  readonly feishu?: FeishuBot
}

export interface GithubDeployment extends DeploymentBase {
  readonly kind: 'github'
  readonly repository: string                 // 仅 github mode：owner/name（保留现有语义）
  readonly github: { cli: string; login: string; noreply: string }
}

export interface LocalGitDeployment extends DeploymentBase {
  readonly kind: 'localgit'
  readonly localGit: LocalGitConfig & { readonly canonicalPath: string }
}

export type Deployment = GithubDeployment | LocalGitDeployment
```

- **`LocalGitDeployment` 故意没有 `repository: string` 字段**：这样 `runtime.links()`、`pullEndNotices`、GitHub 链接函数等仍假设 `deployment.repository` 的地方会在类型检查时报错，迫使每处显式按 `kind`/capability 收窄，而不是把本地路径当 `owner/name` 静默拼接。`deployment.github` 同样只在 `GithubDeployment` 上存在；GitHub Source 的环境函数内部需断言/收窄。
- `ChannelLinks` 从 `Partial<Pick<Deployment,'repository'|'feishu'>>`（`src/sources/kind.ts:44`）改为独立 `{ repository?: string; feishu?: FeishuBot }`；`runtime.links()` 只在 `kind==='github'` 时填 `repository`，localgit 仅保留 Feishu/trigger URL 链接。
- `SourceKind` 的 `EnvironmentInput.deployment` 接受联合类型；`facts(deployment)` 调用方按 kind 收窄（`src/sources/github.ts:106-108`、`src/app/views/settings.ts:36`）。

### 3.2 `resolveLocalGit` 与 Setup 校验

新增 `src/localgit.ts`：

```ts
export interface LocalGitProbe {
  run(argv: string[], options?: { signal?: AbortSignal }): Promise<string>
}
/** 只读校验（不改本地仓库 refs/对象/工作树）；通过后返回 LocalGitDeployment。Feishu 由 Setup 合并。 */
export async function resolveLocalGit(machine: Machine, config: LocalGitConfig, probe: LocalGitProbe): Promise<LocalGitDeployment>
```

校验顺序（每一步失败抛出带 `SetupProblem` 的 `SetupError`；全部使用 argv 数组，不拼 shell、不写 `safe.directory=*`）：

1. `path` 非空且 `path.isAbsolute(path)`；否则 `localGitPathUnset` / `localGitPathInvalid`。
2. `realpathSync.native(path)` + `statSync().isDirectory()`；不存在/非目录报 `localGitPathMissing`。
3. `git --version` 能执行并成功；否则 `localGitMissing`（不要复用文案含 “github.com credential” 的 `gitTooOld`）。
4. **确认它是普通本地 Git 仓库且 `path` 正好是仓库根**：先 `git -C <canonical> rev-parse --is-inside-work-tree`（非零/非 `true` → `localGitRepositoryUnreadable` 或 `localGitNotWorkTree`；保留 stderr 摘要，如 dubious ownership/损坏）；再查 `git -C <canonical> rev-parse --is-bare-repository`，若为 `true` → `localGitBareUnsupported`（提示使用普通非 bare 本地仓库）；然后 `git -C <canonical> rev-parse --show-toplevel` 经 `realpath` 规范化后必须等于 `canonical`，否则 `localGitNotRepositoryRoot`（避免路径是子目录/父目录发现）。也可显式 `--git-dir`/`--work-tree`，但必须确认仓库根与工作树一一对应。
5. **拒绝为本地仓库配置 remote**：`git -C <canonical> config --get-regexp '^remote\..*\.(url|pushurl)$'` 应无输出（`git config --get-regexp` 无匹配退出码 1 视为通过）；有输出 → `localGitRemoteConfigured`，提示移除 remote 或改用无 remote 的专用本地仓库/副本，避免 Worker 误推到真实 GitHub。
6. `git -C <canonical> check-ref-format --branch <baseBranch>` 成功；否则 `localGitBaseBranchInvalid`。
7. `git -C <canonical> rev-parse --verify --quiet refs/heads/<baseBranch>^{commit}` 成功；否则 `localGitBaseBranchMissing`（空仓库或分支不存在）。
8. 写权限：`access(canonical, R_OK | W_OK | X_OK)` 并粗检 `git -C <canonical> rev-parse --absolute-git-dir` 指向的 git 目录可写；仅是当前 OS 用户的粗检，失败为 `localGitReadOnly`；**不宣称已验证 ACL/分支保护**。真正写失败（如 `git worktree add` 失败/锁冲突）由 prepare 报 Ticket failed，不能靠 `chmod` 自动修正。
9. 身份：`authorName`/`authorEmail` trim 后非空、不含 `\r\n\0` 等控制字符，email 基本形状；否则 `localGitAuthorInvalid`。不提供静默默认身份。
10. 返回 `LocalGitDeployment`（`localGit.path` 写回 canonical path）；校验阶段不修改仓库/工作树。`git worktree add` 由 Ticket prepare 完成。

`SetupPlace`（`src/setup.ts:4`）增加 `'localgit'`；`SETUP_PROBLEMS` 增加：`localGitMissing`、`localGitPathUnset`、`localGitPathInvalid`、`localGitPathMissing`、`localGitRepositoryUnreadable`、`localGitNotWorkTree`、`localGitBareUnsupported`、`localGitNotRepositoryRoot`、`localGitRemoteConfigured`、`localGitBaseBranchInvalid`、`localGitBaseBranchMissing`、`localGitReadOnly`、`localGitAuthorInvalid`、`localGitEnvironmentFailed`，以及 `repositoryChanged`（place `deployment`）。客户端 `src/client/route.ts:21-22`、`src/client/source.tsx:146-152`、`src/client/overview.tsx:28-30`、`src/client/text.ts`、`src/client/locales.ts` 的 `problemSetupFix.*`/`setup.*` 必须能定位到 Deployment 页并显示这些错误；localgit 问题是全局 setup 问题，不是某个 Source 的 `problem`（`src/app/source-context.ts:41` 只匹配 Source place）。

`src/app/setup.ts` 的 `Setup.resolve`：

```ts
const repository = machine.repositoryProvider.kind === 'github'
  ? await resolveDeployment(machine, settings.sources.github?.config, probe)
  : await resolveLocalGit(machine, machine.repositoryProvider, { run: argv => probe(argv) })
const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch(/* 现有可选逻辑不变 */)
const resolved: Deployment = { ...repository, ...(feishu ? { feishu } : {}) }
await writeEnvironment(resolved, settings.executor.blockedCommands)
await verifyEnvironment(resolved, context.subprocess, lifetime)
```

- `Setup.checkAccounts`（`src/app/setup.ts:60-66`）在 localgit 下绝不走 `resolveDeployment`：`source:feishu` 仍走 `resolveFeishuBot`；`SETUP_FIELDS` 的 GitHub 字段只在 GitHub 模式有意义；localgit 配置不在 Settings 中，改它由 DSH 根配置重挂起效。`setupFields`/`setupChanged` 不应读取隐藏的旧 `sources.github`。
- `writeEnvironment`/`verifyEnvironment` 在 `src/infra/environment.ts` 按 `deployment.kind` 分派，GitHub 实现逐行保持。

### 3.3 Worker 环境、变量与 prepare 契约

**环境分派**（`src/infra/environment.ts`）：

- `github`：现有 `writeEnvironment`/`verifyEnvironment` 行为不变。
- `localgit`：
  - `worker-gitconfig`：保留 `useConfigOnly = true` 与 `GIT_CONFIG_GLOBAL` 隔离；写入 `[user] name = <authorName>`、`email = <authorEmail>`；**不写** GitHub credential helper / `insteadOf`；保留现有 LFS filter。`agentVariables` 仍清除 `GH_TOKEN`/`GITHUB_TOKEN`/GIT_DIR 等/`GIT_AUTHOR_*` 等（`src/infra/environment.ts:45-57`）。
  - `worker-bin/gh`：写入失败 shim（如 `gh is unavailable in the local Git profile; use git only.`），避免系统里碰巧安装的 `gh` 被默认提示词或惯性调用、以操作者凭据访问真实 GitHub；`lark-cli` 有 Feishu 时仍指向真实 bot CLI，否则失败 shim。`blockedCommands` 失败文案改为 provider 中立（不再说 “use gh”，当前 `src/infra/environment.ts:103`）；`WORKER_COMMANDS` 保留，但 localgit 下 `gh` 实际是失败 shim。
  - Windows：上述 shim 写成 `worker-bin/<name>.cmd`，由同目录的受管 Node helper（`<stateDir>/worker-shim.cjs`）移除 `worker-bin` 后调用真实 CLI、继承 stdio 并返回退出码；POSIX 仍写 `#!/bin/sh` 同名脚本。`gh`/`lark-cli` 目标若自身是 `.cmd`/`.bat`，`runAsWorker` 与 `Commands.run` 经 `spawnInvocation` 用 `cmd.exe /d /s /c` 调用；Windows 的 `GIT_CONFIG_GLOBAL` 与 credential helper 路径用正斜杠，`gitQuote` 双反斜杠问题不再出现。
  - 校验：`verifyEnvironment` 用 worker 环境核对 `git config --get user.name|user.email` 与 `worker-gitconfig` 一致，且 GitHub credential helper 为空；失败用 `localGitEnvironmentFailed`（不要复用 GitHub 文案的 `gitTooOld`）。若遇 `dubious ownership`，把 stderr 放入错误并提示修正 owner/ACL，不自动改全局配置。
  - 保留 `verifyDirectory`（禁止 ticket 目录的 repo-local credential/http extraheader，`src/infra/environment.ts:149-157`）。

**Provider 注册的执行变量**（由 `execution-environment.ts` 合并，不能靠 `SourceKind.environment`，因为 localgit 不是 Source；当前仅 `EXECUTOR_VARIABLES` 与启用 Source 的 `environments()` 提供变量，`src/app/execution-environment.ts:21-35`）：

| 变量 | 来源 | 值 / 用途 |
|---|---|---|
| `DSH_SUPERAGENT_LOCALGIT_REPO` | localgit provider | 普通本地 Git 仓库根目录 canonical 绝对路径（非秘密） |
| `DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH` | localgit provider | baseBranch |
| `DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME` | localgit provider | authorName |
| `DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL` | localgit provider | authorEmail |
| 既有 `DSH_SUPERAGENT_DIR/NAME/TICKET/BLOCKED_COMMANDS` | Executor | 不变 |
| `DSH_SUPERAGENT_GITHUB_*` | GitHub Source（localgit 不注册） | localgit 不声明、不出现空变量说明 |

`environmentOf` 合并 provider 值；`declaredVariables` 增加 provider 变量声明（需要接收 deployment/provider，供 `settingsView` 显示，`src/app/views/settings.ts:39`）；`Prompts`、`Sessions.decorate`（`src/app/sessions.ts:247`）、`DshExecutor.prepareDirectory`（`src/executor/dsh.ts:251`）、HTTP `ticketPage.environment`/`runtime.ticketEnvironment`（`src/app/http.ts:119`、`src/app/runtime.ts:188-192`）都会随 `environmentOf` 得到。未来 `localsession` Source 自己的 Bus 变量仍走 `SourceKind.environment`，与 provider 变量职责分开。

**典型 prepare**（配在 `executor.prepare`，由 DshExecutor 在 execution root 运行；`$DSH_SUPERAGENT_NAME` 已包含 ticket 短名+ID 后缀，见 `src/executor/dsh.ts:57,97-110`）。`src/infra/platform.ts` 的 `shellInvocation` 在 POSIX 用 `sh -c`，在 Windows 用 `pwsh -NoLogo -NoProfile -NonInteractive -Command`（要求 PowerShell 7 在 PATH）。直接在普通本地仓库上开 ticket 分支的 worktree，不需要 clone、远端或 push。POSIX 写法：

```sh
set -eu
git -C "$DSH_SUPERAGENT_LOCALGIT_REPO" worktree add --no-track \
  -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" \
  "refs/heads/$DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"
git -C "$DSH_SUPERAGENT_DIR" config user.name "$DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME"
git -C "$DSH_SUPERAGENT_DIR" config user.email "$DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL"
```

Windows PowerShell 7 等价写法（配置到 `executor.prepare`）：

```powershell
$ErrorActionPreference = 'Stop'
git -C $env:DSH_SUPERAGENT_LOCALGIT_REPO worktree add --no-track `
  -b "agent/$env:DSH_SUPERAGENT_NAME" $env:DSH_SUPERAGENT_DIR `
  "refs/heads/$env:DSH_SUPERAGENT_LOCALGIT_BASE_BRANCH"
git -C $env:DSH_SUPERAGENT_DIR config user.name $env:DSH_SUPERAGENT_LOCALGIT_AUTHOR_NAME
git -C $env:DSH_SUPERAGENT_DIR config user.email $env:DSH_SUPERAGENT_LOCALGIT_AUTHOR_EMAIL
```

- 之后 Worker 在目录内正常 `git add`/`git commit`；提交直接更新共享本地仓库的 `refs/heads/agent/$DSH_SUPERAGENT_NAME`。**不执行 `git push`、不配置/使用 `origin`、不依赖任何远端**；工作树 `.git` 通过 gitdir 指向主仓库 `.git/worktrees/<id>`，若 `verifyDirectory` 发现仓库/ticket 本地有 credential/http extraheader 会拒绝。
- 只准备一次：`prepare` 仅在目录不存在时运行（`src/executor/dsh.ts:424-438`）；重试/重启必须沿用现有目录与分支，不重新 `worktree add`、不 `reset --hard`、不覆盖已有 commit。与 clone 不同，`git worktree add` 的目录与主仓库元数据绑定，不能先建到临时目录再改名为最终路径；若 prepare 失败，Ticket 记 failed，操作者用 `git -C <repo> worktree list`/`git worktree remove <partial-dir>`（仅在确认无未提交工作时）与 `git worktree prune` 手工清理后显式重试，S1 不自动删除/修复工作树。目录不存在但 ticket 分支已存在（外部残留/并发）时，按“仅属于本 ticket 且无占用”的严格检查处理或 fail closed，不能强改既有 ref。
- 不删除/重写其他 ticket 分支；不自动清理 worktree。人工确认合并后，才可由人执行 `git -C <repo> worktree remove <ticket-dir>`（不用 `--force` 清除未提交改动）和 `git -C <repo> branch -d agent/<name>`（不用 `-D`）。

### 3.4 Report 契约、宿主验证与 Ticket 结束

- `ExecutorToolsHost.github` 改为可选（或 `ExecutorToolsHost.pullRequests?: SourceContext`）；`executorTools(host, ticket)` 在 localgit 下**不生成 `pr_number` 字段**，`orchestrator_report` 的 strict schema 直接拒绝传入 `pr_number`；不 import/调用 `readPull`/`claimPull`（`src/app/tools/executor.ts:74-101`）。注意当前 `executorTools` 在构造描述时就读取 `host.github.deployment.github.login`（`:82`），必须先按 provider 延迟/分离，否则 Worker 一被 decorate 就失败。
- localgit 专用 `orchestrator_report` 增加可选 `delivery`：

```ts
delivery: z.object({
  branch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40,64}$/i), // 仓库对象格式可能是 sha1/sha256
  base_branch: z.string().optional(),
  base_commit: z.string().regex(/^[0-9a-f]{40,64}$/i).optional(),
}).strict().optional()
```

  `ready` 必须带 `delivery`；`progress`/`blocked` 可选；`dropped` 不需要。主 Session 通过 Outbox 回原会话时，使用该分支/短 SHA，不输出 PR 链接；`completed` 是“工单完成”，不等于已合并。
- **宿主验证**（在 `engine.report` 之前，用只读 git 命令；不替代 OS 安全边界）：`branch === "agent/" + ticket.execution?.name`；本地仓库的 `refs/heads/<branch>` 解析等于 `commit`（worktree 提交直接更新该共享分支，无 push 步骤）；ticket worktree 的 `HEAD` 等于该 commit，且 `git status --porcelain` 为空（ignored 文件不算）；`base_branch`（若给出）等于配置的 baseBranch；`base_commit`（若给出）是 commit 与当前 base 分支的祖先，否则宿主可从 `merge-base` 推得并校验；不要求当前 base ref 一直未前进（人可能并行合并）。任一不满足，拒绝 `ready` 并返回具体缺失项，Ticket 不标 completed。实现可注入 `deliveryVerifier`（由 Runtime 用 `runAsWorker`/git 读取）到 ExecutorToolsHost。
- 其余 Report 语义保持：`progress` 内部进度；`blocked` 等具体人工决策/外部前置条件，可有安全的部分提交但明确未就绪；`failed` 执行器/环境错误；`dropped` 无需改动/不制造空提交/分支、不自动删除，不默认发终态消息。`waiting` 仍由 Executor 自动上报，不是人类交付。
- 没有 `follows` 时 `Assignments.report` 直接 `tickets.end(...,'executor','completed',at)`（`src/core/assignments.ts:99-132`、`src/core/tickets.ts:345-362`）；`orchestrator_reply purpose='result'` 对 `completed` 或最新 ready 的 live ticket 允许（`src/core/replies.ts:69-73`）。localgit 绝不能残留 `pr_number`/`follows` 把 ticket 永久挂起。
- 恢复提示改为 provider 化/中性：`src/core/assignments.ts:21` 的 “GitHub state” 和 `src/executor/dsh.ts:132-136` 的 “PR state” 改为检查 worktree/branch/git state，且不自动 reset/force push。S1 可先把这些常量文案改成 provider-neutral（不影响 GitHub 语义），更完整的 provider 化可后置。
- `runtime.emit` 的 `pullEndNotices` 调用（`src/app/runtime.ts:147-152`）加 `deployment.kind === 'github'` 守卫；`pullEndNotices` 对 `completed` 或非 `github:` follows 已返回空（`src/sources/github-pull.ts:90-105`），但类型和未来 local follows 要求显式守卫。`pullOf(ticket)`（`cards.ts:30`、`github-pull.ts:18-21`）对无 `github:` follows 安全返回 undefined；新 stateDir/localgit 不会产生 PR follows。不要只改卡片而保留 `pr_number` 绑定能力。
- `human_action`/attention 继续是现有问题/答复机制，不是硬审批；S1 不新增审批状态机。

### 3.5 能力矩阵：GitHub vs localgit（S1）

| 能力 | GitHub mode（现状） | localgit S1 | 后续 |
|---|---|---|---|
| Setup 身份/仓库校验 | `resolveDeployment` + gh | `resolveLocalGit` + 只读 git 校验（普通非 bare 仓库根、无 remote、base 存在）+ `repositoryProvider` 标记 | 多仓库/远端/bare provider 变体可选 |
| Worker `gh`/credential helper | 写 shim + GitHub credential helper + verify | `gh` 失败 shim，无 GitHub helper/insteadOf；隔离 `worker-gitconfig` 写本地 `[user]` 身份并校验 | 保留可选 GitHub 源时再组合 |
| Worker 提交 | prepare/提示词决定 | 在共享本地仓库上 `git worktree add` 的 ticket worktree/branch，Worker `git commit` 直接更新分支，**不 push/无 origin**；ready 带结构化 `delivery` 并由宿主验证 | 分支保护/评审流 |
| Ticket 入站/回信 | GitHub/Feishu Sources | **必须**启用 `localsession` + S1 最小 Bus（或测试注入；无 Source 则无法工作） | 其他 Source 可并存 |
| PR 绑定 / `pr_number` / auto-merge | 支持 | **不存在/禁用**；传 `pr_number` 被拒；无 `follows`，ready→completed | 可选本地分支评审 Source |
| `orchestrator_eval_read` 的 file/directory（GitHub repository 读取） | GitHub API (`readRepositoryPath`) | **禁用/隐藏**（message/root/parent/thread/image 等线程上下文仍可用；主 Session 可用自身只读 fs/bash 查看本地仓库） | 本地 git reader（`git ls-tree`/`show`，固定 base、限权、防路径穿越） |
| `github/...` 资源、`skill/github` | 存在 | **不列出/不注册**；旧调用返回清晰错误；`skill/feishu` 仍可用且 CLI notes 不含 gh | — |
| Prompt profile / 版本 | 现有 GitHub 文案/团队默认/版本键不动 | 独立 localgit prompt 包、team 默认、profile 命名空间；不注册 GitHub skill | 可扩展更多 profile |
| `orchestrator_policy_sync`、部分工具描述 | 原始文案 | 无 sync Source 时不宣称/隐藏；描述按 active Source/provider 生成 | 动态生成完整模型面 |
| `pullEndNotices`/GitHub links | 启用 | runtime 按 kind 守卫，localgit 不调用/不传 repository | 本地 merge notice 可后续 |
| HTTP/panel `setup.accounts` | `{repository,agent,feishu}` | 改为 provider 判别视图（github vs localgit path/baseBranch/author），不渲染 `@undefined`；Deployment 页只读显示 provider/path，编辑走 profile/根 Config | 面板热切换（延后） |
| 源码迁移/历史迁移 | schema v11、GitHub 迁移逻辑 | 不改 schema-10→11 迁移与 GitHub 历史常量；新 stateDir + KV provider marker；GitHub bundle rows 保持，S1 新增 localsession row 时同步 `tests/bundle-patch.spec.ts:31-32` 的精确列表 | 多 provider 同库/迁移 |

### 3.6 运行时/工具/资源的局部收窄

- **Prompt profile**：`Prompts` 在构造时绑定 `profile`（由 `machine.repositoryProvider.kind` 得出），`builtInParts(profile)`、`defaultPrompts(profile)`、`builtIn(config, part, profile)`、`composeSkill`、`skills()`、`validate`、`preview`、`history`、`defaultChanged` 全部按 profile；`github` 为默认且保持旧 KV 键/旧文本/旧 revision；localgit 使用独立 localgit 提示词与 profile 命名空间（例如 KV 的 `prompt-localgit:revision/version/...` 或等价带 profile 的键；`PromptVersion` 可带 `profile`，旧记录缺省 `github`）。`src/app/prompts.ts:42,50-70,120-148,164-236`、`src/app/context.ts:14-19`、`src/app/skill-files.ts`、`src/app/sessions.ts:314-326` 需适配；`src/app/migration.ts:12,290,304,320` 静态引用 GitHub 旧 `teamDefaults`/`autoMergeThreshold` 属历史迁移，**保持原样**，不要被 profile 重构带跑。`prompts/cli.md` 拆成 GitHub CLI notes 与 Feishu CLI notes（或独立 localgit cli notes），避免 Feishu skill 丢 lark-cli 或带 gh 指令。
- **HTTP/资源/工具读取模型面时传 active profile**：`src/app/http.ts:122-131`（`promptsView` 的 parts/defaults/builtin/defaultChanged/history）、`src/app/resources.ts:158-190`（prompts/defaults/skills）、`src/app/tools/main.ts:278-299`（preview/save）不得继续读取静态 `builtInParts()`/`sourceSkills`/全局 `defaultPrompts()`。`tests/fixtures/panel-server.ts:255-257,392` 等硬编码 GitHub 默认/skill 列表的 fixture 同步 localgit 变体。
- **`orchestrator_eval_read`**：`src/app/assessment.ts:66-80,240-267` 的 file/directory 分支调用 `readRepositoryPath`→GitHub API；localgit 下从 schema/描述与 `read()` 分支同时拒绝/隐藏（不是仅运行时抛错），不调用 `commands.api`。message/root/parent/thread/image 保持（由 localgit threadContext/Feishu 等 Source 提供）。`src/app/tools/main.ts:208-213` 的 schema/描述同步。
- **`orchestrator_read` / resources**：`RESOURCES`（`src/app/resources.ts:24-55`）中的 `github/…` 项、`ROUTES`（`:209`）的 `github/` handler、`resourceGrammar(executor)`（`src/app/tools/tool.ts:22-34`，当前静态调用）必须按 provider/capability 过滤；localgit 不宣告 github 资源，旧调用 fail closed 并给明确错误，不落到 `readGithub`/`commands.gh`。Feishu 资源仍按 Feishu 配置决定是否宣告（现状可参考 `src/app/resources.ts:53`）。
- **主 Session 其它工具描述**：`orchestrator_policy_sync`（`src/app/tools/main.ts:266-277`）在没有 syncable Source（如 localgit+localsession 无 sync）时不向模型注册/隐藏或返回明确 nothingToSync；`orchestrator_settings_save` 的 source 示例（`:253`）、thread follow 示例（`:243`）、`orchestrator_thread_unfollow/follow`（executor.ts:42-64）等的 `github:<n>`/Feishu 示例改为 provider-neutral/动态生成，避免旧模型指引。逻辑可保持通用；S1 可先做最小文案清理。
- **`Commands`**（`src/infra/commands.ts:64-98`）：`repository` getter/`gh`/`api`/`pages` 只在 GitHub 路径调用；改动后用 `deployment.kind === 'github'` 收窄 `github`/`repository`，localgit 误调用抛 `GitHub is unavailable in the localgit repository profile` 类明确错误，不走 undefined TypeError。`run`/`git`/`lark` 等命令执行保留。`scan`? no.
- **`stateView`/面板**：`src/app/http.ts:93-103` 的 `setupView.accounts` 改为 provider 判别视图（推荐 `repository: null | {kind:'github'; repository; agent} | {kind:'localgit'; path; baseBranch; author}`，Feishu 独立；旧 `accounts` 可只为 GitHub 保留 deprecated）。`src/client/deployment.tsx:47-68` 按 provider 展示，不把 localgit 身份加 `@`，不显示不存在的 GitHub account；`src/client/locales.ts:545-551` 的 “由 Source settings 推导” 文案在 localgit 下改为根部署配置说明；`src/client/route.ts:21-22`、`client/source.tsx:146-152`、`client/overview.tsx:28-30`、`client/app.tsx:76` 的 GitHub-only 修复/搜索空提示按 provider/local setup 适配；`tests/fixtures/panel-server.ts`/`tests/panel-deployment.spec.tsx` 等同步。
- **轮询/健康**：`SourceRegistry.instances()`（`src/sources/registry.ts:44-48`）对 localgit 旧库可能显示 `installed:false` 的 GitHub orphan；localgit 新 stateDir 自然没有。若做 provider 切换保护（§6）则旧库被拒；可选择在视图层过滤 github orphan（P2）。`SourceHost` 增加 `readonly repositoryKind: RepositoryKind`（Runtime 实现）；`src/sources/github.ts:110-121` 在非 github 时不注册、不启动 watch；`src/sources/kind.ts:44,106-108` 收窄/解耦。

## 4. 文件级改动清单（S1 实施参考）

### 4.1 新增文件

| 路径 | 内容 |
|---|---|
| `src/repository.ts` | `RepositoryKind`、`LocalGitConfig`、`RepositoryConfig`、`ProviderCapabilities`、`capabilitiesOf`、公共 Deployment 基础类型（如不想新增，可先并入 `src/deployment.ts`，但导出名保持一致） |
| `src/localgit.ts` | `resolveLocalGit`、只读 git 校验命令、错误码映射、provider 环境变量/身份辅助（纯函数便于测试） |
| `src/infra/platform.ts` | **已实现（Windows portability）**：跨平台绝对路径、`shellInvocation`（Windows `pwsh` / POSIX `sh`）、`.cmd` 调用与 `cmd.exe` 引号、子进程树终止 |
| `prompts/localgit/*.md` | 无 GitHub 的 localgit 默认提示词与团队默认（最小集见 §4.3） |
| `prompts/localgit/cli-*.md`（或等价拆分） | Feishu 与 localgit 的 CLI notes 分开；GitHub 继续用现有 `cli.md` |
| `docs/adr/ADR-04-localgit-provider.md` | 本文 |
| `docs/local-session-bus-s1-scope.md` | S1 范围、文件清单、验收 |
| `examples/profile.localgit.cordis.patch.yml` | 无 GitHub profile 示例：根 `repositoryProvider.kind: localgit` + path/baseBranch/author；禁用 `dsh-superagent-github`；启用 `dsh-superagent-localsession`（S1 最小配置） |
| `tests/localgit.spec.ts`、`tests/fixtures/localgit.ts` | resolveLocalGit 校验、provider 环境/变量、provider prompt/capability、真实 git 夹具；GitHub 默认未回归 |
| `tests/localgit-e2e.spec.ts`（或扩展 `tests/localsession.spec.ts`） | S1 无 GitHub 走通骨架（真实 Bus 子进程 + 临时普通本地 Git 仓库/worktree + 真实 Engine/Source/Store；见 S1 文档） |
| `tests/fixtures/program.ts` | **已实现（Windows portability）**：跨平台 Node 假 CLI（POSIX `#!/bin/sh` 包装 / Windows `.cmd` 包装）与 `runProgram` |
| `scripts/dsh-superagent.ps1`、`scripts/dsh-superagent.cmd` | **已实现（Windows portability）**：Windows 最小后台启动器（start/status/stop/restart），非 POSIX Python/tmux 控制器的等价替代 |

### 4.2 修改文件（按职责）

| 路径 | 改动 | S1 必须? |
|---|---|---|
| `src/deployment.ts` | 根 `Config` 加 `repositoryProvider`（非 volatile）；`Machine` 带 provider config；`Deployment` union + `DeploymentBase`；`resolveDeployment` 返回 `GithubDeployment`；`machineOf` 条件校验；`SETUP_FIELDS`/`setupFields` 不读隐藏 GitHub source；保留 GitHub 逻辑 | 必须 |
| `src/app/setup.ts` | `Setup.resolve` 按 `machine.repositoryProvider.kind` 分派；localgit 下 `checkAccounts` 不调用 GitHub；Feishu 保持可选；写/验证本地环境；provider marker 校验（§6） | 必须 |
| `src/setup.ts` | `SetupPlace` 增 `'localgit'`；新增 `localGit*` + `repositoryChanged` 错误码/中英文案 | 必须 |
| `src/infra/environment.ts` | `writeEnvironment`/`verifyEnvironment` 按 `kind` 分派；localgit 写无 GitHub credential 的 worker-gitconfig + 失败 `gh` shim + 本地 `[user]` 身份；中立 blocked 文案；保留 `verifyDirectory` | 必须 |
| `src/infra/commands.ts` | `deployment` union 收窄；GitHub 方法 localgit 明确拒绝；本地 git/lark 可用 | 必须（类型/防护） |
| `src/app/execution-environment.ts`、`src/app/views/settings.ts` | provider 四变量进 `environmentOf`/`declaredVariables`/prompt/settings view；签名接收 provider/deployment | 必须 |
| `src/app/prompts.ts`、`src/app/context.ts`、`src/app/skill-files.ts` | `PromptProfile`/profile-bound Prompts；`builtInParts/profile`、`defaultPrompts/profile`、`composeSkill`、`skills` 去掉无条件 github；profile 隔离的版本 KV/built-in/base；拆分 CLI notes；GitHub 默认常量保留 | 必须 |
| `prompts/localgit/*.md` | localgit 版角色/工作流/团队默认；见 §4.3 | 必须（最小集） |
| `src/app/runtime.ts` | 传 provider 给 Prompts/capabilities/资源；`toolHost.github` 仅 github；`pullEndNotices` 按 kind 守卫；`links()` 只给 github 传 repository；`SourceHost.repositoryKind`；环境变量含 provider；注入 delivery verifier（localgit） | 必须 |
| `src/app/tools/executor.ts` | `ExecutorToolsHost.github` 可选/按 provider；localgit 不生成 `pr_number`；增加 `delivery` + 调用宿主验证；移除 `host.github.deployment.github.login` 的构造期无条件读取；描述中性化 | 必须 |
| `src/app/tools/main.ts`、`src/app/tools/tool.ts` | `orchestrator_eval_read` schema/描述按 provider；`resourceGrammar` 按 capability；`policy_sync`/`settings_save`/thread 示例按 active Source/provider；preview/save 用 active prompt profile | 必须（至少 eval_read/resourceGrammar/preview；其余文案 S1 最小清理） |
| `src/app/assessment.ts`、`src/app/resources.ts` | localgit 下禁用 file/directory repository 读取；`github/...` 资源与路由不列/拒绝；prompts 资源用 active profile 默认 | 必须 |
| `src/executor/dsh.ts`、`src/core/assignments.ts` | 恢复/重试提示去掉强制 GitHub/PR 检查（改 git/worktree/branch state）；DshExecutor.prepare 仍只元数据，不改自动建 worktree；`prepareDirectory` 保持 `executor.prepare` 契约；prepare 失败语义不变；`RESUMED`/`RETRIED` 不再要求检查 PR/GitHub | 必须（文案小改）；prepare shell 的 Windows 化已在 §9 完成 |
| `src/app/http.ts`、`src/app/api.ts`（类型自动）、`src/client/deployment.tsx`、`src/client/route.ts`、`src/client/source.tsx`、`src/client/overview.tsx`、`src/client/app.tsx`、`src/client/locales.ts` | provider 判别 `accounts`/`machineView`；Deployment 展示 localgit path/baseBranch/author；修复错误页/Source 页/空状态/setup 提示；新增错误文案；`promptsView` builtin/defaults/skills 按 active profile | 必须（最小显示/路由） |
| `src/sources/kind.ts`、`src/sources/host.ts`、`src/sources/github.ts`、`src/sources/registry.ts` | `ChannelLinks` 独立；`SourceHost.repositoryKind`；GitHub plugin 非 github 时不 register/watch；`facts(environment)` 收窄；Registry 可选过滤 orphan github card | 必须（plugin 守卫）；orphan 过滤 S1 可延后 |
| `src/app/cards.ts`、`src/app/notices.ts`、`src/app/links.ts`、`src/sources/github-pull.ts` | 确认 pullOf/pullEndNotices 对 local ticket 安全；runtime 守卫；不改变 GitHub 逻辑 | 小/确认 |
| `src/kv.ts` | 新增 `runtime.repositoryKind`（provider 标记，不改 schema）；localgit prompt 版本键若走 KV 则同时新增 | 必须（标记）；prompt key 见 §3.6 |
| `cordis.patch.yml` / `tsdown.config.ts` / `package.json` | 保留全部现有 GitHub rows；`localsession` entry/export/insert 在 S1 中单独新增（见 S1 文档），并同步 `tests/bundle-patch.spec.ts:31-32` 的精确 row 列表；localgit 不新增 bundle 插件 | S1 中与 localsession 一起 |
| `examples/profile.cordis.patch.yml`、`docs/003-execution.md`、`docs/004-prompts.md`、`docs/005-panel.md`、`docs/006-deployment.md`、`docs/007-architecture.md`、`docs/008-cookbook.md` | 新增 localgit 部署/配置/变量/提示词/排障说明；`docs/007` Modules/Tests 表同步（`tests/docs.spec.ts:58-67`）；旧 GitHub 说明标明默认模式 | 必须（文档/测试同步） |
| `tests/deployment.spec.ts`、`tests/environment.spec.ts`、`tests/runtime.spec.ts`、`tests/prompts.spec.ts`、`tests/prompt-config.spec.ts`、`tests/tools.spec.ts`、`tests/model-surface.spec.ts`、`tests/cards.spec.ts`、`tests/http.spec.ts`、`tests/service-script.spec.ts`、`tests/fixtures/{deployment,host,panel-server,panel}.ts*` | 按 union/config/prompt profile 适配；新增 localgit 用例；保持 GitHub 默认精确文本/工具预算/skills 不变；新增 localgit surface 预算与清单 | 必须 |
| `tests/sources.spec.ts`、`tests/registry.spec.ts` | 验证 GitHub plugin 在 localgit 不 register/watch；SourceRegistry 视图/orphan 行为（若改）；`SourceHost.repositoryKind` | 推荐 |
| `src/client/locales.ts` 其它 `deployment*` 文案 | `deploymentDerivedHint`/`deploymentRepository`/`deploymentAgent` 等 provider-aware；localgit 搜索/概览提示 | 必须（最小） |

> 不要修改 `src/app/migration.ts` 的 schema 10→11 GitHub 历史迁移与常量（`teamDefaults`/`autoMergeThreshold`/`github-*` KV），也不要 bump `SCHEMA_VERSION`；本 ADR 不改 SQLite 表结构。

### 4.3 localgit 提示词最小集（S1 必须实际落文案）

不能只删 `skill/github` 或用运行时删句；现有逻辑跨句依赖，必须独立 pack。建议 `prompts/localgit/` 至少提供以下文件（无差异的通用文件可复用原 `prompts/shared.md`/`admission.md`，但内置映射须指向正确文件）：

- `worker.md`：用 git 而非 `gh`；在 ticket 分支 `agent/$DSH_SUPERAGENT_NAME` 工作；身份来自本地 git 配置/环境变量，不引用不存在的 `DSH_SUPERAGENT_GITHUB_*`；不创建 PR、不调用 GitHub API；结束报告带分支+commit+实际检查结果。
- `orchestrator.md`：不再“只代表部署的 GitHub 账号行动”；无 GitHub 账号/合并操作；本地安全规则为不更新 base、不合并、不删除分支；保留通用路由/不自行实现规则。
- `work.md`：把“创建/采纳 PR、绑定 PR、等 CI/review、无 PR 不算 ready、draft PR number、push 到 origin”等改为“worktree 本地分支/commit/实际检查/结构化 delivery/ready 报告”；保留授权范围、human_action/reply_to_trigger、hand back、scope 等通用规则；移除 `DSH_SUPERAGENT_GITHUB_*`；明确**不需要也不执行 `git push`**、不 reset/rebase 已提交分支、不更新 base、不自动 merge。
- `dispatch.md`：结果为本地分支/commit（未合并），不是 PR 链接/PR 合并通知；去掉 PR closure/merge notice、PR review/CI 直达规则；保留 follow-up、stop、human_action 转发规则。
- `subscriptions.md`：去掉“绑定 PR Thread/PR 合并关闭”；保留本地线程订阅、人类追问恢复、上下文规则。
- `replies.md`：去掉 GitHub comments/Feishu-only 文案；保留 reply purpose/ack/长度/不重复/问题回复规则；结果按“可审查本地分支+短 SHA+未合入”表述。
- `team/communication.md`、`team/scope.md`、`team/delivery.md`：去掉 PR 链接作为 ready、PR description Before/After、auto-merge `<merge CLI>`、Co-authored-by 通过 `gh api`、`gh pr view`、`filter-branch`/强推、关闭 PR 等全部 GitHub 专属段；改为本地分支自审、必要检查、人工合并、交付摘要；保留通用范围/证据/不刷屏规则。
- `handoff.md`、`handoff-orchestrator.md`、`handoff-worker.md`、`cli.md`、`admission.md`：移除 GitHub review/`gh`/PR repository 读取指引；`cli.md` 不直接改原文件（Feishu skill 共用，见 §3.6），新建 localgit CLI notes；`admission.md` 可复用但评估 repository 读取在 localgit 不可用需要文案一致。
- `skill/github`：localgit profile 的 `skills()` 不注册、`builtInParts`/`composeSkill`/HTTP/resources 默认值不包含；`skill/feishu` 若配置仍注册，但其 skill 文本/CLI notes 不应含 `gh`（`skills/dsh-superagent-feishu/SKILL.md:12` 有 “issue or PR” 语句，需适配/中性化或在该 profile 下调整）。
- profile 版本隔离：localgit 默认提示词/团队默认使用独立 revision/version/built-in 键（或等价 profile 命名空间）；GitHub 默认键/文本/旧 `overrides[part].base` 不变，避免旧 override 被标 “Default updated/removed”。localgit 新 stateDir 下 `PromptConfig` 缺省即 localgit 默认；`PromptVersion.profile` 如引入则旧值按 `github`。

## 5. 实施顺序（依赖）

1. **类型/配置层**：`repository.ts` + `deployment.ts` 的 Config/Machine/union；`tests/deployment.spec.ts` 新分支（默认 GitHub 不变；旧顶层 `repository` 仍给友好迁移提示）。
2. **localgit 解析与环境**：`src/localgit.ts`、`src/setup.ts`、`src/app/setup.ts`、`src/infra/environment.ts`、`src/infra/commands.ts`；单测校验/错误码/无 gh credential helper/身份写入；provider marker（§6）。
3. **执行变量与提示词 profile**：`execution-environment.ts`、`prompts.ts`/`context.ts`、`prompts/localgit/*.md`、`skill-files.ts`；测试 GitHub 默认文本不变、localgit pack 无 GitHub 指令且版本隔离。
4. **运行时能力收窄**：`runtime.ts`、`tools/executor.ts`、`tools/main.ts`/`tool.ts`、`assessment.ts`、`resources.ts`、`executor/dsh.ts`/`core/assignments.ts` 恢复文案、`http.ts` + client 显示。
5. **联调**：接入 S1 的 `localsession` + 最小 Bus + 普通本地仓库的 worktree prepare/delivery 验证；跑 `tests/localgit-e2e.spec.ts`；`github` 模式全套测试保持绿（在支持平台）。

每步应有可独立回退的提交范围；`kind === 'localgit'` 判断尽量集中在 `capabilitiesOf`/provider 函数/必要入口，不要散落成大量隐式分支。

## 6. 状态目录与 provider 标记

- `repositoryProvider.kind` 是部署级选择，会改变 Setup、提示词 profile、Worker 环境与工具能力；**不要在已有 GitHub 安装的 stateDir 上原地切到 localgit**（旧 Trigger/Ticket/outbox/Channel 仍指向 GitHub；旧提示词可能引用 GitHub；后台效果可能尝试投递到 GitHub Source）。localgit 使用全新的 `stateDir`。
- 建议在 `KV.runtime` 新增 `repositoryKind: record<RepositoryKind>('repository-kind')`；在 `Runtime` 写完 Store 后、写入 `masterId`（当前 `src/app/runtime.ts:104-105`）**之前**判定并记录：
  1. 读取 `stored = store.get(KV.runtime.repositoryKind)`；
  2. 读取 `hadMaster = store.get(KV.runtime.masterId) !== undefined`（fresh DB 此时还没有 masterId；旧 GitHub/旧 localgit 库有）；
  3. 若 `stored` 存在且不等于当前 `machine.repositoryProvider.kind` → 启动失败/`SetupError('repositoryChanged')`（要求换新 stateDir）；
  4. 若 `stored` 不存在且 `hadMaster === true`（旧库视为 `github`）且当前 kind 不是 `github` → 同样拒绝（旧 GitHub 库不能被 localgit 接管）；
  5. 若 `stored` 不存在且 `hadMaster === false`（fresh DB）→ 允许当前 kind，并立即写入 marker；若已存在 marker 且一致则继续。写入 marker 后现有 `masterId` 初始化照常。
- **不能简单把“无 marker”一律当 github**：否则全新 localgit stateDir 首次启动（无 marker、无 master）会误报 provider 不一致而永远起不来。上述“fresh DB 无 masterId”判定必须放在写 masterId 之前；或者在打开 DB 前读取文件/空库状态实现等价逻辑。若 `SetupError` 在 Runtime 构造期抛出则表现为插件启动失败（面板无法展示 setup 提示），S1 可接受；更好是把它作为 `Setup.run` 的 `SetupProblem` 显示。实现时需加测试：fresh localgit 可启动、fresh github 可启动、旧 github 库切 localgit 拒绝、localgit 库改 github 拒绝。
- 回退：改回 `repositoryProvider.kind: github` + 旧 stateDir/配置；GitHub 模式代码路径未改；本 ADR 不改 schema；localgit 的本地仓库分支/worktree 是普通 Git 资产，人工保留即可。localgit 的旧 stateDir 改为 github 会被 marker 拒绝；请使用旧 GitHub stateDir 或新目录。

## 7. 安全边界与平台风险

- **Worker 同 OS 用户且共享 `.git`**：Worker 与 DSH 同用户、`danger-full-access`（`docs/003-execution.md:27`、`src/app/sessions.ts:152`）；`git worktree` 与主仓库共享对象/引用/钩子/配置，Worker 可以修改主仓库的 base 分支或主工作区、修改 hooks/config、绕过 PATH 的 `gh` 失败 shim、访问操作者可读文件。本地仓库没有内置分支保护；本 ADR 不声称“Worker 不能改 main/不能写 base”。`localgit` 的权限/护栏是防误用，不是隔离。若需强制，另加独立 OS 用户/沙箱、受保护 hooks/ACL、或只能写 worktree 的受控 Git 代理；也可让每个 Worker 在受控副本里工作，但那是额外隔离设计。
- **`localgit` 只接受本机普通仓库根绝对路径且无 remote**：避免 URL/网络/误推到真实 GitHub；路径/分支校验用 argv，不拼 shell；`rev-parse --show-toplevel` 与 canonical 比较防子目录/父目录发现；不自动写 `safe.directory=*`。建议使用专用本地仓库或副本，不要直接用带有重要未提交修改/外部 origin 的主工作仓库；人工合并后如需同步到其他位置由人执行。
- **无 GitHub 凭据**：仍保留清 `GH_TOKEN`/`GITHUB_TOKEN`、隔离 gitconfig 的逻辑；localgit worker-gitconfig 不写 GitHub credential helper；`gh` 失败 shim 避免混淆（但不是防火墙：用户主目录的 gh config/其他名字 token 不由此清除）。
- **提示词/ready 校验不是安全边界**：`delivery` 验证能防误报/空交付/错分支，但不能防恶意 Worker 直接写本地仓库 base/主工作区；不要以它替代 OS 权限或审批。
- **平台**：Windows portability 工作包已实现并在本机 Windows 验证（§9）。Linux/macOS 的 POSIX 路径仍保留；Windows 上 prepare 需要 PowerShell 7（`pwsh`），Worker shim 为 `.cmd` + Node helper；`scripts/dsh-superagent`（Python/tmux/fcntl/ps）及 `tests/service-script.spec.ts` 仍 POSIX-only，Windows 使用 `scripts/dsh-superagent.ps1`/`.cmd` 或直接启动 DSH。Windows 上 `pnpm check` 为支持平台的自动验证入口（结果见 §9）。

## 8. 开放问题 / 需实现时确认

1. **平台**：用户已确认支持原生 Windows；portability 工作包（§9）已实现。S1 运行基线为 Linux/WSL2/macOS **及 Windows 原生**；POSIX/tmux 服务脚本仍仅 POSIX。Windows 上需 PowerShell 7（`pwsh`）用于 prepare；`scripts/dsh-superagent.ps1` 是轻量启动器，不等价于 POSIX 控制器的 tmux/健康检查退出码语义。
2. **根 Config 的编辑 UX**：`repositoryProvider` 在 DSH `ConfigForm` 是否可编辑/只读？S1 可只通过 profile YAML 配置、面板只读显示；面板热切换 provider 延后。
3. **`delivery` 的 schema 细节**：上述字段为 S1 建议；`base_branch`/`base_commit` 是否强制、是否存入 Ticket（以便离线审计/展示）留待 WP1/S1 实现时确认；无论怎样，`ready` 不得无宿主验证。
4. **`KV.runtime.repositoryKind`**：建议 S1 即实现（改动小、防止旧库误接）；若时间紧至少文档禁止共用 stateDir，并把检测纳入紧随任务。
5. **本地 repository 读/分支评审流**：S1 禁用 `orchestrator_eval_read` 的 file/directory 并用手工分支审查；若主动评估需要代码读取，或需要本地合并通知，列 S2 或单独任务。
6. **Feishu + localgit 的 skill 文案**：Feishu 仍可选，但其 SKILL.md 含 “issue or PR” 等语句；S1 需决定中性化还是仅在 localgit 下改文案。

## 9. Windows portability 工作包（已实现，2026-12-17）

用户确认要原生 Windows 支持后，先完成与 localgit provider 解耦的 portability 前置；它使当前 GitHub 模式与后续 localgit/Bus 模式都能在 Windows 原生启动。实现不依赖 WSL2/tmux。

| # | 原缺口 | 实现 | 验证 |
|---|---|---|---|
| 1 | `stateDir`/`executor.directory` 只接受 POSIX `/` 绝对路径 | 新增 `src/infra/platform.ts` 的 `ABSOLUTE_PATH`（POSIX `/`、盘符 `C:\`/`C:/`、UNC `\\`）与 `isAbsolutePath`；`src/deployment.ts` 的 `Config.stateDir`、`src/policy.ts` 的 executor `directory` 使用该规则；`localgit` 将来沿用同一 helper | `tests/deployment.spec.ts` 在 Windows 用 `join(tmpdir(),...)` 通过；相对路径/`~/dir` 仍被拒；GitHub 默认测试通过 |
| 2 | `workerProbe`/Feishu 探测用外部 `env PATH=...` 命令 | `Probe = (argv, env?) => Promise<string>`；`workerProbe` 直接 `runAsWorker(..., { PATH: withoutDirectory(...), ...env })`；`resolveFeishuBot` 用 `probe([cli,...args], { LARKSUITE... })`，不再拼 `env` | `tests/deployment.spec.ts`（gh/lark 假 CLI）通过；真实 Windows 无 `env.exe` 也能探测；GitHub 默认/Feishu 行为保持 |
| 3 | `executor.prepare` 写死 `sh -c` | `shellInvocation(command)`：POSIX → `sh -c <command>`，Windows → `pwsh -NoLogo -NoProfile -NonInteractive -Command <command>`；`DshExecutor.prepareDirectory` 使用之；本地仓库 prepare 文档补 PowerShell 7 等价示例（要求 `pwsh` 在 PATH） | `tests/runtime.spec.ts`、`tests/runtime-concurrency.spec.ts` 用平台 shell 断言通过；Windows 上 `pnpm check` 通过。未在自动测试中启动真实模型执行 PowerShell prepare，S1 本地仓库 E2E 会覆盖 |
| 4 | Worker `gh`/`lark-cli`/blocked 命令 shim 为 `#!/bin/sh`；`execFile` 不能直接运行 `.cmd` | Windows 写 `worker-bin/<name>.cmd` + 受管 `<stateDir>/worker-shim.cjs`：helper 移除 `worker-bin` 后在需要时经 `cmd.exe` 调用真实 CLI（含自身为 `.cmd` 的情况）、继承 stdio 并回传退出码；`Commands.run` 与 `runAsWorker` 用 `spawnInvocation` 包装 `.cmd`/`.bat`；`credentialHelper`/Windows `workerGitConfig` 使用正斜杠以避开 Git 对反斜杠的引号转义；`written` 接受 `.cmd` 的 `rem` 标记；`terminateProcess` 在 Windows 用 `taskkill /T /F` 终止 Feishu consumer 进程树；`tests/fixtures/program.ts` 提供跨平台 Node 假 CLI + `runProgram`；`promptFile` 用 `resolve` 处理跨盘绝对名 | `tests/environment.spec.ts`（Windows 12 passed / 1 skipped，POSIX askpass 跳过）、`tests/runtime.spec.ts`（91 passed）、`tests/runtime-concurrency.spec.ts`（56 passed）、`tests/sources.spec.ts` Feishu consumer（7 passed）、`tests/commands.spec.ts`（19 passed）均在 Windows 通过。Windows 的 `gh`/`lark-cli` 目标可为 `.exe` 或 `.cmd`；POSIX shim 原样保留 |
| 5 | POSIX Python/tmux 启动脚本；PATH/权限/`sh` 测试夹具 | 新增 `scripts/dsh-superagent.ps1`（start/status/stop/restart，后台启动 `dsh --profile <name> --no-open`，PID/日志写入 `.artifacts/control` 与 `.artifacts`，停止用 `taskkill /T /F`）与 `.cmd` 包装；POSIX `scripts/dsh-superagent` 保持不动；测试夹具改为 Node 假 CLI/平台 PATH/平台 shell，`tests/docs.spec.ts` 统一 `/` 路径与 CRLF，`tests/store.spec.ts` 的 POSIX mode 断言语义在 Windows 跳过，`tests/service-script.spec.ts` 整个 POSIX 控制器套件在 Windows skip；其余测试按平台调整 | `pnpm check` 在本机 Windows（Node v26.12.1、pnpm 11.7.0）通过：typecheck/build 成功；测试 **58 个文件通过 + 1 skipped（59）**，**1180 passed / 17 skipped（1197）**。17 skipped = service-script 15（POSIX/tmux 控制器）+ environment 1（POSIX askpass）+ store 1（POSIX 权限位）。`scripts/dsh-superagent.ps1 help` 与 `status` 已 smoke；未用真实 DSH profile 验证后台启动全流程 |

### 9.1 Windows 支持边界与注意事项

- **PowerShell 7（`pwsh`）是 Windows 上 prepare 的运行时依赖**；DSH 的 Worker 预设已经按 `win32` 使用 `pwsh-sandbox`（`cordis.patch.yml`），与该方向一致。`executor.prepare` 的文档/示例需按平台给 POSIX `sh` 与 Windows `pwsh` 两版。
- **POSIX-only**：`scripts/dsh-superagent`（Python `fcntl`/`tmux`/`ps`）及其 15 个测试、POSIX `GIT_ASKPASS` 行为测试、POSIX 文件 mode 断言不在 Windows 强制运行；Windows 使用 `.ps1` 启动器或直接启动 DSH。GitHub/Feishu 的 Windows 真实服务未在本机用真实账号/C++ CLI 端到端验证，但委托给 CLI 的 argv/env/启动/停止路径已由假 CLI 测试覆盖。
- **Windows 启动器是轻量版**：`scripts/dsh-superagent.ps1` 不做 POSIX 控制器的 tmux 会话管理，也没有完全照搬其 exit code 2/3 语义，仅提供后台启动、PID/日志、状态查询（可选调用 `/orchestrator/api/state`）、停止与重启；`status` 在未运行时退出 1。正式 S1 可直接 `dsh --profile <localgit-profile>` 前台运行，不依赖该脚本。
- **测试/CI**：仓库原先没有 CI 配置；本次以当前 Windows 机器上 `pnpm check` 全绿为门槛，Linux/macOS 仍应在其 CI 跑同一命令（POSIX 分支代码未删除，platform helper 对 POSIX 默认路径保持原语义）。服务脚本测试的 skip 是显式平台边界，不算通过。
- **后续 localgit/Bus 实现仍须遵守**：Windows token 文件 `0600` 不等价 ACL（Bus 需当前用户 ACL/DPAPI 或明确由 NTFS 权限保护）；本地 Git 路径/仓库校验用 `isAbsolutePath`/`realpath`；prepare 使用 `shellInvocation` 的平台 shell；不要重新引入 `env` 包装器或仅 POSIX 绝对路径正则。

## 10. S1 实现与验收记录（2026-12-18）

本 ADR 与 [S1 范围](../local-session-bus-s1-scope.md) 的实现已由多个 subagent 分波完成（provider/Setup、prompts、runtime、localsession、Local Session Bus、E2E）；lead 独立复跑并验收。

### 10.1 已落地交付

- **Local Session Bus**：独立子包 `local-session-bus/`（纯 Node ESM + 内置 `node:sqlite` + 本地 pinned `ws@8.18.3`，无外部 broker；`bin/bus.mjs`、`src/{cli,config,store,server,dlp}.mjs`、测试、README）。实现单写者 SQLite WAL、human/agent 主体、Bearer + Host/Origin 校验、REST 消息/分页、WS ID-only wake（提交后广播）、幂等/冲突、thread/seq、高置信度凭据预写入拒绝、body-free 审计/日志。真实子进程 HTTP/WS 测试 **32 passed / 1 POSIX-only skipped（33 tests）**。
- **localgit provider**：`src/repository.ts`、`src/localgit.ts`、`src/deployment.ts`、`src/app/setup.ts`、`src/infra/environment.ts`、`src/infra/commands.ts` 等；`repositoryProvider` 根配置、判别 `Deployment`、`resolveLocalGit` 校验、localgit 隔离 worker gitconfig/身份/失败 `gh` shim、provider marker（fresh/legacy/switch 防护）、Windows `.cmd`/helper 复用。
- **localsession Source**：`src/sources/localsession.ts`、`src/kv.ts` 游标、`SourceChannel.send` 获得 config（`kind.ts`/`registry.ts`，Outbox 未改）、构建 entry/exports/`cordis.patch.yml`、`examples/profile.localgit.cordis.patch.yml`、真实 Bus 的单元/插件测试。
- **localgit profile 运行时**：`prompts/localgit/`（15 个英文提示词/团队默认）、`Prompts` 按 profile 隔离版本键与内置文本、`skills()` 不注册 GitHub（Feishu skill 中性化并保留 lark-cli）、四执行变量注入、`orchestrator_report` localgit 无 `pr_number` 并新增结构化 `delivery` + 宿主只读 git 校验、`orchestrator_eval_read` 禁用 file/directory、`github/...` 资源与 GitHub skill 隐藏、`pullEndNotices`/links 守卫、恢复文案中性化、HTTP/客户端 provider 判别 `accounts.provider` 显示、测试同步。
- **验证资产**：`tests/localgit.spec.ts`、`tests/localsession.spec.ts`、`tests/localgit-e2e.spec.ts`（4 个 E2E：真实 Bus 子进程 + 临时普通非 bare 无 remote Git 仓库 + 真实 Runtime/Engine/Store/localsession/Outbox + 真实 git worktree/commit + 宿主 verifier；覆盖 happy path、纯 REST 补齐/中断重试/重复/重启、Bus+Runtime 重启、ready 反例）及既有测试更新。

### 10.2 独立验收结果（本机 Windows，Node v26.12.1 / pnpm 11.7.0）

- `pnpm check`（lead 在复核修复后独立复跑，exit 0）：`pnpm typecheck` 通过；`pnpm build` 通过（生成 `lib/localsession-watch.js` 等）；全量 **61 passed + 1 skipped test files（62）**，**1236 passed / 17 skipped（1253）**，约 122s。
- `pnpm --dir local-session-bus check`：build 通过；**32 passed / 1 skipped / 0 fail（33 tests）**（skip 为 POSIX 权限位检查，Windows 预期）。
- 17 个 skipped 为显式 POSIX-only（`tests/service-script.spec.ts` 15、`tests/environment.spec.ts` POSIX askpass 1、`tests/store.spec.ts` POSIX mode 1），未伪装为通过。
- E2E 实际执行了真实 Bus HTTP/WS、真实本地 Git 仓库/worktree/commit、真实 `orchestrator_report` delivery 校验与 Outbox 写回；`Commands.prototype.gh`/`api` 调用数为 0；`gh` shim 在 localgit 下按预期失败退出。**未运行真实模型/真实 DSH 进程的手动 smoke**，因此不把脚本化 DSH host 的结果称为真实模型产品验收。

### 10.3 S1 已知偏差/遗留（不影响上述验收，已明示）

- **复核后已修复**：① 独立复核 P1——`verifyLocalGitDelivery` 现在**始终**用配置 baseBranch 求 merge-base 并要求交付 commit 不等于 merge-base（至少一个新提交），且 `git diff --quiet <merge-base> <commit>` 必须为退出码 1（存在净变更）；`commit=base`、`--allow-empty` 空提交、改后还原/树相同均拒绝 ready，即使省略 `base_branch`/`base_commit` 也做血缘与非空校验。② 复核 P2——Bus 单写者锁改为独立 SQLite advisory lock（`BEGIN IMMEDIATE` 持有至进程结束），不再有 JSON pid 锁半写/误删竞态；旧 JSON 锁可兼容迁移；并发冷启动测试通过。③ 复核 P2——localgit Setup 的 git probe 新增 `localGitProbe`/`gitProbeEnvironment`：以 undefined tombstone 隔离宿主继承的 `GIT_*`/`GIT_CONFIG_*` 等，remote 检查加 `--local`；继承污染下仍正确校验收到的普通仓库。
- **S1 剩余已知债**：已验证的 `delivery` 结构目前只用于宿主校验，尚未持久化进 `Assignment.report`/Ticket；localgit 的最终“分支+短 SHA+尚未合入”文案由 `prompts/localgit` 约束（自动化 E2E 的主 Session 回复为脚本化），重启后主 Session 只能从 summary 取该信息；S2 可持久化 delivery 并在 `orchestrator_reply purpose=result` 校验/附加。Windows 下 Bus 被强杀时不走优雅关闭（依赖 SQLite WAL 恢复，残留 port-file 需按 pid 匹配；新锁由内核释放、无 stale pid 问题）。
- Bus S1：POST 新建与幂等重放均返回 200（非 201）；`next_seq` 为页游标（空页=请求 after_seq）；未知 conversation GET 返回空页不建库；`from` 字段被拒（400 forbidden_field）；Host 接受 127.0.0.1:port 或 localhost:port，Origin 若提供须严格等于 `http://<Host>`；DLP 为高置信度规则（无解码/熵/误报申诉）；无 HMAC 审计链、限流、保留/归档、备份恢复、token 轮换、conversation ACL、SSE/审批/控制消息（S1 范围外）。
- localgit S1：`authorName/authorEmail` 与 `baseBranch` 显式必填；`.git`/子目录/bare/有 remote 的仓库被拒；只读校验不验证 ACL/push 强制；Worker 仍与操作者同 OS 用户共享 `.git`，不是分支保护/隔离边界；prepare 在 Windows 需 `pwsh`，真实模型下的 PowerShell prepare 未自动验证；本地仓库无 remote 是 S1 的防误推约束，不是安全边界。
- `SourceHost.repositoryKind` 在类型上可选以兼容旧手写 fixture（Runtime 始终赋值；缺省按 GitHub 处理）；`localsession` 在 Node v26 上用全局 WebSocket 的 `{headers}` 二参形式鉴权（未增加根 `ws` 依赖；Node 22.19 若全局 WebSocket 不支持该形式，则 REST 轮询兜底仍工作）；未实现 `threadContext`（S2）。
- `accounts.provider` 为新增判别视图，旧 `accounts.repository/agent` 保留兼容（localgit 下为 null）；localgit prompt 的 KV 隔离键在 `prompts.ts` 内由 `KV.prompts` 前缀派生（未改 `src/kv.ts`）；旧 GitHub stateDir 的 orphan GitHub Source 卡片未做视图过滤（新 localgit stateDir 无此问题）；localgit 下 Feishu 同步在工具构造后才变为 syncable 时不会重新注册 `policy_sync`（S1 可接受）。
- S1 未做（S2+）：`threadContext`、SSE/Worker 事件、审批硬强制、WS 控制/取消、Web 控制台/TUI、文件收件箱、指标/日志轮转/备份恢复、本地 PR 审查流、多 conversation/多主体 ACL、真实 GitHub/Feishu Windows 账号端到端 smoke。

## 11. S2 进展（2026-12-19）

S2 已实现并验证，详见 [Local Session Bus S2 验收](local-session-bus-s2-acceptance.md)。摘要：

- **Bus v2**：schema v2 + `schema_migrations` 账本（v1 库原地无损迁移）、信封 `schema_version:1`、`thread=` 过滤与 `head_seq`、`worker_events` + `POST /v1/worker-events` + `GET .../events` + SSE `/v1/events`（`Last-Event-ID` 续传、TTL/resync、心跳、连接上限）、未知 kind 死信队列（202）与 replay、审计 `payload_hash`。`local-session-bus` 56 tests：55 passed / 1 POSIX skipped。
- **fork**：`localsession.threadContext`（thread/root/parent 有界分页、bot 标记）与 `initialCursor:'latest'|'all'`（默认 latest，用 `head_seq` 基准，不回放历史）；已验证 `delivery` 持久化到 `Assignment.report`、resources/notices 可见（重启可读）；localgit `orchestrator_reply purpose='result'` 在非 Feishu 渠道由宿主追加 deterministic footer `Local delivery: branch …, commit <7位短SHA> (not yet merged into <base>).`（Feishu 受 100 词上限，不追加，靠 prompt 自述）；`ticket/<id>/result` 与 latest report 同属，顶层 delivery 带 `delivery_assignment_id`。
- **验收（lead 独立复跑，复核修复后）**：`pnpm check` 通过：61 passed + 1 skipped files（62），**1248 passed / 17 skipped**；typecheck/build 通过；Bus **55 passed / 1 skipped（56）**。
- **独立复核修复**：2 个 P1（REST events gap 检测 → `last_event`/`resync_required`；死信/消息 id 双向 409）+ 6 个 P2（cursor 连续性 resync 处理 TTL 中间空洞、Feishu footer 长度、delivery 归属、threadContext 取消、v1 回退状态、README 旧值）均已修复并复验，详见 S2 验收 §3.1。
- **尚未实现（后续 S3–S5）**：Worker 事件生产者桥接（fork 侧）、WS 双向控制/取消、审批队列与宿主强制点、订阅/ack/重投、CLI/TUI、Web 控制台、备份恢复/metrics/限流/HMAC 链、浏览器鉴权与 conversation ACL、真实模型/真实 DSH smoke、压测与安全报告。

## 12. S3 进展（2026-12-19）

S3 已实现并验证，详见 [Local Session Bus S3 验收](local-session-bus-s3-acceptance.md)。摘要：

- **Bus 审批队列（schema v3）**：`approvals` 表 + 索引、v1/v2→v3 原地迁移；`POST /v1/approvals`（agent only）、`GET /v1/approvals`、`GET /v1/approvals/{id}`、`POST /v1/approvals/{id}/decide`（human only，version CAS/幂等/过期）、`POST /v1/approvals/{id}/cancel`（human 或 requester agent）；lazy expire + 后台 sweep；`approval.*` 审计（仅元数据/hash）；`--approval-*` CLI 参数。`local-session-bus` 132 tests：131 passed / 1 POSIX skipped（含 S4 WS 控制 / S5 运维与收件箱）。
- **fork Worker 活动事件桥**：`src/app/worker-events.ts` 在 localgit+localsession 启用时监听 `session/event`，将 Worker 的 reasoning/tool-call/tool-return/turn 事件映射为 Bus `thinking/tool_call/tool_result/status/done/error`（payload ≤4096B 截断，稳定幂等 id，correlation=ticket.id，有界队列 256，失败丢弃不重试）；Bus SSE/REST 可见。
- **fork 协作式审批工具**：`src/app/approvals.ts` + `orchestrator_request_approval` / `orchestrator_check_approval`（仅 Worker、仅 localgit+localsession 可用；校验 approval 属于当前 ticket；wait ≤30s 短轮询）。明确是**协作式人工确认，不是硬审批安全边界**。
- **`busctl` CLI + 轻量 Web 控制台**：`bin/busctl.mjs`（status/send/tail/events/conversations/approvals/dead-letters）、`GET /console` + `/console/app.js`（静态壳、sessionStorage token、textContent、CSP）、新增 `GET /v1/conversations`。
- **S5 运维**：`GET /metrics`（Bearer 的 Prometheus 文本，低基数、无正文）、`bin/bus-backup.mjs backup|verify|restore`（在线备份/校验/恢复 + 锁与覆盖保护 + 真实 Bus 恢复演练）、[运维手册](local-session-bus-operations.md)（启停/日志/迁移/备份恢复/指标/排障/安全）。
- **验收（lead 在复核修复后独立复跑）**：`pnpm check` 通过：62 passed + 1 skipped files（63），**1260 passed / 17 skipped**；typecheck/build 通过；Bus **131 passed / 1 skipped（132）**。
- **独立复核与修复**：2 个 P1（busctl 游标参数被忽略；WorkerEvents 跨重启 id 冲突丢事件）+ 7 个 P2（队列 in-flight、审批工具按票据注册、POST 重放 lazy expire、审批稳定 id、resync 消费、conversations after 校验、README）均已修复并复验；详见 S3 验收 §5.1。
- **尚未实现**（截至 S3）：审批推送通知/多审批人、限流/HMAC 审计链、token 轮换/ACL、真实模型/真实 DSH smoke、CI 配置。（WS 双向控制、文件收件箱、`/metrics`、备份恢复、压测/安全报告、DSH 硬审批已在 S4/S5/S6 完成。）

## 13. S4/S5 收尾与最终验收（2026-12-19）

- **S4 完成**：`/v1/ws` 客户端→服务端请求 `send_message`（与 REST 共用核心校验/幂等/死信/审计/权限，response 先于自身 wake）、`approval_response`（仅 human）、`cancel_approval`（human/requester agent）；`request_id` 回显非幂等键、坏帧安全、入站帧 ≤64KiB、每连接在途 ≤8、`cancel_task` 返回 `unsupported_operation`；真实 WS 测试 5 条。文件收件箱 `bin/bus-inbox.mjs`（in/done/failed/out + 游标 + 原子写 + 幂等派生 id + 失败隔离 + 重启不重不漏；19 tests）。`/metrics`、`bin/bus-backup.mjs backup|verify|restore`、[运维手册](local-session-bus-operations.md)。
- **文档/报告**：[最终验收记录](local-session-bus-final-acceptance.md)（原计划 §11/§14 逐项对照与残余清单）、[性能报告](local-session-bus-performance-report.md)（P95 wake 6.2ms）、[安全报告](local-session-bus-security-report.md)、benchmark 脚本 `scripts/bench-local-session-bus.mjs`。
- **最终自动化结果**：根 `pnpm check` 通过：62 passed + 1 skipped files（63），**1260 passed / 17 skipped（1277）**；Bus `pnpm --dir local-session-bus check` 通过：**131 passed / 1 skipped（132 tests）**。17+1 skip 为显式 POSIX-only。
- **最终目标剩余（明确未完成）**：真实模型/真实 DSH Desktop 进程 smoke（含硬审批人工点击）、审批推送通知与超时重通知、多审批人/quorum、独立 TUI、限流/HMAC 审计链/token 轮换/token ACL/TLS/cookie 会话、CI 配置、长稳压测、真实 GitHub/Feishu Windows 账号验收。（硬审批已在 S6 实现，见 §14。）

## 14. S6：DSH 硬审批接入（2026-12-19）

依据运行中 DSH Desktop 的 `docs/subsystems/approval.zh.md`、`tools.zh.md`、`permission-presets.zh.md` 与安装包类型（dsh-tools / dsh-user-approval）实现 **opt-in 硬审批**：

- **开关**：`localsession` config `approvalMode: 'off' | 'ask'` 默认 `off`。`ask` 需 localgit + localsession 启用 + 合法 loopback busUrl + 绝对 tokenFile。localgit 下启动即挂 pass-through listener 以支持运行时启用；`off` 时不 `setPolicy`、不建审批、零网络。
- **强制点**：`Sessions.ensure` 在 `ctx.permissionPresets.set(session,'danger-full-access')` 之后 `ctx.approval.setPolicy(agent,'ask')`；Runtime 注册 `tools/pre-execute` waterfall，对“有 localsession 渠道的 Worker ticket”及其子代理（沿 `parentSession` 回溯到 live Worker，≤8 跳）的**所有非 `orchestrator_*` 工具**返回 `{kind:'ask',reason,displayReason}`；`preExecute` 幂等 `setPolicy('ask')`（覆盖运行中启用/旧 Worker/子代理）。Settings 保存 localsession 设置后 `HardApprovals.refresh()`：安装/重新 apply live agents，无需重启。
- **应答者**：`approval/request` waterfall answerer 仅认领本 fork 的 qualifying Worker（含子代理）；用 `Approvals` 向 Bus `POST /v1/approvals`（conversation/thread=ticket 的 localsession 渠道；`correlation_id=ticket.id`；summary 含工具名+参数预览+reason；action=`{tool,call_id,reason,arguments_preview}`），每个新请求 **fresh `hr_<uuid>` id**（一次性 grant 不可复用）；500ms 轮询至终态：`approved→allowed-once`、`rejected→rejected`、`expired/cancelled→cancelled`、Bus 错误/异常→`unavailable`（fail closed）；`req.signal`/lifetime/stop abort → `cancelled` 并 best-effort `cancel` Bus pending；dispose 清理。
- **参数预览**：`exec.arguments` 的有界脱敏 JSON（敏感 key/凭据 pattern → `[redacted]`；≤1500 字符 + 截断标记；每字符串 ≤400、对象 ≤24 key、数组 ≤12、深度 ≤4），pre-execute→answerer 间 256 条/5 分钟 TTL 一次性 Map；Bus DLP 仍扫描，命中 422 → unavailable。console 审批卡展示 action（textContent），`busctl approvals show` 输出 action。
- **关闭窗口**：`stopped/lifetime aborted` 时 qualifying Worker 的 pre-execute 返回 `{kind:'cancel'}`（不再 `next()`），answerer 直接 `cancelled` 不建审批。
- **提示词**：`prompts/localgit/work.md` 条件段落（开启时工具调用可能暂停等待审批、不要重试/绕过、拒绝后报 blocked）。
- **复核与修复**：独立复核发现 4 P1（子代理绕过、allowed-once 复用、审批缺参数预览、运行时启用 fail-open）+ 3 P2（取消未清 Bus pending、同进程重启未重新 applyPolicy、shutdown 窗口 fail-open），均已修复；修复经针对性复核确认关闭（复验另列 4 个低风险 P2：预览桥 key 冲突、POST 响应丢失 orphan pending、hint 旧文案、live parent 链边界；前三已修，后一保留为已知边界）。见 [最终验收](local-session-bus-final-acceptance.md) §7。
- **验收**：根 `pnpm check` 通过：63 passed + 1 skipped files（64），**1270 passed / 17 skipped（1287）**，约 244s（S8 后机器负载较高）；Bus 132 tests / 131 passed / 1 skipped；`tests/hard-approvals.spec.ts` 9 tests。未做真实 Desktop DSH 人工点击验收；审批推送通知/超时重通知/多审批人/quorum 未做。

## 15. S7：审批通知与 CI（2026-12-19）

- **WS 审批通知**：新增服务端 `type:'approval'` 帧（9 字段元数据：event/approval_id/approval_no/status/conversation/thread/version/updated_at）——每次已提交的 approval transition（requested/approved/rejected/cancelled/expired）向所有已认证 WS 连接广播一次，仅 COMMIT 后；幂等/回滚/冲突/403/DLP 不广播；lazy expire 与后台 sweep 经 store CAS 真正转换行驱动；同事务内先 expired rows（approval_no 序）后目标 transition。无正文/summary/action/token；`approval_event` 元数据日志；慢连接可跳帧（REST `/v1/approvals` 为 source of truth）。
- **`busctl approvals watch`**：轮询 `GET /v1/approvals` 对比状态，输出启动快照与变化行；`--status/--conversation/--interval/--count/--once`；轮询会触发服务端 lazy expiry（文档说明）。
- **验证**：Bus `pnpm --dir local-session-bus check`：**137 tests / 136 passed / 1 skipped**（build 23 ESM files）；新 `test/approval-notifications.test.mjs` 5 tests；根 `pnpm check` 维持 63 passed + 1 skipped files（64）、1270 passed / 17 skipped（1287）。
- **CI**：新增 `.github/workflows/ci.yml`（windows-latest、pnpm 11.7.0、Node 26.12.1：root `pnpm check` + `local-session-bus` check）。未在 GitHub Actions 实际运行；无 POSIX CI job（POSIX-only 测试未在 POSIX runner 复验）。
- **仍未做**：到期前重复提醒/多审批人/quorum、真实模型/DSH Desktop 人工点击验收、独立 TUI、限流/HMAC 审计链/token 轮换/ACL/TLS、Linux/macOS CI、长稳压测。

## 16. S8：真实环境验收（DSH 0.3.0-rc.4，2026-12-21）

- **环境**：Windows 11；安装的 DeepSeek Harness CLI **0.3.0-rc.4**；从 `web` 模板新建的 `superagent-acceptance` profile（链接本仓库构建产物）；真实模型 `deepseek-official/deepseek-flash`（reasoningEffort high）；真实 Local Session Bus（127.0.0.1:4412）；真实本地 Git 仓库（seed commit `c1dc620`）；`approvalMode: ask`。
- **成功路径**：Bus command → localsession → Router 用真实模型接受 Ticket `1d7371562a129dd61c25be8d62c0b922` → PowerShell `executor.prepare` 建 worktree/branch `agent/add-hello-file-two-1d7371562a12` → Worker 10 步/11 次 tool call，**9 个 hard approval 在 Bus 由 `alice` 经 `busctl approvals decide` 批准**（无 `orchestrator_*` 审批）→ 写 `hello.txt` 并 commit `1b0e1e6`（只增该文件）→ `orchestrator_report ready(delivery)` → 宿主真实 git 校验通过 → Ticket ended → Bus result 含 host footer。Worker 活动事件经真实 Bus 写入（44 条）。
- **发现并修复的 0.3 兼容问题**：
  1. `src/app/sessions.ts`：0.3 在 Windows 的 preset 继承工具是 `pwsh` 而不是 `bash`；主 Session 的 `tools.restrict` 写死 `bash` 导致 `unknown inherited tool "bash"`、插件激活失败。改为 `MASTER_TOOLS`（`skill,bash,pwsh,read,read_image,job_output,job_list,job_kill`）经 `agent.ctx.tools.get(name, parent)` 过滤；0.2 列表不变，0.3 Windows 得到 `pwsh`。
  2. `src/app/hard-approvals.ts`：0.3 web profile 把 `approval/request` 转发给浏览器 remote waterfall answerer，它排在前并挂起等待 → 我们的 answerer 未被调用，Worker 停在 `approval/asked`、Bus 无审批。改为注册时 `{ prepend: true }`，先认领本 fork Worker ticket，其余 `next()`。
  3. `package.json`：`engines.dsh` → `^0.2.1-alpha.2 || ^0.3.0-rc.4`（验收时通过 `dsh plugin … allow-version … --accept-risk` 显式豁免后安装；`peerDependencies` 未扩，pnpm 仅 warning）。
- **边界**：人工批准经 `busctl` human token 而非浏览器点击；单模型/单 ticket；GitHub/Feishu/子代理审批未在 0.3 复验；详见 [真实环境验收记录](../local-session-bus-real-environment-acceptance.md) §4。
- **测试**：补 S8 回归（`tests/runtime.spec.ts` 的 pwsh-only preset 主 Session 限制；`tests/hard-approvals.spec.ts` 的 prepend 注册/顺序）。
