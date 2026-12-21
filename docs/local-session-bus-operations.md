# Local Session Bus 运维手册（S5 运维）

适用版本：`local-session-bus` **v0.5.0**，schema **v3**（`PRAGMA user_version = 3`），单进程、仅 loopback。
本文覆盖安装与启动、POSIX/Windows 启停、port-file/pid 发现、锁与单写者、日志与轮转、schema 升级、备份/校验/恢复演练、`/metrics` 指标与告警、故障排查、安全与已知限制；§14 说明可选的文件收件箱/发件箱适配器 `bin/bus-inbox.mjs`（运行、示例、故障、轮询间隔与限制）。

> 协议与 API 细节见 [`local-session-bus/README.md`](../local-session-bus/README.md)；本手册只讲运维。`bin/busctl.mjs` 是可选 CLI 客户端，`bin/bus-inbox.mjs` 是可选的文件收件箱适配器（§14），`/console` 是仅本机可用的浏览器控制台（见 README）。

---

## 0. 文件与命令速查

仓库根目录执行（以下 `<repo>` 指仓库根）：

| 目的 | 命令 |
| --- | --- |
| 安装依赖（仅 `ws`） | `pnpm --dir local-session-bus install` |
| 构建/语法检查 | `pnpm --dir local-session-bus build` |
| 全部测试 | `pnpm --dir local-session-bus check` |
| 启动 Bus | `node local-session-bus/bin/bus.mjs --db <db> --principals <file> [--port 0] [--port-file <file>]` |
| 在线备份 | `node local-session-bus/bin/bus-backup.mjs backup --db <db> --out <backup> [--force]` |
| 校验备份 | `node local-session-bus/bin/bus-backup.mjs verify --file <backup>` |
| 恢复（先停 Bus） | `node local-session-bus/bin/bus-backup.mjs restore --backup <backup> --db <db> [--force]` |
| 抓取指标 | `GET /metrics`，`Authorization: Bearer <token>` |
| 文件收件箱（跑一轮） | `node local-session-bus/bin/bus-inbox.mjs --root <root> --url <url> --token-file <file> --once` |
| 文件收件箱（常驻轮询） | `node local-session-bus/bin/bus-inbox.mjs --root <root> --url <url> --token-file <file> --interval 1000` |
| 查看帮助 | `node local-session-bus/bin/bus.mjs --help`、`node local-session-bus/bin/bus-backup.mjs --help`、`node local-session-bus/bin/bus-inbox.mjs --help` |

Bus 自身文件：`<db>`（SQLite）、`<db>-wal` / `<db>-shm`（运行时 WAL 副作用文件）、`<db>.lock`（单写者锁数据库，退出后保留）。**不要手工编辑、删除或只复制其中一部分文件**（见 §5、§8）。
文件收件箱的 spool 目录（`--root`，见 §14）是适配器自己的本地目录，**不包含在 Bus DB/备份里**；其中的 `in/done/failed/out` 与 `state.json` 同样按敏感数据保护。

---

## 1. 前置条件与安装

- **Node.js**：`^22.19.0 || >=24.0.0`（使用内置 `node:sqlite`；验证环境 Node v26.12.1 / pnpm 11.7.0 / Windows）。
- **依赖**：仅 `ws@8.18.3`，已固定在 `local-session-bus/pnpm-lock.yaml`；无外部 broker、无运行期网络访问。
- **操作系统**：SQLite 文件锁依赖本地文件系统，DB、lock、临时文件必须放在本地磁盘，不要放网络共享/同步盘。
- 安装与自检：

```sh
pnpm --dir local-session-bus install
pnpm --dir local-session-bus build
pnpm --dir local-session-bus check      # 真实子进程 + 真实 HTTP/WS/SSE 测试
```

- 目录建议（示例）：状态目录 `/var/lib/local-session-bus`（Windows `D:\local-session-bus\state`）、运行目录 `/run/local-session-bus`、日志 `/var/log/local-session-bus`、备份 `/var/backups/local-session-bus`。Bus 会创建 `--db` 的父目录，但不会替你管理备份/日志目录权限。
- 权限：状态目录与 `principals.json` 仅服务账号可读写；备份目录同样视为敏感（备份是明文 SQLite，含全部消息/审批正文）。

---

## 2. 配置、启动与停止

### 2.1 最小启动

```sh
node local-session-bus/bin/bus.mjs \
  --host 127.0.0.1 \
  --port 0 \
  --db /var/lib/local-session-bus/bus.sqlite \
  --principals /etc/local-session-bus/principals.json \
  --port-file /run/local-session-bus/bus.port.json
```

Windows PowerShell 示例（后台启动，stdout/stderr 分开重定向）：

```powershell
$dir = 'D:\local-session-bus'
$stamp = 'D:\local-session-bus\run\bus.port.json'
Start-Process -FilePath node -WindowStyle Hidden -PassThru `
  -ArgumentList @('D:\local-session-bus\bin\bus.mjs', '--host', '127.0.0.1', '--port', '0',
    '--db', "$dir\state\bus.sqlite", '--principals', "$dir\etc\principals.json",
    '--port-file', $stamp,
    '--approval-default-ttl-ms', '86400000', '--approval-max-ttl-ms', '604800000',
    '--approval-sweep-ms', '1000') `
  -RedirectStandardOutput "$dir\logs\bus.out.log" -RedirectStandardError "$dir\logs\bus.err.log"
```

> 后台/服务方式下没有控制台时，优雅停机信号可能送不到 Bus（见 §3）；硬终止后 SQLite WAL 通常可自动恢复，但请以 §8 的 `verify` 与备份流程为准。

### 2.2 常用参数（完整列表见 README 或 `--help`）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--host` | `127.0.0.1` | **只接受 `127.0.0.1`**；其它值退出码 2。无 TLS、无 `0.0.0.0`。 |
| `--port` | `0` | `0` 为临时端口（推荐测试/E2E）；固定端口需自行保证不冲突。 |
| `--db` | 必填 | SQLite 路径；自动创建父目录；WAL、`synchronous=FULL`。 |
| `--principals` | 必填 | principal 文件；见 §2.3。 |
| `--port-file` | 无 | 监听后原子写入 `{host,port,url,pid}`；优雅退出时删除。 |
| `--ws-ping-interval-ms` | `15000` | WS 心跳（10..3600000）。 |
| `--worker-event-ttl-ms` | `3600000` | worker event 保留 TTL（1..2592000000）。 |
| `--sse-heartbeat-ms` | `15000` | SSE 注释心跳（10..3600000）。 |
| `--sse-max-connections` | `64` | 并发 SSE 上限（1..10000）；超出返回 `503 too_many_sse_connections`。 |
| `--approval-default-ttl-ms` | `86400000` | 未给 `ttl_seconds` 时的审批 TTL，整数 ≥100，且不得大于 max。 |
| `--approval-max-ttl-ms` | `604800000` | 请求 `ttl_seconds` 允许的最大值（ms），整数 ≥100 且 ≥ default。 |
| `--approval-sweep-ms` | `1000` | 后台到期清扫间隔（0..86400000）；**0 表示关闭后台清扫**（API 调用时的 lazy expire 仍然生效）。 |
| `--help`, `-h` | — | stdout 打印用法，退出 0。 |

`--flag value` 与 `--flag=value` 都支持。未知/重复/畸形参数退出码 **2**，stdout 保持为空。

### 2.3 principals 文件

```json
[
  { "id": "alice", "kind": "human", "token": "REPLACE-WITH-A-LONG-RANDOM-TOKEN" },
  { "id": "orchestrator", "kind": "agent", "token": "REPLACE-WITH-ANOTHER-LONG-RANDOM-TOKEN" }
]
```

- 每个条目恰好 `id`/`kind`/`token`；`kind` 为 `human` 或 `agent`；`id` 全局唯一（`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$`）；`token` 唯一、1–512 个可打印 ASCII、无空白；未知字段/类型错误/重复会被拒绝，错误不回显 token。
- 启动时 token 只以 SHA-256 形式保留在内存；不回显、不写日志、不写 DB。
- 生成高熵 token 示例：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

- 不要把 token 写进 shell 历史/命令行参数（会出现在进程列表）；用环境变量或从受保护文件读入。
- 修改 principals 后必须重启 Bus；v0.5.0 无在线轮换/吊销 API。
- 无只读角色：`human` 可发 command、读、决定/取消审批；`agent` 可发 status/result、worker events、请求审批、取消自己的审批。给监控用的专用 token 仍是一个完整 principal（建议单独建 `agent` 类型、仅用于 `/metrics`、不要用于业务，并限制文件权限）。
- **principals 文件不包含在数据库备份里**。请单独安全备份/保管（或恢复时重建），不要把 token 与备份放同一位置。

### 2.4 启动输出与退出码

- stdout 永远只有一行（成功监听后）：

```text
LOCAL_SESSION_BUS_LISTENING {"host":"127.0.0.1","port":51234,"url":"http://127.0.0.1:51234","pid":12345}
```

- 所有日志/错误都写 **stderr**（JSON Lines，见 §6）。
- 退出码：`0` = `--help` 或收到 `SIGINT`/`SIGTERM` 后优雅退出；`1` = 启动失败（如 `bus_already_running`、`unsupported_schema_version`、`principals_*`、`EADDRINUSE`）或运行期致命错误；`2` = CLI 用法错误（此时不会创建 DB/port-file）。
- 启动失败时 stderr 有 `{"ts":"...","event":"startup_error","code":"..."}`；依据 `code` 排查（§10）。

### 2.5 收到信号时的行为

- 优雅停机（`SIGINT` 前台 Ctrl+C、POSIX `kill -TERM <pid>` 等）：停止接收新请求、结束 SSE/WS、清除定时器、关闭 HTTP server、关闭 SQLite（WAL checkpoint/清理）、释放 `.lock`、删除 port-file；stderr 记 `shutdown`（带 `reason`）与 `stopped`；退出码 0。
- 硬终止/断电（`SIGKILL`、Windows `Stop-Process`、断电）：port-file 与 `.lock` 文件可能残留；内核释放 SQLite 锁，下次启动 WAL 恢复。**先确认旧进程已不在**再启动；残留 port-file 可能指向旧 pid/旧端口（§4）。
- 无论何种停止，`--approval-sweep-ms` 定时器只存在于进程内；停机期间审批不会自动过期，下一次启动后的 lazy expire/后台 sweep 会按绝对 `expires_at` 补记 expired（审计仍只一次）。

---

## 3. POSIX 与 Windows 启停

### 3.1 POSIX

前台：直接运行 `node .../bin/bus.mjs ...`，`Ctrl+C` 优雅停止。

后台（简单）：

```sh
nohup node /opt/local-session-bus/bin/bus.mjs \
  --db /var/lib/local-session-bus/bus.sqlite \
  --principals /etc/local-session-bus/principals.json \
  --port 0 --port-file /run/local-session-bus/bus.port.json \
  >>/var/log/local-session-bus/bus.err.log 2>&1 &
# 注意：stdout 的 listening 行也会进入该日志；若需要单独捕获 stdout，请分别重定向。
```

推荐用服务管理器（systemd 示例，路径/用户请替换并按发行版校验）：

```ini
[Unit]
Description=Local Session Bus
After=network.target

[Service]
Type=simple
User=bus
Group=bus
WorkingDirectory=/opt/local-session-bus
ExecStart=/usr/bin/node /opt/local-session-bus/bin/bus.mjs --host 127.0.0.1 --port 0 --db /var/lib/local-session-bus/bus.sqlite --principals /etc/local-session-bus/principals.json --port-file /run/local-session-bus/bus.port.json
Restart=on-failure
RestartSec=2
RuntimeDirectory=local-session-bus
RuntimeDirectoryMode=0750
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/local-session-bus /run/local-session-bus

[Install]
WantedBy=multi-user.target
```

- 停止：`systemctl stop local-session-bus`（向主进程发 SIGTERM）；或 `kill -TERM "$(pid from port-file)"`，等待进程退出并确认 port-file 删除。
- 不要用 `kill -9` 作为常规手段；仅当进程无响应时使用，之后按 §10 检查锁/port-file 与窗口。
- 端口固定时检查占用：`ss -ltnp | grep ':51234'` 或 `lsof -iTCP:51234 -sTCP:LISTEN`。

### 3.2 Windows

- 前台调试：PowerShell 直接运行 `node ...\bin\bus.mjs ...`，`Ctrl+C` 发送中断，Bus 走优雅关闭（stderr 出现 `shutdown`/`stopped`，port-file 被删除）。
- 后台：用 `Start-Process`（见 §2.1 示例）或 Windows 服务包装器/NSSM/WinSW/Task Scheduler 等托管。服务包装器需能把停止信号正确传递给子进程；若只能硬终止，请按“可能硬停”处理（残留 port-file/.lock 文件、WAL 恢复）。
- **`Stop-Process -Id <pid>` 是强制终止**（不是优雅停机）：可能残留 port-file、`.lock`、`-wal/-shm`。SQLite 通常能在下次打开时恢复；重启前确认旧 pid 已消失，重启后 `GET /healthz` + `bus-backup verify --file <db>` 验证；不要手工删除 `-wal/-shm`。
- 查看进程：`Get-Process -Id (Get-Content ...\bus.port.json | ConvertFrom-Json).pid`；确认命令行：`Get-CimInstance Win32_Process -Filter "ProcessId=<pid>" | Select-Object CommandLine`。
- 停止服务后等待 exit；确认 port-file 已消失（若为硬停则手工核对 pid 不存在后再清理残留 port-file）。
- 端口占用：`Get-NetTCPConnection -LocalPort 51234 -State Listen` 或 `netstat -ano | findstr :51234`。
- Windows ACL（**chmod 风格权限位在 Windows 不是安全边界**）：

```powershell
icacls "$dir\etc\principals.json" /inheritance:r /grant:r "$env:USERNAME:(R)"
icacls "$dir\state" /inheritance:r /grant:r "$env:USERNAME:(OI)(CI)(F)" "SYSTEM:(OI)(CI)(F)" "Administrators:(OI)(CI)(F)"
icacls "$dir\backup" /inheritance:r /grant:r "$env:USERNAME:(OI)(CI)(F)" "SYSTEM:(OI)(CI)(F)"
```

按实际服务账号调整（例如 `NT AUTHORITY\NETWORK SERVICE`）；不要给 `Users`/`Everyone` 读权限。Bus 不会自动修改 ACL。

---

## 4. port-file 与 pid 发现

成功监听后（且仅此时）写出 `--port-file`，原子写入（临时文件 + rename）：

```json
{"host":"127.0.0.1","port":51234,"url":"http://127.0.0.1:51234","pid":12345}
```

- 读取示例 PowerShell：`$p = Get-Content $portFile -Raw | ConvertFrom-Json; $p.url; $p.pid`。
- POSIX：`python3 -c 'import json;print(json.load(open("/run/.../bus.port.json"))["url"])'` 或 `jq -r .url < bus.port.json`。
- **必须核对 `pid`** 是你刚启动/确认存活的 Bus 进程。硬终止后 port-file 可能残留，里面的端口/pid 可能过期；不要仅凭文件存在判断服务健康，先 `GET /healthz`（无鉴权）并核对 pid。
- `--port 0` 时端口每次启动都可能变化：所有客户端/监控/prometheus 抓取目标都必须重新读取 port-file（或改用固定端口）。
- 成功启动后 stdout 也有一行 `LOCAL_SESSION_BUS_LISTENING {json}`；服务重定向时可从 stdout 文件解析（注意与日志分离）。port-file 是推荐发现方式。
- 启动失败不会留下有效 port-file；优雅退出会删除它。硬停残留文件：确认 pid 不存在后可删除，再启动。

---

## 5. 锁与单写者

- 每个 DB 只允许一个 Bus 进程写。实现：进程生命周期内独占 `<db>.lock` 上的 SQLite 写锁（`BEGIN IMMEDIATE`，专用连接、`busy_timeout=0`）。SQLite/OS 原子获得锁，没有“半写 JSON”竞态。
- 第二个 Bus 在同一 DB 上启动 → 退出码 1，stderr `startup_error` + `code: "bus_already_running"`，不会监听/写 port-file。并发冷启动只有一个胜者。
- 崩溃/硬杀会自动释放 OS 锁；`.lock` 文件本身在退出后**故意保留**（它是 SQLite 文件，不是 pid 文件）。**不要删除、编辑或替换 `<db>.lock`**，也不要手工删除 `<db>-wal/-shm` 来“修复”——可能破坏正在运行/待恢复的数据。始终通过停进程/重启解决。
- 旧版 JSON `{pid,started_at}` 锁文件仍被兼容读取（pid 活着 → `bus_already_running`；确认已死/过期 → 自动迁移为 SQLite 锁）；v0.5.0 不会创建旧式锁。
- 锁只保护**写入者**。在线备份 `bus-backup backup` **不需要**也**不会**获取/破坏 `.lock`；它只读源库（见 §8）。`verify` 也只读。`restore` 会探测 `.lock`：若 Bus 仍持有 → 拒绝 `bus_running`（必须先停 Bus）。
- DB/lock/temp 必须本地磁盘；NFS/SMB 上的 SQLite 锁不可靠，不支持。
- 其它约束：单 Node 进程同步写；不要用外部工具对运行中的 DB 执行 `VACUUM`/写 SQL/直接复制 `bus.sqlite`（WAL 内容不在主文件里）。外部只读查询也请使用 `bus-backup verify`/只读连接并接受短读锁。

---

## 6. 日志与轮转

- **stderr**：每行一个 JSON 对象（JSON Lines）。**stdout**：仅启动时一行 `LOCAL_SESSION_BUS_LISTENING {...}`。
- 事件类型（`event` 字段）：
  - `started` — `{host, port, url, principals}`（`principals` 为加载的 principal 数量）。
  - `request` — 每个 HTTP 请求一行：`{method, route, status, code, duration_ms, ...}`；`route` 是有限模板（如 `/v1/messages`、`/v1/approvals/:id/decide`、`/metrics`、`/console`、`other`），不是原始路径/查询串。按路由附加安全的元数据（message_id/event_id/approval_id/seq/approval_no/approval_status/version 等，不包含正文、token、correlation id）。
  - `ws_upgrade`、`warning`（如 `principals_file_permissions_loose`）、`approval_sweep_error`。
  - `startup_error` / `internal_error` / `server_error` — 静态 `code`/`error_code`，不含原始异常消息/请求体。
  - `shutdown`（`reason`）、`stopped`。
- 日志**从不**包含：消息正文、worker event/dead-letter payload、审批 summary/action/decision_note/cancel_reason、`payload.text`、`correlation_id`、tokens、Authorization、查询串、原始路径、SSE 数据帧、原始错误消息。但会含 `actor`（`kind:id`）、message/approval/event 标识等元数据——日志本身仍按内部运维数据保护。
- 重定向建议：
  - POSIX：`... >>/var/log/local-session-bus/bus.err.log 2>>/var/log/local-session-bus/bus.err.log`（或服务管理器 journald）。用 `logrotate` 的 `copytruncate`（无需给 Bus 发 SIGHUP；它没有 reopen 日志的接口），或 `postrotate` 重启服务（最严谨，避免截断瞬间丢半行）。示例：

```text
/var/log/local-session-bus/bus.err.log {
  daily
  rotate 14
  compress
  delaycompress
  missingok
  notifempty
  copytruncate
  create 0600 bus bus
}
```

  - Windows：`Start-Process -RedirectStandardOutput ...\bus.out.log -RedirectStandardError ...\bus.err.log`。没有内置轮转；用任务计划在**停服务窗口**轮转（rename/archive 旧文件后重启），不要对正在被进程打开的重定向文件直接清空。若在 PowerShell 中用 `*>` 合并，会混入 listening 行——请分开重定向。
  - 日志采集器请按“每行一个 JSON”解析，容忍截断/轮转产生的半行；不要依赖行序跨文件。轮转后旧日志按敏感运维数据保护。
- 建议至少对 `startup_error`、`internal_error`、`server_error`、`approval_sweep_error` 告警（stderr 采集或 `/metrics` 5xx + 进程存活检测）。没有内置日志级别/JSON schema 版本字段。

---

## 7. Schema 升级与迁移

- 当前 schema 版本 **v3**（`PRAGMA user_version = 3`），迁移账本表 `schema_migrations` 应有版本 `1, 2, 3` 三行（含 `applied_at`、`description`）。S5 运维功能不改 schema，仍是 v3。
- 启动时自动迁移：fresh DB 从 `user_version=0` 依次应用 1→2→3；真实 v1 库先回填 v1 ledger 行（`(backfilled)`）再应用 2、3；真实 v2 库只应用 3（增加 `approvals` 表/索引）。每个 pending 迁移在独立 `BEGIN IMMEDIATE … COMMIT` 中与 ledger 行/`user_version` 一起提交。迁移是**增量**的，不删除/重写旧数据；v1 旧审计行 `payload_hash = NULL`，旧消息通过列默认值获得 `schema_version = 1`。
- **`user_version > 3` 的库会被拒绝启动**：`startup_error` + `code: "unsupported_schema_version"`，文件不被修改。**没有降级路径**；不要手工 `PRAGMA user_version = 3` 来强行给新库降级。
- 升级步骤（建议先备份）：
  1. 记录当前版本/二进制校验值，计划维护窗口；若需要完全静止快照，优雅停止旧 Bus（在线备份也可，但升级前停机可避免混用）。
  2. `node local-session-bus/bin/bus-backup.mjs backup --db <db> --out <pre-upgrade-backup.sqlite>` 并 `verify --file ...`；**把旧二进制也保留**（回滚时需要与旧 schema 匹配的二进制；恢复旧备份后不能保证新二进制以外的东西可降级）。
  3. 用新二进制在相同 `--db` 启动（自动迁移）。观察 stderr 无 `startup_error`，`GET /healthz` 返回 `{"ok":true}`，从 port-file 读取新端口/pid。
  4. 迁移后校验：`node local-session-bus/bin/bus-backup.mjs verify --file <db>`（要求 `user_version=3`，会检查 `integrity_check`、ledger 1/2/3、关键表与计数）。读 API 抽查消息/审批/事件；`GET /metrics` 看消息/审批/死信计数是否与预期一致。
  5. 让业务客户端重连，核对消息/审批动作正常。
- 回滚：停止新 Bus → `bus-backup verify --file pre-upgrade-backup.sqlite` → `bus-backup restore --backup pre-upgrade-backup.sqlite --db <db> --force`（先确认 Bus 已停、需要 `--force` 覆盖现有 DB）→ 用**旧版本二进制**启动。升级后新写入的数据不在旧备份中，回滚会丢失，属于运维取舍；没有在线降级。
- `verify` 只接受 v3 备份；对 v1/v2 数据库直接运行会报 `unsupported_schema_version`（这是预期，先让对应版本 Bus 升级完成）。
- 迁移失败会回滚当前 migration（事务），进程退出；依据 `startup_error` 排查并保留现场/备份，不要绕过 ledger 手工建表。

---

## 8. 备份、校验与恢复

工具：`node local-session-bus/bin/bus-backup.mjs`（`bin/bus-backup.mjs` 也可执行）。纯 Node ESM，无新依赖。**备份文件是明文 SQLite，包含全部消息/worker events/死信/审批（summary/action/note）/审计；不含 `principals.json`/token、日志、锁、服务配置。** 请按敏感数据保护备份并单独保管 principals。

所有成功命令在 stdout 打印**一行 JSON**；失败时 stdout 为空、stderr 打印一行 `{"ok":false,"error":{"code","message"}}`、退出码 **1**（用法错误也是 1；Bus 自身的 CLI 用法错误是 2，二者不同）。错误 message 为静态说明，不包含正文/token。

### 8.1 `backup`（运行中 Bus 可安全执行）

```sh
node local-session-bus/bin/bus-backup.mjs backup \
  --db /var/lib/local-session-bus/bus.sqlite \
  --out /var/backups/local-session-bus/bus-20261219T040000Z.sqlite
```

行为与保证：

- 以**只读**连接打开 `--db`（优先 `readOnly`；仅当崩溃后 WAL 恢复需要时才回退普通连接），在**输出目录**内创建私有临时文件并执行 SQLite `VACUUM INTO`。这是一个事务一致快照：包含备份时刻之前所有已提交数据，不含未提交事务；不会写入/checkpoint 源库，不会碰 `<db>.lock`，不删除锁。运行中的 Bus 继续接受读写；备份期间的新写入可能不在该快照中（备份后的写入一定不在）。
- 随后 fsync 临时文件、用只读连接校验该临时副本（integrity_check、user_version==3、schema_migrations 1/2/3、必需表、计数），再 `rename` 到 `--out`。`--out` 的父目录会自动创建。
- **不覆盖已有 `--out`，除非 `--force`**。已存在且无 `--force` → 退出 1，`error.code = "output_exists"`，旧文件不变。`--force` 仍先写临时文件再原子替换（Windows 上个别环境 rename 不能直接覆盖时回退为“旧文件挪开 → rename → 删除旧文件”，窗口很短，请避免对正在被其它进程打开的备份文件操作）。
- 输出路径若是源 DB、源库的 `-wal/-shm/-journal` 或 `.lock` → 拒绝 `invalid_output`（即使 `--force`），源库不受影响。源不存在 → `source_not_found`；源不是普通文件 → `source_not_file`。
- 临时文件/失败清理：失败不会留下半成品 `--out`；临时文件清理可能遗留 `.tmp-…` 极端情况下可按文件名识别（不应在成功路径出现）。不要手动把未校验的临时文件当备份。
- 成功摘要示例：

```json
{"ok":true,"command":"backup","out":"/var/backups/local-session-bus/bus-20261219T040000Z.sqlite","bytes":98304,"userVersion":3,"schemaVersions":[1,2,3],"counts":{"conversations":1,"messages":123,"audit_log":142,"worker_events":2,"dead_letters":1,"approvals":4}}
```

  `counts` 键：`conversations`、`messages`、`audit_log`、`worker_events`、`dead_letters`、`approvals`；`bytes` 为最终备份大小；`userVersion=3`、`schemaVersions=[1,2,3]`。摘要不含任何正文、token 或 id。
- 成本/注意：`VACUUM INTO` 需要读取全库并写入一份完整副本（磁盘峰值 ≈ DB 大小 + 临时副本），大库会耗时并占用 IO；WAL 模式下不阻塞 Bus 写入，但长备份期间 WAL 可能增长。请在低峰执行并监控磁盘余量。不要直接复制运行中的 `bus.sqlite`（缺 WAL 内容，可能不一致）；用本工具。
- 进程繁忙/锁等待超时（`busy_timeout=5000`）→ `database_busy`，稍后重试；备份期间不要运行外部 `VACUUM`/写 SQL。
- 备份后请立即 `verify`（或单独安排验证），并复制到独立介质/保留多代（工具本身不做轮转/异地/加密/压缩，见 §12）。

### 8.2 `verify`（只读校验）

```sh
node local-session-bus/bin/bus-backup.mjs verify --file /var/backups/local-session-bus/bus-20261219T040000Z.sqlite
```

成功摘要：

```json
{"ok":true,"command":"verify","file":"/abs/path/backup.sqlite","bytes":98304,"userVersion":3,"schemaVersions":[1,2,3],"counts":{"conversations":1,"messages":123,"audit_log":142,"worker_events":2,"dead_letters":1,"approvals":4}}
```

检查项（任一失败 → 退出 1 + stderr JSON，stdout 空）：

1. 文件存在且为普通文件（`file_not_found`）。
2. 以只读方式打开为 SQLite（不是 DB/无法读：`not_a_database`）。
3. `PRAGMA integrity_check` 恰好返回唯一一行 `ok`（否则 `integrity_check_failed`）。
4. `PRAGMA user_version == 3`（否则 `unsupported_schema_version`）。
5. 必需表存在：`schema_migrations`、`conversations`、`messages`、`audit_log`、`worker_events`、`dead_letters`、`approvals`（缺少 → `missing_table`）。
6. `schema_migrations` 行版本恰为 `1,2,3`，`applied_at` 可解析、`description` 非空（否则 `schema_ledger_invalid`）。
7. 对上述关键表执行 `COUNT(*)` 并在摘要中返回（`schema_invalid` 表示表结构异常）。
8. **绝不修改文件**（只读打开）。校验前后可对比文件哈希/大小；对损坏/垃圾/错误版本/缺表等失败文件也不会“修复”。

verify 失败排查：`not_a_database`/`integrity_check_failed` → 文件损坏或不是本工具产物，改用更早/另一份备份，不要尝试恢复它；`unsupported_schema_version` → 可能是旧 schema（<3）或来自更新版本的库；`schema_ledger_invalid`/`missing_table` → 非完整备份/被改动的 DB。`verify` 可用于运行中 Bus 的 `--db`（只读打开 WAL DB）做完整性检查，但**不能用它代替备份**。

### 8.3 `restore`（先停 Bus；原子替换）

```sh
# 1) 停止 Bus 并确认它已退出 / 锁已释放
# 2) 恢复（目标不存在时不需要 --force；覆盖已有 DB 必须 --force）
node local-session-bus/bin/bus-backup.mjs restore \
  --backup /var/backups/local-session-bus/bus-20261219T040000Z.sqlite \
  --db /var/lib/local-session-bus/bus.sqlite --force
# 3) 可选：校验恢复后的 DB，然后重新启动 Bus（同一 --db）
node local-session-bus/bin/bus-backup.mjs verify --file /var/lib/local-session-bus/bus.sqlite
```

- 先 `verify` 备份（内部会先做只读检查：缺失/损坏/错误 schema 直接拒绝，**不会创建或改动目标**）。
- **目标存在且没有 `--force` → 退出 1，`error.code="target_exists"`，目标文件及其 sidecar 原样不动**。恢复到**新路径**（演练/新建环境）不需要 `--force`；到已有 DB 才需要。`--force` 是破坏性替换。
- **必须先停 Bus**：`restore` 会探测 `<db>.lock`（临时 `BEGIN IMMEDIATE`，随后回滚/关闭，不删除锁文件）。若 Bus 仍持有写锁 → 退出 1，`error.code="bus_running"`，目标不被替换；**不要在 Bus 运行时用 `--force` 硬恢复**（即使某个平台能 rename 成功，也会造成旧进程继续写已替换的 inode/数据分支）。若锁文件不是可识别的 SQLite（例如旧版 JSON 锁/损坏）→ 退出 1 `target_in_use`，请先确认 Bus 已停并处理旧锁文件。注意：`target_exists`（无 --force）会在探测锁之前直接拒绝。
- 原子流程：验证备份 → 复制到**目标同目录**临时文件 `<db>.restore-…` → fsync → 再次只读校验临时副本（integrity/version/ledger/tables/counts）→ 删除旧目标的 SQLite sidecar（`-wal`、`-shm`、`-journal`）→ `rename` 原子替换（Windows 上若 rename 不能覆盖，会回退为旧文件挪到 `<db>.old-…` → rename → 删除旧文件；失败时尽力恢复旧文件）。删除旧 sidecar 只在临时副本已完整验证之后发生，避免旧 WAL 被重放到新 DB。目标/备份不能相同或互为 sidecar（`invalid_target`）。
- 成功摘要示例（带 warning 字段；**提示目标须停止 Bus** 也写在此）：

```json
{"ok":true,"command":"restore","backup":"/var/backups/.../bus-20261219T040000Z.sqlite","db":"/var/lib/local-session-bus/bus.sqlite","bytes":98304,"userVersion":3,"schemaVersions":[1,2,3],"counts":{"conversations":1,"messages":123,"audit_log":142,"worker_events":2,"dead_letters":1,"approvals":4},"replaced":true,"warning":"Stop the Bus before restoring: restore replaces the database file and removes stale SQLite sidecars of the old target. Never restore under a running writer."}
```

  `replaced` 表示目标原先是否存在并被替换。`restore` 只写目标，不修改 `--backup`（可用文件哈希验证）。临时文件在成功/失败后都会清理；成功后目标目录不应有 `.restore-`/`.tmp-`/`.old-` 残留。
- 恢复到新路径后，以该路径作为 `--db` 启动 Bus（可用不同的 `--port`/`--port-file` 做隔离验证）；确认 `/healthz`、消息、审批、worker events、dead letters、审计正常后再切换生产。
- 目标目录需要足够空间容纳完整副本（与备份同大小）；磁盘不足/权限问题会导致失败，旧目标在 rename 前保持不变（但极端的 fallback 失败场景请以备份为准重试）。
- 恢复后 **`<db>.lock`** 文件可能仍存在（旧 Bus 留下）；新 Bus 会重新获取锁，无需删除。`-wal/-shm` 会被新 Bus 重建。
- Bus 停掉后恢复会**丢弃备份时间点之后的所有新写入**（包括审批决定、过期状态更新、审计、消息）。恢复前确认这是预期；若备份较旧，审批可能在恢复后按当前时间立即过期（`expires_at` 是绝对值）。

### 8.4 恢复演练与保留建议

工具不调度、不轮转、不异地复制、不加密。请用外部 cron/Task Scheduler/备份系统定期执行并保留多代（例如日备份保留 14–30 天、周备份更长；按业务 RPO/RTO 决定），并在**独立目录或另一台主机**上做恢复演练（禁止直接在生产 DB 上试恢复）。

建议的演练步骤（示例）：

1. 取最新备份，记录哈希/大小/时间与 `verify` 结果；把备份复制到隔离环境。
2. `verify --file <backup>`，确认 `user_version=3`、`schemaVersions=[1,2,3]`、`counts` 合理。
3. 用新的临时目标路径执行 `restore --backup <backup> --db <temp-dir>/restored.sqlite`（目标不存在，无需 `--force`；不要覆盖生产路径）。
4. 用 `--db <restored.sqlite>` 启动一个隔离 Bus（`--port 0`、独立 `--port-file`；使用正确版本的二进制与 principals），调用 `/healthz`、`GET /v1/conversations`、读取消息、查看审批/events/dead letters；如可行，再 `GET /metrics` 核对计数与摘要 `counts`。
5. （可选）在隔离 Bus 上批准一个旧 pending 审批、发送一条消息，确认可写；然后停止该 Bus。
6. 记录演练耗时（RTO 参考）、备份时间点（RPO 参考）、失败点；演练用的临时恢复库/日志含敏感数据，按保留策略安全销毁。
7. 抽样比较：备份摘要 `counts` 与恢复后 `verify`/`/metrics` 一致；至少每季度或每次升级 schema/工具后演练一次。**未经验证的备份不算备份。**

RPO/RTO 大致模型：RPO ≈ 距最近一次成功备份的时间；RTO ≈ `restore` 复制/fsync + Bus 启动 + 验证时间。没有 WAL 归档/时间点恢复（PITR），无法恢复到任意时刻；只有完整快照。worker events 的 TTL 清理是延迟的：备份里可能含已过 TTL 但尚未被 prune 的 worker event 行；恢复后 Bus 在相关读取/写入时照常隐藏/清理，无需人工处理。

### 8.5 `bus-backup` 错误码与退出

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（stdout 一行 JSON，`ok:true`）；`--help` 也是 0（打印用法文本）。 |
| `1` | 任何失败：用法错误或运行期错误；stdout 空，stderr 一行 `{"ok":false,"error":{"code","message"}}`。 |

常见 `error.code`：`missing_command`、`unknown_command`、`unknown_option`、`missing_option`、`missing_value`、`duplicate_option`、`unexpected_argument`、`source_not_found`、`source_not_file`、`invalid_output`、`output_exists`、`output_not_file`、`file_not_found`、`not_a_database`、`integrity_check_failed`、`unsupported_schema_version`、`missing_table`、`schema_ledger_invalid`、`schema_invalid`、`database_busy`、`target_exists`、`target_not_file`、`invalid_target`、`bus_running`、`target_in_use`、`lock_check_failed`、`sidecar_remove_failed`、`backup_failed`、`publish_failed`、`restore_failed`、`internal_error`。

不要对 `output_exists`/`target_exists` 直接加 `--force` 作为条件反射：`--force` 是删除旧数据覆盖；先确认保留策略与目标是否正确。`busy`/`database_busy` 可短暂重试（但建议先确认是否仍运行）；`not_a_database`/`integrity_check_failed`/`schema_ledger_invalid`/`missing_table` 应换备份或排查来源，不要重试用损坏文件恢复。

---

## 9. `/metrics` 指标与告警建议

### 9.1 抓取

```sh
curl -sS -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:$PORT/metrics
```

- 仅 `GET`。必须带有效 Bearer（任意 principal 类型）；缺失/无效 → `401 unauthorized`（JSON 错误，含 `WWW-Authenticate`）。`POST` 等 → `405 method_not_allowed`，`Allow: GET`。Host/Origin 校验与其它端点一致（`Host` 必须是 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`；带不匹配 `Origin` 会 403；Host/Origin 失败在路由前发生，因此请求计数记为 route `other`）。无 CORS、无 TLS、无独立 metrics 端口。
- 成功响应：`Content-Type: text/plain; version=0.0.4; charset=utf-8`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；Prometheus 文本格式（`# HELP`/`# TYPE` + 样本，每行一个，末尾换行）。
- Prometheus 抓取配置示例（实例必须能访问 Bus 的本机端口；Bus 只监听 loopback，通常 Prometheus 与 Bus 同机或经安全隧道）：

```yaml
scrape_configs:
  - job_name: local-session-bus
    metrics_path: /metrics
    scheme: http
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/local-session-bus-metrics.token
    static_configs:
      - targets: ['127.0.0.1:51234']
```

  `targets` 的 host:port 必须与 Bus 的 `--port`/port-file 一致（Host 校验）；`--port 0` 时端口重启会变，需由服务发现/启动脚本更新 target。`credentials_file` 只含 token（末尾换行可接受，注意不要带 `Bearer ` 前缀）；权限收紧。Prometheus 不应发送浏览器式 `Origin`。
- **低基数、无正文**：标签只使用有限枚举值、路由模板、归一化方法和状态类别；**没有** token、principal id、消息/审批/事件 id、conversation/thread 名、原始路径/查询串、消息正文、审批 summary/action/note/reason、correlation id、actor 名。任何正文金丝雀都不会出现在输出中。不要试图通过 metrics 做内容审计。
- 可抓取的 principal 仍是完整 principal（无只读角色）。`agent` 类型可请求审批/写 worker events/消息；`human` 还能决定审批。建议单独创建一个仅用于抓取的 principal 并严密保护其 token；不要使用管理员/业务主账号。
- 请求计数为**进程内内存计数**，Bus 重启后归零；数据库派生指标来自 SQLite 实时查询（重启不归零，随数据变化）。每次 scrape **不会**先把过期审批 lazy expire：`local_session_bus_approvals{status="pending"}` 统计的是存储中的当前 status；后台 sweep（默认 1000ms）会在到期后更新状态，若 `--approval-sweep-ms 0`，到期 pending 可能一直显示 pending，直到有审批 API 调用触发 lazy expire（要监控真实待处理量，需结合两者或另查 API）。
- `local_session_bus_http_requests_total` 在请求处理完成时累加；当前这次 `/metrics` 请求在响应渲染后才计数，所以它只会出现在**下一次** scrape。Host/Origin 拒绝（403）计入 `route="other"`；`/metrics` 的 401/403/405 计入 `route="/metrics"` 对应 method/status class。方法标签词表：GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS，其它（若 HTTP 解析器能送到）为 OTHER；状态标签是 5 类 `1xx`…`5xx`；route 是有限模板（含 `/healthz`、`/metrics`、`/v1/messages`、`/v1/worker-events`、`/v1/events`、`/v1/dead-letters`、`/v1/dead-letters/:id/replay`、`/v1/approvals`、`/v1/approvals/:id`、`/v1/approvals/:id/decide`、`/v1/approvals/:id/cancel`、`/v1/conversations`、`/v1/conversations/:id/messages`、`/v1/conversations/:id/events`、`/console`、`/console/app.js`、`other`）。只输出实际出现过的请求组合（没有观测到的组合不补零）；DB 维度的消息/审批枚举组合总是补零输出（便于告警/join）。

### 9.2 指标列表

| 指标名 | 类型 | 标签 | 含义 |
| --- | --- | --- | --- |
| `local_session_bus_uptime_seconds` | gauge | 无 | 从 HTTP server 开始监听起经过的秒数（小数）。重启归零/重置。 |
| `local_session_bus_db_size_bytes` | gauge | 无 | SQLite `PRAGMA page_count * page_size`（字节）。注意不含 `-wal`/`-shm` 额外占用；WAL 可能使实际磁盘占用更大。 |
| `local_session_bus_ws_connections` | gauge | 无 | 当前已认证 WebSocket 连接数（当前进程）。 |
| `local_session_bus_sse_connections` | gauge | 无 | 当前打开的 SSE 流数量（当前进程）。 |
| `local_session_bus_messages_total` | counter | `kind`（command/status/result）, `from_type`（human/agent） | `messages` 表累计行数，6 个组合总是输出（无数据为 0）。行不会删除；死信/worker events 不计入。 |
| `local_session_bus_worker_events_retained` | gauge | 无 | `worker_events` 表中当前保留的行数（含已过 TTL 但尚未被 prune 的行）。过期行会在 worker-event 写入/读取/SSE 启动时被清理；不反映长期总量。 |
| `local_session_bus_dead_letters_total` | counter | 无 | `dead_letters` 表累计行数（被捕获的未知 kind 等）；没有 TTL/删除 API。 |
| `local_session_bus_approvals` | gauge | `status`（pending/approved/rejected/expired/cancelled） | 每个当前状态的审批数量，5 个状态总是输出（含 0）。`expired` 是已持久化/已懒过期的状态；见 §9.1 关于 sweep=0 的注意。 |
| `local_session_bus_http_requests_total` | counter | `method`, `route`, `status` | 自本次进程启动以来处理完成的 HTTP 请求计数（不含 WS upgrade，不计入未完成的长连接之外的额外东西；SSE 握手算一次）。`status` 是类别 `2xx`…`5xx`。当前 scrape 自身在下一次出现。 |

没有直方图/延迟分位、没有按 principal/conversation/审批人的标签、没有进程 CPU/内存/事件循环指标（可用 Node/系统导出器补充）；`approvals` 只按状态合计，无法从 metrics 得知某个审批/谁在等待。

### 9.3 告警思路（阈值请按负载校准）

- **进程/可用性**：`up == 0`、`absent(local_session_bus_uptime_seconds[2m])`、`local_session_bus_uptime_seconds < 120`（刚重启）或 `changes(local_session_bus_uptime_seconds[15m]) > 0`（非预期重启）。注意正常部署重启也会触发。
- **5xx/内部错误**：`sum(rate(local_session_bus_http_requests_total{status="5xx"}[5m])) > 0`（立即告警，查 stderr `internal_error`/`server_error`）。4xx 突增可按 route/class 设阈值（`401` 增 = token/配置错误或探测；`403` = Host/Origin/角色；`409` = 幂等冲突/终态竞争；`422` = DLP；`413` = 负载过大），它们通常是客户端/策略问题，不是 Bus 宕机。
- **审批待办与过期**：`local_session_bus_approvals{status="pending"}` 持续 > 业务阈值（积压）；`local_session_bus_approvals{status="expired"}` 增长或 `increase(...[1h]) > 0` 说明审批未及时处理（可能产生业务阻塞）；`approved`/`rejected` 速率可按需观察。记住 `--approval-sweep-ms 0` 时 gauge 可能滞后于真实到期。
- **连接**：`local_session_bus_sse_connections` 持续接近 `--sse-max-connections`（默认 64；上限本身不是指标，请按配置设定阈值，例如 > 50）→ 新 SSE 会 `503`；`local_session_bus_ws_connections` 异常下降/抖动 → 客户端网络/重启问题。
- **保留/积压**：`local_session_bus_worker_events_retained` 持续增长且 worker-event 流量存在 → 可能 TTL 过长/无 prune 流量/客户端问题；`rate(local_session_bus_dead_letters_total[10m]) > 0` → 出现未知 kind（代码/协议不匹配）或新类型未升级 Bus；突增立即查。
- **容量**：`local_session_bus_db_size_bytes` 持续增长 + 宿主机剩余磁盘/`-wal` 文件大小（需系统导出器）→ 备份/恢复/磁盘 alert；本指标不含 WAL 文件，不能单独作为磁盘满的充分信号。结合 `predict_linear(local_session_bus_db_size_bytes[6h], 24*3600)` 做容量趋势。
- **消息流量**：`rate(local_session_bus_messages_total[5m])` 按 kind/from_type 做异常/静默检测（例如 command 速率掉到 0、agent status 异常增大）。不要把单条业务延迟当作本指标能直接观测的东西（无延迟直方图）。
- 建议同时监控 Bus 的 stderr 日志事件、进程退出码/存活、port-file/healthz、备份任务成功与最近一次 `verify` 时间（备份系统自身的指标）；`/metrics` 不反映备份状态。

---

## 10. 故障排查表

| 现象 / 日志 / 响应 | 可能原因 | 处理 |
| --- | --- | --- |
| 启动退出 1，`startup_error` `code:"bus_already_running"` | 同一 `--db` 已有存活 Bus 持有 `.lock`（或旧式 JSON 锁的 pid 仍存活） | 找到旧进程（port-file/`ps`/`Get-Process`），确认是否应停止/复用；不要删除正在持有的 `.lock`；要并行实例请用不同 `--db`。等待旧实例退出后可重启。 |
| 启动退出 1，`unsupported_schema_version` | DB `user_version > 3`，当前二进制太旧；或（请求 API）提交了不支持的 `schema_version` | 用更新版本 Bus；**不要**手工改 `user_version` 或删 ledger 行。保留备份，联系升级；没有降级路径。API 情况检查 body 的 `schema_version`（只接受数字 1）。 |
| 启动失败，stderr `EADDRINUSE`/端口占用（`server_error`/listen 错误） | 固定 `--port` 被其它进程占用 | 改用 `--port 0`（推荐，通过 port-file 发现）或换端口；`ss -ltnp`/`Get-NetTCPConnection` 查占用者。不要杀未知进程。 |
| `startup_error` `principals_invalid` / `principals_unreadable` / `lock_unreadable` | principals 文件读不到、非法 JSON、字段/类型/重复/token 字符不合规；或 lock 路径不可读 | 按 §2.3 校验 JSON、唯一 id/token、token 无空白且长度合法、文件/目录权限（POSIX `chmod 600`；Windows ACL）；错误不会回显 token；不要凭错误文本猜测哪条 token；修复后重启。 |
| `principals_file_permissions_loose` warning | POSIX 上 principals 对 group/other 可读 | 收紧为 `chmod 600`（及目录 700）；Windows 用 ACL（§3.2）。非致命但应修。 |
| SSE 握手 `503`，`code:"too_many_sse_connections"`，`Retry-After: 1` | 达到 `--sse-max-connections`（默认 64），连接槽被占用/泄漏/客户端过多 | 正常 REST/WS 不受影响；让客户端按 `Retry-After` 退避、关闭不用的 SSE 流；排查客户端断线重连风暴；必要时停服务后提高上限（重启生效）。不要用重试风暴打满。 |
| SSE 收 `event: resync_required`；REST `/v1/conversations/{id}/events` 返回 `resync_required:true` | 客户端 cursor（`after_event`/`Last-Event-ID`）早于当前保留的最小事件或位于已 prune 的洞；TTL 到期或事件被清理 | 预期保护：客户端丢弃过期 cursor/本地增量缓存，按 `resync_required` 重新初始化（从保留窗口或仅实时重新订阅），之后按新 `event_seq` 续读；核对 `--worker-event-ttl-ms` 与客户端离线时长/重连退避。事件被 prune 后无法从 Bus 找回旧的 worker events。 |
| `422`，`code:"dlp_rejected"`（message/worker event/approval summary/action/ids/note/reason） | 高置信凭据模式命中（GitHub token 前缀、PEM 私钥头、`sk-` 等）；最小 DLP | 预期拒绝且**不落库、不写审计、不回显**。从请求内容中移除密钥/改用占位符/密钥引用；无 override。DLP 不是完整数据防泄漏，不能替代脱敏流程；不要把明文 token 发到任何消息/审批字段。 |
| 审批自动 `expired`；decide 返回 `409 approval_expired` | 到达绝对 `expires_at`（默认 24h；`ttl_seconds` 指定；lazy expire 或后台 sweep 已提交 expired） | 预期状态机，不是故障。重新发起新审批（新 id）或调整 `--approval-default-ttl-ms`/`--approval-max-ttl-ms`/请求 `ttl_seconds`（注意 max≥default）；审批到期后不可复活。若“刚创建就过期”检查服务器时钟/NTP 与 TTL 配置（ms vs 秒）。`409 approval_not_pending` 表示已被决定/取消或竞争失败；用 `GET /v1/approvals/{id}` 查看最新状态/version。 |
| `409 approval_id_conflict` / `409 id_conflict` / `409 event_id_conflict` | 同 id 已被不同内容/不同 requester/不同 principal 使用 | 用稳定 id + 完全相同内容做重试（幂等返回既有对象）；不同请求用新 id；不要改内容后复用 id。 |
| `413 body_too_large` / `413 approval_payload_too_large` / `413 event_payload_too_large` / `413 text_too_large` | 请求体/审批 action/事件 payload/消息文本超过限制 | 分割/精简内容；不要简单调大反向代理（Bus 自身限制固定：body 64KiB、审批 action canonical 16384 bytes、事件 canonical 16384、文本 16384 字符）。 |
| `/metrics` 返回 `401 unauthorized` | 未带/带错 Bearer token（Prometheus 配置的 credentials 文件读错、换行/前缀问题、Bus 重启后 principals 变更） | 用相同 token 手动 `curl -H "Authorization: Bearer $TOKEN"` 验证；检查 Prometheus `authorization.credentials_file` 是否是纯 token 且无多余空格/Bearer 前缀；确认使用 Bus 的有效 principal。 |
| `/metrics` 返回 `403 forbidden_host` / `forbidden_origin` / `405` | Prometheus target 与 Bus 实际端口/主机不一致（Bus 只接受 `127.0.0.1:<port>`/`localhost:<port>`）；或发送了 Origin；或用了非 GET | 修正 scrape target 为 port-file 的实际端口（`--port 0` 会变）；Prometheus 不发 Origin（检查前置代理是否添加）；仅 GET。403 Host/Origin 在日志/计数中记 route `other`。 |
| 启动/读写报 `database_busy`；备份工具报 `database_busy` | 外部写锁/长事务/磁盘慢；备份 `busy_timeout=5000` 超时；同 DB 多个写入者（不应发生） | 确认只有一个 Bus；不要对运行中的 DB 执行外部 `VACUUM`/写 SQL；稍后重试；检查是否有其它进程/杀软占用文件。 |
| `bus-backup restore` → `bus_running` / `target_in_use` / `lock_check_failed` | 目标 Bus 仍在运行（持有 `.lock`），或锁文件不可识别/无法检查 | 先优雅停止 Bus（或服务管理器停止），确认旧 pid 不在；不要删除 `.lock` 强行恢复。旧式/损坏锁文件按 §5 确认后再处理；恢复后新 Bus 会重新获锁。 |
| `restore` → `target_exists`；`backup` → `output_exists` | 目标/输出已存在且未加 `--force`（保护） | 恢复到新路径/新文件名，或确认旧数据不再需要后加 `--force`（破坏性）。先 `verify` 备份；不要盲目 `--force`。 |
| `verify` → `not_a_database` / `integrity_check_failed` / `schema_ledger_invalid` / `missing_table` / `unsupported_schema_version` | 备份损坏/截断/非本工具产物/旧 schema/被改动/不是 v3 | 不要恢复该文件；改用更早或另一次成功备份。若所有备份均失败，检查磁盘/复制链路/备份前源库；`unsupported_schema_version` 确认是否旧版本（<3）备份。保留损坏文件供分析，不要再覆盖唯一好备份。 |
| `backup` → `source_not_found` / `invalid_output` | 源路径不存在/不是 DB；输出指向源 DB/sidecar/.lock | 修正 `--db`/`--out`；不要把输出写到源路径或 `-wal/-shm/-journal/.lock`。 |
| 启动后数据“丢失”/旧数据回来了 | 从旧备份恢复了，或直接复制了运行中 DB（不一致） | 检查备份时间点、恢复记录；运行中只用 `bus-backup backup`；对照 `audit_log`/摘要 counts 与 `/metrics`；从正确备份重来。 |
| 磁盘满 / `-wal` 很大 / SQLite 报 I/O 错误 | 写入量/WAL 未 checkpoint（Bus 停止时会 checkpoint）、备份临时副本占空间、备份期间 WAL 增长 | 确保磁盘余量 ≥ 若干倍 DB；停 Bus 会清理 WAL（优雅停机）；不要在运行中删除 `-wal`；清理旧备份按保留策略；扩容/迁移本地盘。`db_size_bytes` 不含 WAL，请同时监控文件系统与 `-wal` 文件大小。 |
| `internal_error`/`server_error`/`approval_sweep_error`；进程意外退出 | 内部 bug/磁盘/权限/资源异常 | 记录 stderr 的 code、时间、版本；先备份（或确认最近备份），再重启并验证 `/healthz`、API；保留日志/DB 现场，避免反复重启写坏备份。`approval_sweep_error` 只影响后台过期清扫（lazy expire 仍可用），检查磁盘/DB 后重启。 |
| `principals_invalid` 但文件看起来没问题；Windows 上 `chmod` 无效 | Windows 权限位不是 ACL；JSON 有不可见字符/重复 token/未知字段 | 用严格 JSON 工具重写；`icacls` 收紧 ACL；换行/空格/type 必须符合 §2.3；错误是通用的，按字段逐项排除（不要在工单里贴 token）。 |

---

## 11. 安全提示

- **只监听 loopback**：`--host` 只接受 `127.0.0.1`；没有 TLS、没有远程访问模式。不要用端口转发/反向代理/SSH `-R` 暴露到不可信网络；如果必须跨主机访问，请通过经审计的安全隧道并自行承担风险（Host 校验仍要求 `127.0.0.1:<port>`/`localhost:<port>`）。浏览器控制台 `/console` 仅限本机使用；不要把它挂在代理后面公开。
- **Bearer token 只放 `Authorization` 头**（WS/SSE/HTTP 均如此；查询串 token 不被接受，SSE 也拒绝 query token）。不要把 token 放进 URL、日志、工单、聊天或命令历史；生产用文件/密钥管理注入。使用高熵随机 token（≥32 随机字节），每个主体独立，不共享。
- **principals 文件权限**：POSIX `chmod 600 principals.json` + 目录 `700`/服务用户专属（Bus 对 group/other 可读只给 advisory warning，不会阻止启动）；Windows 用 `icacls` 去掉继承并仅授权服务账号/管理员/SYSTEM（`chmod` 风格位在 Windows 不是边界）。Bus 不会自动改 ACL。修改 principals 后重启；无在线轮换/吊销 API，泄露 token 需尽快替换文件并重启。
- **无 TLS/无客户端证书/无静态加密**：仅本机 loopback 信任模型。本机其它用户/恶意进程能读文件/访问端口时，token 仍是主要边界（任何有效 principal 都能按角色读/写业务数据；没有只读角色、没有 per-conversation ACL）。磁盘用全盘/卷加密等外部手段保护 DB、WAL、备份与日志。
- **备份与日志**：备份是明文完整数据库（含审批 action/summary/note 等潜在敏感内容），恢复临时文件/旧文件副本同样敏感；备份目录/介质限权、传输加密、按保留策略销毁；不要把备份与 principals/token 放一起。日志不含正文但含 actor/message/approval 标识等元数据，仍按内部数据保护。
- **DLP 是 best-effort 的最小写入防护**（高置信凭据模式），不是完整 DLP；不扫描推理/工具输出、不做熵/解码检测；不要向任何消息/审批/事件字段写入密钥。`summary`/`action`/decision note/cancel reason 都会 DLP 扫描，命中 422 不落库。
- **审批模型**：任意 `human` 可决定/取消任意待审批；requester agent 可取消自己的审批；无 per-conversation ACL/委派/多签/quorum。请按组织可信人类主体管理 principals。审批 summary/action 对所有已认证主体可读（与业务消息同一信任域）。
- **metrics**：任何有效 principal 可抓取；标签低基数无正文，但会暴露业务计数/积压/连接信息。专用 metrics principal 仍可读写业务 API（无只读角色），请限制网络（本机 Prometheus）与文件权限。
- **浏览器控制台**：`/console` 仅本机、同源、无 CORS；不要端口转发或公开；使用完关闭页面/撤销相关 token（无会话 cookie 机制，按 README 控制台说明使用）。无 CSRF 跨域风险来自浏览器同源策略，但本机其它进程仍可访问 loopback 端口——按本机多用户威胁模型管理。
- **文件收件箱 spool（`--root`，§14）**：spool 目录与 Bus DB 同等敏感。能写 `in/` 的本机用户/进程就能以 token 对应主体身份提交消息（仍受 Bus 校验/DLP/角色约束）；能读 `out/`、`done/`、`failed/` 就能读消息正文。目录仅服务账号可读写（POSIX `chmod 700` 目录/`600` 文件；Windows 用 `icacls` 去继承并只授权服务账号/管理员/SYSTEM），仅放本地磁盘，**不要跨信任边界共享 root**（多用户主机、网络共享、同步盘）。适配器**不加密、不签名、不做逐文件认证**；receipt/error/state/摘要只含元数据（无 token/正文），但 `failed/` 中原始输入与错误摘要保留明文，按保留策略清理；token 只从 `--token-file` 读取，不要放命令行参数。
- 运行账号最小权限：仅服务用户可读写状态/运行/日志/备份目录；不要把 Bus 以管理员/root 身份运行；限制状态目录 ACL；及时打补丁 Node/依赖（仅 `ws` 固定版本升级需走变更流程）。

---

## 12. 已知限制（运维视角）

- **无 TLS、无 rate limiting、无加密静态存储/备份加密、无密钥轮换/吊销、无 per-conversation ACL、无只读角色**；loopback 信任模型。
- **单进程单写者**，不支持多进程/高可用/自动故障切换；SQLite 锁依赖本地文件系统；不支持网络共享盘。
- **备份工具**：只做完整快照（`VACUUM INTO`），非增量、非 WAL 归档、无时间点恢复（PITR）；无内置调度/轮转/保留/异地复制/校验自动重试/加密/压缩；需外部 cron/Task Scheduler/备份系统编排；备份期间会占用额外磁盘与 IO，WAL 可能增长；`--force` 为破坏性覆盖；无自动回滚。
- **恢复**：要求 Bus 停止（`bus_running` 探测依赖 `<db>.lock` 是 SQLite 锁文件；无法证明停止时保守拒绝）；恢复只还原 DB 到备份时刻，备份后的写入全部丢失；不恢复 principals/配置/日志；需要外部验证/切换流程。
- **`/metrics`**：请求计数仅在内存、重启归零；无延迟直方图/分位、无进程/CPU/GC 指标、无按 actor/conversation/审批人的标签；`db_size_bytes` 不含 WAL/SHM 实际文件占用；`worker_events_retained` 含未 prune 的过期行；`approvals` 按持久化状态统计（`--approval-sweep-ms 0` 时 pending 可能滞后）；当前 scrape 自身不计入本次响应；没有 `/metrics` 独立端口/独立只读角色/访问日志审计；没有 Prometheus 推送/告警规则内置；不会自动过期/清理任何数据来“改善指标”。
- **日志**：无内置轮转/等级/保留；重定向/轮转需外部管理；没有 SIGHUP reopen；截断轮转可能丢半行；日志元数据含标识符（非正文）。
- **schema**：无降级路径；`user_version > 3` 拒绝启动；迁移只增量；手工改 schema/ledger 不受支持且可能破坏校验/启动。
- **审批/worker events**：审批到期只在读取/决定/取消/列表或后台 sweep 时落为 expired（进程停机期间不会做）；`--approval-sweep-ms 0` 无后台清扫；worker-event TTL 清理是延迟的（依赖活动）；dead letters 无 TTL/清理；无审批提醒/通知、委托、编辑已决审批、批量清库等（详见 README S3 decisions）。
- **Windows**：没有原生 Windows Service 集成示例/二进制；`Stop-Process` 为强制终止，port-file/.lock 可能残留；需要服务包装器处理停止信号与日志轮转；ACL 必须用 `icacls` 等工具设置。备份/恢复、运行中备份/WAL 与锁探测在 Windows 上有真实进程测试覆盖，但 `rename` 覆盖失败时存在极短的 fallback 窗口（见 §8.3）。
- **文件收件箱适配器（`bus-inbox`，§14）**：仅客户端适配器，不改变 Bus schema/端点/DB；无服务端收件箱、无 worker event/审批导出、无加密/签名/逐文件认证；无自动重试上限/退避（暂态失败每轮重试，默认 1s，长期不可达会一直留在 `in/`）；多实例无文件锁（每个 root/会话只运行一个）；`state.json` 绑定 Bus DB 与会话，DB 恢复到旧备份后可能 `cursor_ahead` 或漏/重导出，需重置游标为 0 重建 `out/`；已推进游标后删除的 `out/` 文件不会补发；输入 >1 MiB 直接 `failed/file_too_large`；不处理写入中的半成品文件（生产者应先写临时名再 rename 成 `.json`）。
- **文档/版本**：本手册随 v0.5.0 / schema v3 编写；未来版本请以对应 README 与 `--help` 为准。S5 与文件收件箱适配器不改变 schema 版本，`verify` 当前固定要求 `user_version == 3` 与 ledger 1,2,3；未来 schema 升级需要同步更新备份工具与手册。

---

## 13. 演练记录模板（可直接复制）

```text
日期/操作者：
Bus 版本（package.json version） / Node 版本 / 平台：
数据库路径：
备份文件/哈希/大小/备份时间：
verify 结果（ok/userVersion/schemaVersions/counts）：
恢复目标路径（隔离环境）：
restore 结果（replaced/bytes/counts/warning）：
启动隔离 Bus：port-file/url/pid =；/healthz =
抽查：messages=… approvals(pending/approved/rejected/expired/cancelled)=… worker_events=… dead_letters=… audit=
/metrics 与摘要 counts 是否一致：是/否（差异说明）
演练耗时（开始→可用）：      上次成功备份→恢复点（RPO 估算）：
问题/改进/下次演练日期：
临时恢复库与日志销毁确认：
```

---

## 14. 文件收件箱适配器（`bin/bus-inbox.mjs`）运维

> 文件格式与行为权威说明见 [`local-session-bus/README.md`](../local-session-bus/README.md) 的 “File inbox adapter” 章；本节只讲运行、示例、故障处理、轮询间隔与限制。适配器自 **v0.5.0** 提供，纯 Node ESM、无新依赖、不改变 Bus schema（仍为 v3）。

### 14.1 定位与前提

- **客户端适配器，不是 Bus 的一部分**：`bus-inbox` 只是用 Bearer token 调 Bus 的 `POST /v1/messages` 与 `GET /v1/conversations/{id}/messages`，把本地目录里的 JSON 文件送进 Bus、把 Agent 的 `status`/`result` 回复落成文件。Bus 本身不需要重启或改配置，也没有新增表/端点/服务端游标。
- **前提**：Bus 已启动并可达（`--url` 用 port-file 里的实际 `http://127.0.0.1:<port>`）；有可读的 token 文件（`--token-file`，权限收紧）；有一个本地 spool 根目录 `--root`（适配器会创建）。角色由 **token 决定**：human token 只能投递 `command`；agent token 只能投递 `status`/`result` 且 `thread` 必须是已存在的线程。`--principal-kind` 仅写入摘要的 `principal_kind`，不做授权。
- **单实例**：适配器之间没有文件锁；同一 `--root`（至少同一会话）只跑一个进程。

### 14.2 如何运行

一次性（cron / Windows 任务计划 / 脚本；每轮处理完退出）：

```sh
node local-session-bus/bin/bus-inbox.mjs \
  --root /var/lib/local-session-bus/inbox \
  --url http://127.0.0.1:51234 \
  --token-file /etc/local-session-bus/alice.token \
  --once
```

常驻轮询（每 `--interval` 毫秒一轮，默认 1000，范围 50..3600000）：

```sh
node local-session-bus/bin/bus-inbox.mjs \
  --root /var/lib/local-session-bus/inbox \
  --url http://127.0.0.1:51234 \
  --token-file /etc/local-session-bus/alice.token \
  --interval 1000
```

Windows PowerShell（后台常驻，stdout/stderr 分开重定向；日志轮转需外部处理）：

```powershell
$root = 'D:\local-session-bus\inbox'
$exe = 'D:\local-session-bus\bin\bus-inbox.mjs'
Start-Process -FilePath node -WindowStyle Hidden -PassThru `
  -ArgumentList @($exe, '--root', $root, '--url', 'http://127.0.0.1:51234',
    '--token-file', 'D:\local-session-bus\etc\alice.token', '--interval', '1000') `
  -RedirectStandardOutput 'D:\local-session-bus\logs\inbox.out.log' `
  -RedirectStandardError 'D:\local-session-bus\logs\inbox.err.log'
```

- cron 示例（每分钟一次 `--once`）：

```cron
* * * * * /usr/bin/node /opt/local-session-bus/bin/bus-inbox.mjs --root /var/lib/local-session-bus/inbox --url http://127.0.0.1:51234 --token-file /etc/local-session-bus/alice.token --once >>/var/log/local-session-bus/inbox.out.log 2>>/var/log/local-session-bus/inbox.err.log
```

- 环境变量默认值：`LOCAL_SESSION_BUS_URL`（`--url`）、`LOCAL_SESSION_BUS_TOKEN_FILE`（`--token-file`）、`LOCAL_SESSION_BUS_INBOX_ROOT`（`--root`）；显式参数优先。token 不要放进命令行或明文环境变量，用 token 文件。
- 参数支持 `--flag value` 与 `--flag=value`；未知/重复/位置参数 → 退出码 **2**，不访问 Bus、不创建目录。`--help` → stdout 用法、退出 0。
- 完整参数：`--root`、`--url`、`--token-file`（必填）、`--conversation <id>`（只处理该会话；缺省处理 `<root>` 下所有带 `in/` 的合法目录）、`--interval <ms>`、`--once`、`--principal-kind human|agent`（信息性，默认 human）。详见 `--help` 与 README。

### 14.3 退出码与输出

| 退出码 | 含义 |
| --- | --- |
| `0` | `--help`；`--once` 的一轮“干净”：没有 `failed`/`deferred` 输入、没有 outbound/state 错误（无事可做也算干净）；或 POSIX 上常驻模式收到 `SIGINT`/`SIGTERM` 并完成当前轮后退出。 |
| `1` | `--once` 这一轮有输入进入 `failed/`（坏文件、Bus `4xx`、`202` 死信），或有输入因暂态错误留在 `in/`（网络/超时/`408`/`429`/`5xx`/协议错误/移动失败），或有 outbound/state 错误（其它条目仍会继续处理）；也包括致命启动错误（token 文件不可读/为空、`--root` 不可用）。常驻模式仅致命错误退出 1，单文件失败/暂态错误不会让它退出。 |
| `2` | 用法错误（缺/错参数），不改文件、不请求 Bus。 |

- **stdout**：每轮恰好一行紧凑 JSON 摘要（`{"ok":...,"event":"round","round":N,...,"conversations":[...],"done":..,"failed":..,"deferred":..,"outWritten":..,"errors":[...]}`）；`ok:false` 当且仅当存在 `failed`、`deferred` 或其它错误。`errors` 只含元数据（会话、`scope:"in"|"out"|"conversation"`、`file`、稳定 `code`、`httpStatus`、`seq`），不含 token/正文。
- **stderr**：仅用法/致命错误的一行静态文本（`bus-inbox: ...`），不回显 token。
- Windows 后台/服务方式下 `Stop-Process`/`taskkill` 是硬终止（无法保证优雅退出码 0）；适配器每一步都是崩溃安全的（原子写/移动 + 入站幂等 id），直接重启即可。需要优雅停止请在 POSIX 用 `SIGTERM`/`SIGINT`，或让 Windows 任务计划对 `--once` 调用设置超时/重试。

### 14.4 目录布局与示例

```text
<root>/
  local/                      目录名 = Bus conversation id
    in/                       待投递的 *.json（轮询）；临时名（*.tmp/*.part/.*）被忽略
    done/                     已投递：原文件名（冲突时加数字后缀，如 cmd.1.json）+ <最终名>.receipt.json
    failed/                   永久失败：原文件名 + <最终名>.error.json
    out/                      Agent 回复：<seq>-<安全化 id>.json（完整 envelope）
    state.json                适配器自有的出站游标（原子写）
```

**入站示例（human token）**：写入 `<root>/local/in/hello.json`：

```json
{ "payload": { "text": "please fix the login page" } }
```

运行一轮（`--once` 或等常驻轮询）后：

- `hello.json` 移到 `done/hello.json`，并生成 `done/hello.json.receipt.json`，例如：

```json
{
  "ok": true, "status": "stored", "id": "inbox-3f2a…（46 字符）", "seq": 1,
  "thread": "inbox-3f2a…", "kind": "command", "httpStatus": 200,
  "conversation": "local", "file": "hello.json", "derived_id": true,
  "processed_at": "2026-12-19T03:00:00.000Z"
}
```

- Bus 中 `GET /v1/conversations/local/messages?after_seq=0` 可见该消息（`from` 是 token 的 principal；`id` 缺失时用稳定派生 id：`inbox-` + SHA-256(`bus-inbox/v1\0` + 会话 + `\0` + 文件名 + `\0` + 文件原始字节) 前 40 位十六进制）。
- 同步推进 `state.json.out_cursor`（本轮结束时如为 1）。

**失败示例**：human token 投递 `{ "kind": "status", "payload": { "text": "..." } }` → Bus `403 forbidden_kind` → 文件进 `failed/`，`failed/<名>.error.json` 为安全摘要（`ok:false,status:"failed",httpStatus:403,error:{code:"forbidden_kind",message:"This principal may not send this kind of message."}`），退出码 1；摘要不含 token/正文。未知 `kind`（如 `future_kind`）→ Bus `202` 死信 → 也进 `failed/`，摘要 `status:"dead_letter"`、`error.code:"dead_letter"`、`httpStatus:202`、`dead_letter_id`、`reason`（不会重试；需人工 `busctl dead-letters replay <id>`）。

**出站示例**：Agent 通过 REST（或 agent token 的 `busctl send --kind status/result --thread ...`）写入 `status`/`result` 后，运行一轮，`out/` 出现：

```text
out/2-status-1.json            # seq=2, id="status-1"
out/3-res_1_node-1a2b3c4d.json # seq=3, id="res:1@node"（: 与 @ 在 Windows 文件名中不安全 → 下划线 + id 哈希后缀）
```

文件内容是 Bus 返回的完整 envelope（`schema_version,id,conversation,thread,seq,from,kind,payload,correlation_id,created_at`）。human 消息不写入 `out/`，但会推进游标。重启/停机期间到达的 Agent 消息会在下一轮按游标补齐；重复运行不会重写已有文件（游标已覆盖），`outWritten` 为 0。

**消费 `out/`**：下游可读取/移动/删除 `out/` 中的文件；适配器不会在游标推进后补发被删除的文件。需要从 Bus 保留历史重建 `out/` 时：停适配器 → 把 `state.json` 的 `out_cursor` 设为 `0`（或删除 `state.json`）→ 再启动；同名文件会被原子替换，不会产生重复文件名。首次运行（无 `state.json`）游标为 0，会导出该会话全部保留的 Agent 历史回复——只要“新回复”时请先写入一个游标（如 `{"schema_version":1,"conversation":"local","out_cursor":<当前 head_seq>}`）或使用全新会话目录。

**`state.json`**（适配器自有，勿手改，除非按上面流程重置）：

```json
{ "schema_version": 1, "conversation": "local", "out_cursor": 3, "updated_at": "2026-12-19T03:00:00.000Z" }
```

### 14.5 故障处理与排障

| 现象 / 摘要 / 文件 | 原因 | 处理 |
| --- | --- | --- |
| `--once` 退出 1，`deferred > 0`，`errors[].scope:"in"`、`code:"network_error"`/`"timeout"`，文件仍在 `in/` | Bus 未启动/端口不对/被拦截/响应超时（15s） | 确认 Bus 存活与 `--url`（port-file 的实际端口；重启后端口可能变）。**不要手工移动 `in/` 里的文件**；修复后下一轮自动重试（`--once` 重跑即可）。 |
| 同上但 `code:"http_5xx"`（如 `http_503`、`http_500`） | Bus 或前置代理暂态错误 | 保留在 `in/` 下轮自动重试；持续 5xx 查 Bus stderr（`internal_error` 等）与磁盘/DB。 |
| 同上但 `code:"http_408"`/`"http_429"` | 前置代理超时/限流（Bus 自身不产生） | 保留在 `in/` 下轮重试；调低投递速率或调大 `--interval`。 |
| `failed > 0`，`errors[].httpStatus` 为 4xx（如 `401`、`403`、`404`、`409`、`413`、`422`），对应 `code` 为 `unauthorized`、`forbidden_kind`、`thread_not_found`、`id_conflict`、`text_too_large`/`body_too_large`、`dlp_rejected` 等 | 业务/配置错误，重试无意义 | 看 `failed/<名>.error.json` 的 `error.code/message` 与 `httpStatus`（无 token/正文）。修好后把该文件从 `failed/` 移回 `in/` 可重新投递（显式 id 且内容未变 → 幂等；被 Bus 拒绝的请求未入库；`id_conflict` 需换新 id/文件名或改内容，DLP 需去掉高置信凭据形态）。`401 unauthorized` 多为 token 文件错误或 principal 已变更（改 principals 后需重启 Bus）。 |
| `failed/` 中 `status:"dead_letter"`、`code:"dead_letter"`、`httpStatus:202` | 未知 `kind` 被 Bus 捕获为死信（不是已投递消息） | 预期标记；在 Bus 侧用 `busctl dead-letters list/replay` 人工处理。不要让它留在 `in/`（会被反复 202）。 |
| `failed/` 中 `code:"invalid_json"`/`"invalid_request"`/`"conversation_mismatch"`/`"file_too_large"`（无 `httpStatus`） | 不是合法 UTF-8 JSON/空文件/不是对象；文件里的 `conversation` 与目录名不一致；文件 >1 MiB（未读取/未 POST） | 修正文件内容/放置目录后重新投放（可改新文件名）。JSON 解析容忍 UTF-8 BOM；不支持 JSON5/注释/尾逗号。 |
| `errors[].code:"move_failed"`，文件仍在 `in/` | 读到了 200/4xx/202，但把源文件移到 `done/`/`failed/` 失败（Windows 上被其它进程短暂占用、权限、目录被改） | 消息可能已在 Bus 中（200 幂等）；修复占用/权限后下一轮自动重试并移动。观察 `in/` 是否清空。 |
| `errors[].code:"protocol_error"`，文件仍在 `in/` | Bus 返回了无法解析/无法校验的成功响应（`id`/`seq`/`conversation` 不匹配、202 体不合法），或 outbound 返回结构异常 | 确认 `--url` 指向真实 Bus（不是别的本地服务/代理）及版本；200 的重试是幂等的。仍失败则停止投递并检查代理/中间件。 |
| `errors[].code:"internal_error"` | 适配器处理单文件时的意外错误（如移动失败以外的 IO 异常） | 该文件保留待重试或原处，其它文件继续；查看 stderr/磁盘/权限后重试。 |
| `errors` 中 `scope:"out"`、`code:"state_invalid"`，`--once` 退出 1，`out/` 未更新 | `<root>/<会话>/state.json` 不是合法 JSON、`schema_version`/`conversation` 不匹配或 `out_cursor` 非非负整数（被手改/截断/来自别处） | 停适配器；把 `out_cursor` 重置为 `0`（或删除该文件，保留 `conversation` 正确）再运行：会从 Bus 保留历史重建 `out/`（同名原子覆盖）。inbound 不受影响仍会处理。 |
| `errors` 中 `scope:"out"`、`code:"cursor_ahead"` | `out_cursor` 大于 Bus 该会话的 `head_seq`（状态来自别的 DB、Bus DB 恢复到旧备份、手改过大） | 停适配器，将 `out_cursor` 重置为 `0`（或删 `state.json`）后重跑，从当前 Bus 历史重建 `out/`；不要保留超前游标（会漏掉新回复直到 seq 超过它）。 |
| `errors` 中 `scope:"out"`、`code:"network_error"/"timeout"/"http_5xx"/"unauthorized"` | 出站 GET 失败（Bus 不可达/5xx/token 无效） | 游标不前进，下一轮重试；修复 Bus/token。401 时入站也会全部 `failed`（见上），先修 token。 |
| `errors` 中 `scope:"out"`、`code:"out_write_failed"/"state_write_failed"` | 写 `out/` 或 `state.json` 失败（磁盘满、权限、文件被独占） | 游标不越过失败的条目；修复磁盘/权限后重试。出站文件是原子写的，不会留下半截 JSON（可能留 `.bus-inbox-*.tmp`，无进程运行时可删）。 |
| 摘要 `deferred > 0` 但不知哪个文件 | `errors` 里 `scope:"in"` 的 `file` 字段给出文件名与 `code` | 按上表处理；`in/` 文件保持原字节。 |
| 大量 `.bus-inbox-*.tmp` 残留 | 硬杀/断电发生在原子写临时文件阶段 | 属正常残留，扫描会忽略；确认没有适配器进程在运行后可安全删除。`done/`/`failed/` 中可能出现“只有 companion 没有同名输入”的孤儿（companion 先写、源文件 rename 前崩溃）：输入仍在 `in/` 会幂等重投并以下一个后缀落盘，孤儿可人工清理。 |
| 同一输入被处理两次 / `out/` 被并发改写 | 同一 root/会话跑了多个适配器实例，或有外部脚本同时搬动 `in/` | 保证每个 root/会话只有一个适配器；入站幂等 id 可防重复消息（文件未改动时），但 `out/`/`state.json` 是最后写者胜。清理由此产生的重复 companion。 |

### 14.6 轮询间隔与容量

- 默认 `--interval 1000`（1s），允许 `50..3600000` ms。延迟约为“一次轮询 + 一次 HTTP 往返”；`--once` 由 cron/任务计划决定周期。
- 每个会话每轮至少一次 `GET .../messages?after_seq=<cursor>&limit=200`（即使 `in/` 为空）；有入站文件时每文件一次 `POST`，出站每 200 条一页。`--interval` 过小（如 50ms）+ 多会话会增加 Bus 请求量与日志量；除非需要秒级以下延迟，建议 ≥ 500ms。常驻模式空转时每轮仍会打印一行 stdout 摘要（日志量大时重定向并轮转）。
- 单文件最大 1 MiB（超过直接 `failed/file_too_large`，不读取/不 POST）；Bus 自身限制仍生效：消息文本 ≤16384 UTF-16 码元、请求体 ≤64 KiB、id 规则 `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`、DLP 最小凭据守卫。
- 入站文件按文件名字典序处理（同批 seq 可预测）；出站按 seq 升序。不保证多适配器/多生产者之间的全局顺序（由 Bus seq 决定）。

### 14.7 安全注意（运维速查）

- **root 只信任本机文件系统**：能写 `in/` = 能以该 token 主体发消息；能读 `out/`/`done/`/`failed/` = 能读正文。POSIX 目录 `700`、文件 `600`；Windows 用 `icacls` 去继承并仅授权服务账号/管理员/SYSTEM。只放本地盘，不要放网络共享/同步盘，不要跨信任边界共享 root。
- **无加密、无签名、无逐文件认证**：文件是明文 JSON；完整性依赖目录权限与 Bus 记录。`failed/` 保留原始输入（明文）与错误摘要（无正文/token），按保留策略清理。
- **token**：只放 `--token-file`（或 env `LOCAL_SESSION_BUS_TOKEN_FILE`），不要出现在命令行/日志/文件名；适配器不回显 token，不把它写入 receipt/error/state/stdout/stderr。token 决定角色；`--principal-kind` 只是信息性字段。
- **元数据**：receipt/error/state/摘要含 id、seq、kind、文件名、计数、稳定错误码；`out/<seq>-<safe id>.json` 文件名含 seq 与安全化 id，对能列目录者可见。不要用敏感信息作文件名。
- **DLP**：仍由 Bus 在写入前扫描（`422 dlp_rejected` → `failed/`）；适配器自身不做 DLP，不扫描出站文件。

### 14.8 限制（运维视角）

- 仅客户端适配器：无服务端收件箱/服务端游标/新端点；不导出 worker events、审批或死信列表；仅 loopback Bus。
- 暂态失败**无限重试**（每轮一次，默认 1s），无上限/退避/内置告警；长期故障会持续占 `in/` 并每轮产生 `deferred` 摘要（退出码 1，适合外部告警）。需外部监控摘要/日志。
- 不处理半成品文件：生产者必须先写临时名（非 `.json`）再 rename 成 `.json` 原子发布；正在写入的 `.json` 可能被读到半个而进 `failed/invalid_json`。
- 无跨文件名/编辑后内容的去重（只有未改动文件的派生 id 稳定）；无 `failed/` 或死信的自动重放；出站不向 Bus 回执（删除 `out/` 文件不影响 Bus 状态，已推进游标后不补发）。
- 无多实例文件锁/选主；无 Windows 服务集成（用进程管理器或任务计划调 `--once`）。
- `state.json` 绑定 Bus DB 与会话，不在 Bus 备份内；Bus DB 恢复旧备份后可能 `cursor_ahead` 或与 `out/` 不一致——把游标重置为 0 重建。
- `--root` 不存在会被创建；`--root` 是文件/不可创建 → 退出 1。`--conversation` 必须是合法 id（不能含路径分隔符/空格）。网络文件系统上的 rename 原子性不保证，不支持。
> **S7 note**：本手册主体基于 v0.5.0/S5 编写（当前包版本 0.6.0）。此后 S6 增加硬审批（`localsession.config.approvalMode:'ask'` 等，见 README、ADR-04 §14、最终验收 §7），S7 增加 WS `type:'approval'` 通知帧、`approval_event` 日志与 `busctl approvals watch`（见 README 与最终验收 §8）。协议与 API 以 README 为准。
