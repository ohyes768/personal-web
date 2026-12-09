# 设计：dividend 分析执行通道开关

技术设计，对应 `prd.md` 的 R1–R4。R5 为人工步骤。

## 1. 总览

```
dividend 前端（任务队列面板：通道开关）
   │ PUT /api/dividend/analysis-executor
dividend 后端
   ├─ executor=hermes ──► Hermes Runs API（现状不变）
   └─ executor=queue ───► task-web 服务间 API（Bearer）
                             │ worker_queue（逐条 prompt）
                          52 worker claim → 执行 → result
                             │ runs.output
dividend 后端轮询 ◄─────────┘ → 现有解析/契约校验 → 落盘
```

## 2. task-web 侧

### 2.1 数据（`src/db.py`，沿用启动时 `PRAGMA table_info` + `ALTER TABLE` 的增量迁移）

`worker_queue` 新增列：

| 列 | 类型 | 说明 |
|---|---|---|
| `prompt` | TEXT NULL | 逐条 prompt；NULL = 用登记任务的 prompt |
| `source` | TEXT NULL | 调用方标识，如 `dividend`；NULL = 登记任务/转投 |
| `external_id` | TEXT NULL | 调用方条目 id，用于互斥与对账 |
| `label` | TEXT NULL | 页面展示用，如 `600900 长江电力·评级` |

互斥口径（`enqueue_*` 与新入队函数共用）：`source IS NULL` 时沿用「同 task_id 只允许一条排队中」；`source` 非空时按 `(source, external_id)` 判重。

### 2.2 `queue.claim()`

返回体增加 `source` / `external_id`，`prompt` 改为 `row.prompt or task.prompt`。deadline 仍按登记任务 timeout 计算。

### 2.3 `queue.complete()`

`source` 非空 → 跳过 `_run_deliver_and_record`，其余（写 `runs.output`、存产物、删队列行、写日志）不变。结果查询读 `runs` 表，队列行删除不影响。

### 2.4 服务间 API（新文件 `src/api/queue_service.py`）

鉴权：`Authorization: Bearer <TASK_WEB_ENQUEUE_TOKEN>`，未配置 = 503（与 worker API 同模式）。

| 方法 | 路径 | 入 | 出 |
|---|---|---|---|
| POST | `/api/queue/enqueue` | `{task_id, prompt, source, external_id, label}` | `{run_id}`；重复 409 |
| GET | `/api/queue/runs/{run_id}` | — | `{status, output, error, started_at, finished_at, source, external_id}` |
| POST | `/api/queue/runs/{run_id}/cancel` | — | `{ok, status}` |

约束：`task_id` 必须是已登记任务；`prompt` 非空且长度上限 200k 字符；`source`/`external_id` 只允许安全字符。取消语义：未被领取 → run 置 cancelled、删队列行；已领取 → 置为 abandoned 标记，52 回传时拒绝写入（复用 `abandon` 现有口径）。

### 2.5 登记（`tasks.yaml`）

```yaml
- id: dividend-quality-rating
  name: 股票基本面评级（dividend 投递）
  group: ai
  engine: docker
  image: hermes-trigger:latest
  command: python hermes_trigger.py
  skills: [basic-quality-rating]
  timeout: 1800
  # 无 cron / deliver / fallback：仅作为 52 队列的登记壳，prompt 由 dividend 逐次携带
- id: dividend-valuation
  …（同上，skills: [stock-four-level-valuation]，timeout: 3600）
```

`sync_registry` 对无 cron 的任务已是「导入且默认禁用」，无需改。

### 2.6 `/worker52` 页面

队列区/历史区条目增加来源徽章与 `label`；统计条增加「外部任务」计数。

## 3. dividend 后端

### 3.1 通道设置（新 `services/executor_settings.py`）

- 文件：数据目录 `analysis_executor.json`，内容 `{"executor": "hermes" | "queue", "updated_at": ...}`，`atomic_write`。
- API：`GET /api/dividend/analysis-executor` → `{executor, queue_available, queue_unavailable_reason}`；`PUT` 同路径。
- 可用性：`TASK_WEB_QUEUE_BASE_URL` 与 `TASK_WEB_QUEUE_TOKEN` 齐全才可用。

### 3.2 队列客户端（新 `services/taskweb_queue_client.py`）

`enqueue / get_run / cancel` 三个函数，错误统一抛 `TaskQueueError`；网络错误不重试入队（避免重复），查询可重试。

### 3.3 通道分支（`QualityService` / `ValuationService`）

- 条目受理时新增 `executor` 快照字段。
- `executor=queue` 的条目：受理后立刻入队，记录 `taskweb_run_id`；**不申请** `HermesLimiter` 名额；state 置 `queued`。
- 调度循环每次 tick 对这些条目批量查状态并映射：

| task-web | dividend 条目 |
|---|---|
| queued | queued（排队中 · 52 队列） |
| running | running（52 执行中） |
| success | 走 `_accept_output(output, …)` → completed / failed（校验不过） |
| failed / 超时清扫 | failed，error 取 task-web 侧原因 |
| cancelled / abandoned | cancelled |

- 取消：`cancel_item` 对 queue 条目调 `cancel`，未领取即取消成功；已领取则置 `cancelling`，等终态。
- 调序：queue 条目直接跳过（前端同时禁用按钮）。
- 重启：`main.py` 启动时读运行台账，对上次未终态的 queue 条目调 `cancel`（best effort），条目按现有语义 interrupted。
- 版本门禁失败文案追加提示：「52 侧 skill 版本需与 NAS 一致（当前要求 x.y.z）」。

### 3.4 会话下载

`/quality/runs/{id}/session`、`/valuation/runs/{id}/session`：台账里该 run 的 executor 为 queue 时，返回 `{source: "task-web", run_id, output, log_tail}`；前端下载文件名后缀区分。

### 3.5 环境变量

| 变量 | 说明 |
|---|---|
| `TASK_WEB_QUEUE_BASE_URL` | 如 `http://task-web-backend:8101`（容器内直连，绕开 nginx basic auth，同日检任务做法） |
| `TASK_WEB_QUEUE_TOKEN` | 与 task-web 的 `TASK_WEB_ENQUEUE_TOKEN` 相同 |

## 4. dividend 前端

- `TaskQueuePanel`：标题右侧两段切换控件；不可用态禁用 + 悬停说明；切换后即时刷新两类队列快照。
- 行：通道徽章（Hermes / 52）；状态文案按 3.3 映射。
- 类型与 API：`lib/types.ts` 增 `AnalysisExecutor`；`lib/api` 增 `executorApi`。
- 下载会话记录按钮文案在 queue 通道下改为「下载执行记录」。

## 5. 测试

- task-web：迁移增量、入队校验、逐条 prompt claim、外部互斥、外部回传不 deliver、结果查询、取消两态、未配置 token 503；现有登记任务测试不变。
- dividend 后端：设置持久化与不可用拒绝、条目通道快照、queue 分支状态映射（以假客户端注入）、取消与重启取消、会话下载分支；现有 Hermes 路径测试不变。
- 前端：lint / tsc；e2e 两条（切换持久化、队列通道条目状态展示）。

## 6. 上线顺序

1. 52：同步两个 skill，核对版本号与 Python 版本。
2. task-web：部署（迁移自动执行）、配置 `TASK_WEB_ENQUEUE_TOKEN`、确认两条模板任务入库。
3. dividend：部署并配置两个环境变量；开关默认 Hermes，回归一只股票确认无变化。
4. 切到 52 队列：评级 → 估值各跑一只，核对落盘与报告页。
5. 切回 Hermes，确认已入队条目仍完成。

## 7. 工作量粗估

task-web 约 1 天；dividend 后端约 1 天；前端约 0.5 天；52 同步与联调约 0.5 天。
