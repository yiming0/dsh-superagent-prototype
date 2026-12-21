# 计划文档：DeepSeek Super-Agent 本地会话沟通服务 + Fork 源码整合

**版本**：v1.0-final-target
**文档性质**：最终目标计划文档，不设阶段划分，不按天排期。
**仓库前提**：已将 `deepseek-ai/dsh-superagent-prototype` fork 到本地仓库。
**定位**：在 fork 仓库中新增本地会话总线（Local Session Bus）Source 适配器，为 Super-Agent Router/Worker 提供 local-first 的消息接入、会话线索、状态反馈、审批与审计通道，替代飞书/GitHub 在原型中的 Source/Sink 角色。

---

## 1. 最终目标

建成一个本地可运行的会话沟通服务，并完成与 fork 仓库的整合，满足：

1. 人类、脚本、CI、Router、Worker 都能通过统一接口发布和订阅消息。
2. 以 `conversation + thread` 为一等公民，多个 Worker 可围绕同一线索协作。
3. WebSocket 提供双向控制与 ID-only 实时唤醒；SSE 提供流式状态反馈。
4. 审批请求持久化，服务重启不丢，人类应答后 Worker 可恢复。
5. 默认绑定 `127.0.0.1`，具备令牌认证、Origin 校验、凭证预写入拒绝、body-free 审计日志。
6. 以 Source 插件方式接入 fork 仓库，不侵入 Router/Worker 核心逻辑。
7. 单机零外部 broker 依赖，SQLite WAL 为唯一消息真相源，支持备份与恢复。
8. fork 仓库保留 GitHub/飞书 Source 作为参照或并存，本地通道成为一等 Source。

**成功定义**：任何授权主体都能通过本地接口向 Router 发送指令；Router/Worker 围绕 conversation/thread 协作；状态流式可见；审批可恢复；重启不丢消息；安全审计可追溯；全系统无 Redis/Kafka 等外部依赖；fork 仓库可构建、可测试、可运行。

---

## 2. 范围边界

### 2.1 范围内

| 模块 | 内容 |
|---|---|
| 消息模型 | 消息信封、kind 枚举、thread/correlation、幂等 ID、schema 版本、错误码 |
| 接入通道 | REST、WebSocket、SSE、文件收件箱、CLI/TUI、轻量 Web 控制台 |
| 存储 | SQLite WAL 单文件消息库、迁移、游标、死信、审批、事件、审计 |
| 会话路由 | conversation/thread 订阅、ID-only wake、游标补齐、重放幂等 |
| 审批 | `approval_request` / `approval_response` 持久化队列、超时重通知、取消与恢复 |
| 流式反馈 | Worker `thinking/tool_call/tool_result/status/done/error` 事件映射 |
| 安全 | 令牌认证、Origin 校验、DNS rebinding 防护、凭证预写入拒绝、body-free 审计 |
| fork 整合 | 新增 `src/sources/localsession.ts`、注册插件、构建入口、Source/Sink 适配 |
| 运维 | 健康检查、指标、日志轮转、备份恢复、配置管理 |
| 客户端 | CLI/TUI 必需；轻量 Web 控制台覆盖会话查询、审批、状态查看，不做 IM |

### 2.2 非目标

- 不做完整 IM：不实现富文本、音视频、通讯录、多租户 SaaS。
- 不做代码托管：不替代 GitHub 的 PR/Issue/CI 全功能，只承接事件输入与状态反馈。
- 不引入 Redis/Kafka/PostgreSQL 等外部依赖作为最终运行前提。
- 不做跨机集群、多团队 RBAC、公网暴露。
- 不重写 fork 仓库 Router/Worker 核心；优先通过 Source 插件扩展。
- 轻量 Web 控制台不承担聊天软件职责，只做查询、审批和状态展示。

---

## 3. 最终架构

```text
人类 / 脚本 / CI / CLI / Web控制台
        │ 文件 / REST / WebSocket / SSE
        ▼
┌──────────────────────────────────────────────┐
│              Local Session Bus               │
│                                              │
│  Gateway ──► Message Store (SQLite WAL)      │
│     │              │                         │
│     ▼              ▼                         │
│  Policy/Audit   Thread Router                │
│     │              │                         │
│     ▼              ▼                         │
│  Approval Queue  Notification Hub            │
│                  ├─ WebSocket ID-only wake   │
│                  └─ SSE 流式事件             │
│                                              │
│  Dead Letter ── Metrics/Health/Logs          │
└──────────────────────────────────────────────┘
        │ Source/Sink Adapter
        ▼
Super-Agent Router（常驻）
        │ 分派任务
        ▼
Worker（隔离执行，不直接面向人类）
```

**组件职责**

| 组件 | 职责 |
|---|---|
| Gateway | 接收文件/REST/WS 输入，校验信封、认证、凭证拒绝，写入存储 |
| Message Store | SQLite WAL；消息、会话、线程、订阅、游标、审批、事件、审计、死信 |
| Thread Router | 按 conversation/thread 计算订阅者、投递与游标推进 |
| Notification Hub | WebSocket 推 ID-only wake；SSE 推流式事件 |
| Approval Queue | 持久化审批请求，超时重通知，应答关联，取消恢复 |
| Policy/Audit | 主体授权判断、body-free 审计、异常拒绝 |
| Adapter | 文件收件箱、Super-Agent Source/Sink、CLI/Web 客户端适配 |
| Ops | 健康检查、指标、日志、备份恢复、迁移 |

---

## 4. 数据模型

**核心表**

| 表 | 关键字段 |
|---|---|
| `messages` | `id`, `conversation_id`, `thread_id`, `from_type`, `from_id`, `to_type`, `to_id`, `kind`, `payload_json`, `correlation_id`, `seq`, `created_at`, `schema_version` |
| `conversations` | `id`, `name`, `created_at`, `retention_policy` |
| `threads` | `id`, `conversation_id`, `root_message_id`, `created_at` |
| `subscriptions` | `subscriber_id`, `subscriber_type`, `conversation_id`, `thread_id`, `cursor_seq` |
| `approvals` | `id`, `message_id`, `status`, `requester`, `approver`, `deadline`, `decided_at`, `decision` |
| `worker_events` | `event_id`, `worker_id`, `thread_id`, `type`, `payload_json`, `ttl`, `created_at` |
| `audit_log` | `actor_type`, `actor_id`, `action`, `conversation_id`, `message_id`, `kind`, `payload_hash`, `timestamp` |
| `dead_letters` | `message_id`, `reason`, `received_at` |
| `schema_migrations` | `version`, `applied_at` |

**约束**

- `messages.id` 在 conversation 内唯一；重复写入返回已有消息，不重复触发。
- `seq` 在 conversation 内单调递增，作为游标与 SSE `Last-Event-ID` 基础。
- `thread_id` 必填；新线程可使用根消息 ID。
- 未知 `kind` 进入死信队列，不静默丢弃。
- 审计日志不存正文，只存元数据与 `payload_hash`。

---

## 5. 协议契约

### 5.1 消息信封

```json
{
  "id": "msg_...",
  "conversation": "ops",
  "thread": "msg_root",
  "from": {"type": "human|agent|system", "id": "alice"},
  "to": {"type": "router|worker|human", "id": "router-main"},
  "kind": "command|status|result|approval_request|approval_response|control|error",
  "correlation_id": "task_...",
  "payload": {},
  "created_at": "ISO-8601",
  "schema_version": "1"
}
```

**语义约束**

- `from.type=agent/system` 不得触发需要人类显式授权的操作。
- `approval_response` 只能由 `human` 主体提交；Agent 不得自批。
- `control` 用于取消、暂停、恢复等控制语义。
- Trigger ID 由 `conversation + id` 派生，保证重放安全。
- 推送通道只传消息 ID 与元数据，不传不可信正文。

### 5.2 通道契约

| 通道 | 方向 | 用途 |
|---|---|---|
| REST | 双向 | 消息发送、历史查询、审批查询/决策、健康检查、指标 |
| WebSocket | 双向 | 发送消息、取消任务、审批应答；服务端推 ID-only wake |
| SSE | 服务端→客户端 | `thinking/tool_call/tool_result/status/done/error` 流式事件 |
| 文件收件箱 | 人类/脚本→服务 | `in/` 投放、`done/` 游标、`out/` 回复；最终写入 SQLite |
| CLI/TUI | 双向 | `bus send/tail/approve/status` |
| Web 控制台 | 双向 | 会话查询、审批、状态查看；不做 IM |

### 5.3 审批状态机

`pending → approved | rejected | expired | cancelled`

- 审批请求持久化；服务重启后仍可查询与决策。
- 超时进入 `expired` 并可重通知；Worker 收到超时/取消后按策略降级或终止。
- 审批决策必须关联 `message_id` 与 `correlation_id`。

---

## 6. 接口清单

**REST**

- `POST /v1/messages`：写入消息。
- `GET /v1/conversations/{id}/messages?after_seq=`：按游标拉取。
- `GET /v1/threads/{id}`：线程聚合视图。
- `GET /v1/approvals?status=pending`：审批队列。
- `POST /v1/approvals/{id}/decide`：人类审批决策。
- `GET /healthz`、`GET /metrics`。

**WebSocket**

- 客户端→服务端：`send_message`、`cancel_task`、`approval_response`。
- 服务端→客户端：`wake{conversation_id, seq, message_id}`、`ping`。

**SSE**

- `GET /v1/events?conversation_id=&thread_id=`：流式事件；支持 `Last-Event-ID` 续传。

**文件收件箱**

```text
<root>/
  <conversation>/
    in/    ← 投放消息 JSON
    done/  ← 已接收游标
    out/   ← 回复 JSON
```

**CLI**

`bus send`、`bus tail`、`bus approve`、`bus status`、`bus replay`。

---

## 7. 安全与审计

- 默认仅监听 `127.0.0.1`；令牌文件权限 `0600`。
- WebSocket/SSE/REST 均需令牌认证；校验 `Origin`，防 DNS rebinding。
- 消息正文写入前执行凭证拒绝：API key、PAT、PEM 私钥等命中即拒绝。
- 审计日志只记录主体、动作、会话、消息 ID、kind、payload 哈希与时间，不记录正文。
- Agent/System 消息不得触发人类授权操作；审批仅人类可决策。
- Worker 不直接面向人类会话；状态经受控事件通道上报。
- 通知通道 ID-only，降低 prompt injection 经推送通道传播的风险。
- 支持消息保留策略与归档导出；死信队列可查询、可重放。

---

## 8. 可靠性与性能目标

- localhost 消息写入到 WebSocket 通知 P95 ≤ 200ms。
- 支持多 Router/Worker 进程 + CLI 并发读写同一 SQLite WAL，无锁错误。
- 服务重启后未读消息、订阅游标、未决审批、死信不丢。
- WebSocket 断线重连后可按游标补齐通知；SSE 支持续传。
- 备份采用 SQLite 在线备份 API；恢复后消息、审批、游标一致。
- 提供健康检查、指标、日志轮转与故障排查手册。

---

## 9. Fork 仓库整合方案

### 9.1 整合原则

- 优先新增 Source 插件，不修改 Router/Worker 核心。
- 若必须修改核心，必须记录 ADR，并保持改动最小、可回退。
- Local Session Bus 可作为独立进程运行；fork 内插件只做适配层。
- 插件与 Bus 之间只交换消息信封 JSON，契约清晰。
- 保留 GitHub/飞书 Source 作为参照或并存，不删除现有扩展点。

### 9.2 需要新增/修改的文件

| 路径 | 动作 | 说明 |
|---|---|---|
| `src/sources/localsession.ts` | 新增 | 实现 `SourceKind`：配置 schema、领域映射、授权规则、`channel`、`threadContext`、`watch()` |
| `cordis.patch.yml` | 修改 | 注册本地会话 Source 插件 |
| `tsdown.config.ts` | 修改 | 如需要，增加构建 entry |
| `src/sources/kind.ts` | 只读参考 | 确认 `SourceKind` 精确类型定义 |
| `src/sources/webhook.ts` | 只读参考 | 最小可运行 Source 模板 |
| `src/sources/github.ts` | 只读参考 | 复杂 Source 的映射与健康检查参考 |
| `README` 或 `docs/` | 新增 | 本地会话 Source 配置、启动、排障说明 |
| 测试目录 | 新增 | 适配器单元测试与端到端测试 |

### 9.3 Source 插件四项职责映射

1. **转换事件**：SQLite `messages` 记录 → Trigger；`thread_id` → Thread；`from` → Actor；`conversation` → Channel。
2. **定义接收与授权规则**：配置 schema、fields、facts、health；`from.type=human` 且命中白名单才可触发授权操作；`agent/system` 只进入候选。
3. **提供回复和上下文**：`channel.allowed/send/link` 指向 Bus 的 `POST /v1/messages` 或文件 `out/`；`threadContext` 从 Bus 拉取线程聚合。
4. **维护轮询循环**：`watch()` 通过 REST `after_seq` 轮询或 WebSocket wake 触发拉取；每条消息 `take` 进 Engine；推进游标；上报健康状态。

### 9.4 进程边界

推荐两种方式，优先方式 A：

- **方式 A（推荐）**：Local Session Bus 独立进程；fork 内 `localsession.ts` 通过 localhost REST/WS 访问 Bus。
- **方式 B**：`watch()` 循环嵌入 dsh 进程，直接使用 `fetch`/`ws` 客户端访问 Bus；仍保持消息信封契约。

### 9.5 流式事件与 Outbox 缺口

- 原型 Outbox 主要承载最终回复；`channel.send` 负责把结果写回 Bus。
- Worker 流式 `thinking/tool_call/tool_result/status/done/error` 事件走 Bus 的 SSE 通道。
- 可由 Source 插件转发，或增加独立轻量适配器；不要强行塞进 Trigger 模型。
- 最终回复与流式事件必须共享 `correlation_id` 与 `thread_id`，便于聚合。

### 9.6 构建与测试

- 确认 Node.js 版本满足 fork 仓库要求，使用仓库指定包管理器安装依赖。
- 新增插件后执行仓库既有构建与测试命令。
- 增加适配器测试：消息转 Trigger、授权规则、回复写回、游标推进、重连补齐。
- 增加端到端测试：REST/文件投放 → Source → Router → Worker → 结果/审批 → Bus。
- 不破坏现有 GitHub/飞书 Source 的构建与测试。

---

## 10. 工作包与交付物

> 不设阶段；工作包按依赖并行推进。每个工作包以完成定义 DoD 验收。

| 工作包 | 交付物 | DoD |
|---|---|---|
| WP1 协议与数据模型 | 消息信封、kind、错误码、表结构、迁移方案 | Schema v1 冻结；评审通过；无阻塞歧义 |
| WP2 存储层 | SQLite WAL 访问层、迁移、游标、死信、备份 | 并发读写无锁错误；重启不丢；备份可恢复 |
| WP3 网关与通道 | REST/WS/SSE/文件/CLI 实现 | 各通道通过契约测试；认证与错误码一致 |
| WP4 Thread 路由与通知 | 订阅、ID-only wake、游标补齐、重放 | 断线重连可补齐；重复消息不重复触发 |
| WP5 审批与流式 | 审批队列、超时、SSE 事件映射 | 重启后审批可恢复；SSE 可续传 |
| WP6 安全与审计 | 令牌、Origin、凭证拒绝、body-free 审计 | 安全测试通过；审计无正文 |
| WP7 Fork 整合 | `src/sources/localsession.ts`、插件注册、构建入口、Source/Sink 适配 | fork 可构建；本地 Source 可注册；端到端闭环通过 |
| WP8 运维与可观测 | 健康检查、指标、日志轮转、部署手册 | 可部署、可监控、可排障 |
| WP9 客户端与 Web 控制台 | CLI/TUI、轻量 Web 查询/审批界面 | 人类可完成发送、查看、审批；不做 IM |
| WP10 测试与验收 | 端到端、并发、重启、安全、压测报告 | 验收清单全部通过 |

**依赖关系**：WP1 为基线；WP2/WP3/WP4/WP5 依赖 WP1；WP7 依赖 WP3/WP4/WP5；WP6 贯穿；WP10 最终验收。

---

## 11. 验收清单

**功能**

- 人类/脚本/CI 可通过 REST/WS/文件/CLI 发送消息。
- Router 可消费 `command`；Worker 结果可写回；thread 可聚合多 Worker 消息。
- WebSocket 只推 ID-only wake；客户端可按游标拉取正文。
- SSE 支持 `Last-Event-ID` 续传。
- 审批请求持久化，重启可恢复，超时可重通知。
- 未知 kind 进入死信；重复消息幂等。
- fork 仓库中本地会话 Source 可注册、可构建、可运行。
- GitHub/飞书 Source 构建与测试不被破坏。

**安全**

- 未授权连接被拒绝；恶意 Origin 被拒绝。
- 正文中凭证写入前被拒绝。
- 审计日志不含正文；Agent 不能自批。
- 默认仅监听 `127.0.0.1`。

**可靠与性能**

- 多进程并发读写 SQLite WAL 无锁错误。
- 重启后消息、游标、审批、死信不丢。
- localhost 唤醒 P95 ≤ 200ms；压测报告达标。
- 备份恢复演练通过。

**集成与文档**

- Super-Agent Source/Sink 端到端闭环通过。
- 部署、运维、协议、故障排查文档齐全。
- CLI/TUI 与轻量 Web 控制台可用。
- fork 整合 ADR 与配置说明齐全。

---

## 12. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 范围膨胀为“迷你飞书” | 以非目标清单为准；Web 控制台只做查询/审批/状态 |
| 文件并发写入冲突 | 文件入口只做适配，最终写入 SQLite；原子写 + 锁 |
| WebSocket 重连丢通知 | ID-only wake + 游标补齐 + 可重放 |
| 消息乱序/重复 | 幂等 ID + conversation 内单调 seq |
| Prompt injection 经消息传播 | 推送不携带正文；Agent 不触发人类授权操作 |
| 审批阻塞 Worker | 持久化队列 + 超时重通知 + 取消/降级 |
| SQLite 写争用 | WAL + 短事务 + 写队列 + busy_timeout |
| 本地服务被恶意网页访问 | 127.0.0.1 + 令牌 + Origin 校验 + DNS rebinding 防护 |
| 审计日志二次泄漏 | body-free 审计，仅存元数据与哈希 |
| fork 原型破坏性变更 | Source 插件隔离；只依赖窄接口；锁定兼容版本；记录 ADR |
| Outbox 不承载流式事件 | 流式事件走 SSE；最终回复走 `channel.send`；共享 correlation_id |
| 修改核心导致回退困难 | 优先插件扩展；必须修改时最小化并保留回退路径 |

---

## 13. 待决策项

1. 令牌管理方式：本地令牌文件、环境变量还是系统 keychain。
2. 轻量 Web 控制台是否必须内置，还是以独立静态前端交付。
3. Worker 事件持久化级别：全量、短 TTL 还是仅流式不落库。
4. 消息保留与归档策略：永久、按 conversation 截断、定期导出。
5. 多 conversation 路由策略：静态配置还是动态订阅。
6. SSE 与 WebSocket 流式事件的分工边界是否固定为“WS 控制、SSE 展示”。
7. Local Session Bus 独立进程还是嵌入 dsh 进程；默认推荐独立进程。
8. fork 仓库中本地 Source 的命名与配置 schema 字段。

---

## 14. 最终交付物

- 架构决策记录与消息 Schema v1。
- SQLite WAL 存储层、迁移与备份恢复脚本。
- REST/WebSocket/SSE/文件收件箱/CLI 实现与协议文档。
- fork 仓库内 `src/sources/localsession.ts` 与插件注册。
- Super-Agent Source/Sink 集成插件与端到端测试。
- 审批队列、流式事件与恢复测试报告。
- 安全测试报告、压测报告、运维手册、故障排查指南。
- CLI/TUI 与轻量 Web 控制台。
- 验收清单执行记录。
- fork 整合 ADR 与配置说明。

**最终目标达成条件**：以上工作包全部完成，验收清单全部通过，fork 仓库可构建并运行本地会话 Source，系统可在单机 local-first 环境下稳定运行，替代飞书/GitHub 作为 Super-Agent 的会话沟通与状态反馈底座。