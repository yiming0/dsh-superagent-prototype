# Local Session Bus 性能报告（本地基准）

- **日期**：2026-12-19
- **环境**：Windows（win32 x64）、Node v26.12.1、pnpm 11.7.0，单机 loopback `127.0.0.1`，SQLite WAL（`node:sqlite`）
- **工具**：[scripts/bench-local-session-bus.mjs](../scripts/bench-local-session-bus.mjs)（真实 `local-session-bus/bin/bus.mjs` 子进程 + 真实 `fetch`/WebSocket 客户端；单次运行，非 SLA 承诺）
- **复现**：

  ```sh
  node scripts/bench-local-session-bus.mjs --messages 300 --concurrency 8 --per-worker 25 --events 100
  ```

## 1. 配置与结果（单次实测，2026-12-19 03:54 +08:00）

| 项目 | 结果 |
|---|---|
| 启动 → `/healthz` 可答 | **285.9 ms** |
| 顺序 `POST /v1/messages` HTTP 延迟（300 条） | mean 4.73 ms；p50 4.49 ms；**p95 6.72 ms**；p99 8.23 ms；max 10.45 ms |
| `POST → WS wake`（同一消息，300 条） | mean 4.20 ms；p50 3.95 ms；**p95 6.21 ms**；p99 7.70 ms；max 9.89 ms |
| 并发写（8 个并发客户端 × 25 条，各自 conversation，共 200 条） | 全部成功；耗时 751.8 ms；**吞吐 ≈ 266 msg/s**；HTTP 延迟 p50 28.55 ms、p95 36.40 ms、p99 38.65 ms |
| `POST /v1/worker-events`（agent，100 条） | mean 4.36 ms；p50 3.92 ms；p95 6.88 ms；p99 8.92 ms；max 10.48 ms |
| `GET .../messages?after_seq=0&limit=200`（一页 200 条） | 7.5 ms，返回 200 条 |
| 本次总写入消息 | 510 条（300 顺序 + 200 并发 + 10 热机） |

**对原计划目标的对照**：原计划要求 “localhost 消息写入到 WebSocket 通知 P95 ≤ 200ms”。本次实测 **P95 = 6.21 ms**（POST 开始到 WS 收到 ID-only wake，含 HTTP 往返与事件循环），低于目标约 30 倍；并发写 8×25 无失败。该数字仅代表本机、轻负载、小消息（约 80 字节）、默认 SQLite 设置下的基准，不是长期稳健性或大消息/高容量压测的证明。

## 2. 基准做了什么

1. 启动真实 Bus 子进程（临时 DB、临时 principals、`--port 0`），轮询 port-file 计时到 `/healthz` 应答。
2. 用 agent token 建一个 WebSocket 连接（`wake` 订阅者），随后：
   - 热机 10 条；
   - **顺序**：`POST /v1/messages`（human token，`id: bench-i`）→ 等对应 `wake{message_id}`；记录 POST 延迟与 POST→wake 延迟；
   - **并发**：8 个 async worker，各写自己的 conversation `bench-c-<w>`，每 worker 25 条，汇总成功/失败、总耗时、吞吐与 HTTP 延迟分布；
   - **worker events**：agent `POST /v1/worker-events` 100 条（thread=`bench-0`，已有 thread），记录延迟；
   - 读一页 200 条历史，记录延迟与条数。
3. 结束时关闭 WS、终止 Bus、删除临时目录；结果 JSON 打印到 stdout（`--json-out` 可写文件）。

## 3. 限制与注意事项

- **单次运行、单机 Windows 开发机**：没有多轮统计、置信区间、CPU/内存曲线或长稳（小时级）测试；Windows 文件缓存/杀毒软件可能影响结果。
- **消息体小**（约 80 字节 JSON）；未测接近 16 KiB text / 64 KiB body 上限、未测大 payload 下 DLP 扫描和 JSON 序列化的成本。
- **并发场景**：每客户端用自己的 conversation（seq 分配无跨客户端热点）；同一 conversation 的严格 seq 串行化下吞吐会不同。并发 HTTP 延迟包含客户端事件循环排队，不是纯服务端耗时。
- **未测**：SSE 订阅者数量/慢消费者、WS 广播到大量连接、长时间写入后的 WAL 增长与 checkpoint、备份对在线延迟的影响、SQLite `synchronous=FULL` 在慢盘上的 fsync 成本、backup/restore 大库耗时。
- Bus 的安全护栏（鉴权/Host/Origin/DLP/大小限制/单写者）在此基准中开启；没有做绕过或恶意负载测试。
- 原计划的 “多 Router/Worker 进程 + CLI 并发读写同一 SQLite WAL，无锁错误”：Bus 本身是**单写者进程**（SQLite advisory lock 独占），多个客户端/进程通过 REST/WS 并发访问的是同一个 Bus 进程；本基准覆盖了 8 个 HTTP 客户端并发写，不覆盖多个 Bus 实例共享同一 DB（被设计拒绝）。其余消费者（DSH plugin、CLI、console）只经 loopback API 访问。

## 4. 结论

在本机 Windows + Node v26.12.1 的轻负载基线下，`localhost` 写入到 WS wake 的 P95 为 **6.2 ms**，满足 “≤ 200 ms” 的验收目标；写入与 worker-event 摄取延迟均在 10 ms 量级；8 并发客户端合计约 266 条/秒且零失败。该报告可作为 S5 的压力/延迟基线，但不替代更大规模、长稳、慢盘与多订阅者的进一步测试。
