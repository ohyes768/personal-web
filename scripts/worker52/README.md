# worker52 — 52 侧 task-web fallback worker

52（公司 GPU 机器）作为家里 NAS Hermes 的**降级算力**：AI 任务优先 hermes 执行，
仅限流/配额失败（HTTP 429 / 用量上限 / rate limit / quota）时转投本队列，
52 主动拉取执行（pi），结果回传 NAS 存档。52 不持有任何推送凭证、无端口、无常驻服务。

## 部署（52 机器）

1. 放置 `worker.py` + `config.json`（同目录）：

```json
{ "TASKWEB_TOKEN": "<与 NAS 一致的随机长 token>" }
```

2. 运行（建议 nssm 或计划任务常驻）：

```bat
python worker.py
```

环境变量优先于 config.json：`TASKWEB_BASE`（默认 https://web.duomi77.cn:9443）、
`TASKWEB_TOKEN`、`PI_CMD`（默认 `pi`，需在 PATH）、`POLL_INTERVAL`（默认 60s）。

## NAS 侧配套（personal-web 仓库，本次已改）

| 文件 | 改动 |
| --- | --- |
| backend/task-web/src/queue.py | 新增：限流判定 / 转投 / claim / heartbeat / complete / 超时回收 |
| backend/task-web/src/api/worker.py | 新增：/api/worker/claim\|heartbeat\|result，Bearer 鉴权 |
| backend/task-web/src/db.py | tasks 表加 fallback/deliver 列；新增 worker_queue 表 |
| backend/task-web/src/executor.py | docker run 限流失败且登记 fallback 时转投（状态 fallback） |
| backend/task-web/src/registry.py | 解析校验 fallback/deliver |
| backend/task-web/src/scheduler.py | 每分钟 tick 回收超时领取 |
| backend/task-web/tasks.yaml | 试点任务 hermes-macro-monetary-weekly 加 `fallback: worker52` |
| nginx/web.conf | 新增 `location /taskweb-api/worker/` 反代到后端 /api/worker/ |

## 上线步骤

1. NAS task-web 后端 `.env`（或 compose 环境）加：
   `TASK_WEB_WORKER_TOKEN=<随机长 token>`（未配置时 worker API 返回 503 关闭）。
2. 重启 task-web-backend（自动迁移 DB 列/表）与 nginx（`nginx -s reload`）。
3. 52 上配好 pi（PATH 可用）后启动 worker.py；日志见 stdout。
4. 验证：手动触发试点任务并模拟限流（或等真实 429），页面应看到原 run
   状态 `fallback`、新 run `queued → running → success`，产物在
   NAS `workspace/deliver/<task>/<run>/`。

## deliver 说明（v1）

- `archive`（默认）：产物落盘 NAS，页面/日志可见。
- `shell`：`deliver: {kind: shell, command: "..."}`，命令经 env 拿到
  `TASKWEB_RUN_ID` / `TASKWEB_FINAL_RESPONSE` / `TASKWEB_ARTIFACTS`（换行分隔路径）。
  后续接 dingtalk-push / rss 推送脚本即走这里。
- 推送凭证始终只在 NAS，52 永远不接触。
