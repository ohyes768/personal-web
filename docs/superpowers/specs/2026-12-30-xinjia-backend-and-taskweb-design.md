# 「信夹」NAS 消息后端与 `task-web` 投递接入设计规范

日期：2026-12-30  
适用目录：`backend/xinjia-inbox`（新建）、`backend/task-web`、试点业务脚本（`stock-info-dingding`）  
配套文档：[2026-12-30-xinjia-android-app-design.md](file:///F:/personal-projects/personal-web/docs/superpowers/specs/2026-12-30-xinjia-android-app-design.md)  
状态：端到端设计定稿（待拆解实现计划并推进最小试点）

---

## 1. 架构目标与核心决策

为承接 [2026-12-30-xinjia-android-app-design.md](file:///F:/personal-projects/personal-web/docs/superpowers/specs/2026-12-30-xinjia-android-app-design.md) 中反推的最小后端契约，同时保持现有 NAS 服务的安全边界清晰，本次端到端后端架构确定以下五项原则：

1. **独立 Go 消息服务（`backend/xinjia-inbox`）**：
   - 不改动现有纯内存、`read_only: true`、5 分钟零落盘的 `backend/clipboard-sync`；
   - 不把个人收件箱耦合进 `backend/task-web` 调度器，避免调度器重启或维护影响手机拉取历史消息；
   - 采用 Go + 纯 Go SQLite（`modernc.org/sqlite`，零 CGO）单容器实现，通过 Nginx 与 `clipboard-sync` 同域挂载 `/api/v1/messages`，手机端无需新增服务器地址。
2. **投递入口全面收口至 `task-web`**：
   - 全部业务任务收敛至 `task-web` 内置 `deliver: kind: xinjia`（旧模式脚本统一改造为纯计算 + 落盘产物，不再持有推送密钥或挂载外发脚本）。
   - `runs.delivery_status` 完整覆盖每次运行的投递终态（`sent / duplicate / unknown / failed / skipped`）。
3. **提醒与正文分离（零泄露原则）**：
   - 自建 `ntfy` 仅接收固定空壳唤醒信号 `message_available`，严禁出现标题、摘要、正文或任何 Token。
   - 服务端与 Nginx 日志严禁记录消息内容、Bearer Token 与 ntfy 主题名。
4. **分类与提醒强度正交**：
   - 服务端不维护固定频道白名单、不单列「告警」概念；`channel` 为业务展示分类名（支持中文短词），`priority` 控制提醒方式（`urgent` / `normal` / `silent`）。
5. **最小试点优先、暂不引入飞书兜底**：
   - 首批仅试点改造 `a-stock-push`（A股新股）与 `hk-stock-push`（港股新股），直接切换为仅推「信夹」（避免双份打扰）；
   - `xinjia-inbox` 保持纯粹，不内置飞书兜底，待完成 24 小时 HyperOS 息屏真机实测后再批量迁移其余任务并按实测决定是否需要额外兜底。

---

## 2. 端到端链路总览

```text
[stock-info:latest: a_stock_push.py / hk_stock_push.py]
    └─ 有新股时落盘 ≤200 字短通知（.json sidecar）；无新股不落盘（零推送密钥）
          │ (run status == success)
          ▼
[backend/task-web: executor.py / queue.py → notify.py (deliver: kind: xinjia)]
    └─ 读取产物（require_file=true，无文件记 skipped）
    └─ Docker 内网 POST http://xinjia-inbox:8081/api/v1/messages (Bearer WRITE_TOKEN)
          │ (nginx_nginx-bridge)
          ▼
[backend/xinjia-inbox (Go + modernc.org/sqlite, 7 天留存)]
    ├─ 按 dedupe_key 幂等写入 SQLite；后台定期清理超 7 天消息
    └─ 仅新消息触发异步合并通知 → 自建 ntfy ({NTFY_TOPIC}, 载荷固定 "message_available")
          │
          ▼
[Android「信夹」App]
    └─ 单连接双主题监听到 notifyTopic → HTTPS GET https://<domain>/api/v1/messages?since=<cursor>&limit=50
       （经 Nginx 同域反代至 xinjia-inbox，Bearer PHONE_TOKEN 鉴权）
    └─ 本地 SQLite 落库 → 按 priority 震动/亮屏提醒 → 点击直达详情
```

---

## 3. 独立 Go 服务设计：`backend/xinjia-inbox`

### 3.1 目录与工程规范

沿用 `backend/clipboard-sync` 的极简 Go 工程结构（`net/http`、`slog`、`subtle.ConstantTimeCompare`、优雅停机、内建 `healthcheck` 子命令）：

```text
backend/xinjia-inbox/
├── cmd/xinjia-inbox/         # serve（优雅停机）+ healthcheck 内建探活子命令
├── internal/
│   ├── config/               # 环境变量解析、强令牌长度校验（>=43 字符）、脱敏 LogValue
│   ├── store/                # modernc.org/sqlite 存储、instance_id、幂等写入、游标查询与 7 天清理
│   ├── ntfy/                 # 复用 clipboard-sync 同款异步单槽合并 + 超时重试通知器
│   ├── ratelimit/            # 每令牌（write/phone）令牌桶限流器
│   └── httpapi/              # net/http 路由、Bearer 认证、严格 JSON/UTF-8 校验
├── deploy/
│   └── nginx-xinjia.conf.example
├── Dockerfile                # 多阶段构建（CGO_ENABLED=0，非 root 10001，支持 amd64/arm64）
├── docker-compose.yml        # 单副本部署模板（挂载 ./data:/data，接入 nginx_nginx-bridge）
└── .env.example
```

> **构建说明**：使用纯 Go SQLite 驱动 `modernc.org/sqlite`，保持 `CGO_ENABLED=0`，无需在交叉构建镜像中引入 gcc/musl 工具链。数据目录挂载 `./data:/data`（权限归属 10001），运行内存上限建议 `64m~128m`。

### 3.2 SQLite 数据模型与 7 天自动清理

初始化开启：`PRAGMA journal_mode=WAL;`、`PRAGMA busy_timeout=5000;`、`PRAGMA synchronous=NORMAL;`。

1. **`meta` 表**：
   ```sql
   CREATE TABLE IF NOT EXISTS meta (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
   ```
   - 首次初始化生成随机 `instance_id`（如 8 字节 hex `inst_9f2a1c4b`）。当 SQLite 文件被手动清空重建时，`instance_id` 会随之变化，拉取接口检测到旧游标前缀不匹配会自动回退为拉取最近 7 天全量消息，防止手机端游标卡死。

2. **`messages` 表**：
   ```sql
   CREATE TABLE IF NOT EXISTS messages (
     seq           INTEGER PRIMARY KEY AUTOINCREMENT,
     id            TEXT    NOT NULL UNIQUE,
     dedupe_key    TEXT    UNIQUE,
     channel       TEXT    NOT NULL,
     priority      TEXT    NOT NULL,
     sensitive     INTEGER NOT NULL DEFAULT 0,
     title         TEXT    NOT NULL,
     summary       TEXT    NOT NULL DEFAULT '',
     body          TEXT    NOT NULL,
     source        TEXT    NOT NULL DEFAULT '',
     created_at_ms INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_messages_created_at_ms ON messages(created_at_ms);
   ```

3. **过期与清理策略**：
   - **读取瞬间过滤**：`GET /api/v1/messages` 始终附加 `WHERE created_at_ms >= ?`（`now - retention`，默认 7 天），过期消息立即可见性失效。
   - **幂等窗口**：写入前先清理已过期的同 `dedupe_key` 记录（或在 `dedupe_key` 冲突时检查其是否已超过 7 天；若未过期返回 `duplicate`，若已过期先删旧行再写入新消息）。
   - **后台清理协程**：每 10 分钟执行一次 `DELETE FROM messages WHERE created_at_ms < ?`，并在有删除时执行 `PRAGMA wal_checkpoint(TRUNCATE)` 避免 WAL 文件膨胀。

### 3.3 HTTP 接口契约

所有业务响应均带 `Cache-Control: no-store`、`Content-Type: application/json; charset=utf-8`，时间字段均为 RFC 3339 UTC。

#### 1) 内网写入：`POST /api/v1/messages`（绝不对外反代）

- **鉴权**：`Authorization: Bearer {WRITE_TOKEN}`
- **请求体上限**：64 KiB（严格 UTF-8 校验，拒绝未知字段）
- **请求示例**：
  ```json
  {
    "channel": "投资",
    "priority": "normal",
    "sensitive": false,
    "title": "今日 A 股新股：沪市 1 只",
    "summary": "787xxx 某科技 · 发行价 28.40 元 · 15:00 前申购",
    "body": "**某科技（787xxx）**\n- 发行价：28.40 元\n- 申购上限：5,000 股\n- 截止：今日 15:00",
    "source": "a-stock-push",
    "dedupe_key": "a-stock-push:2026-12-30"
  }
  ```
- **字段校验**：
  - `channel`：必填，去除首尾空白后 1~16 个 Unicode 字符（禁止控制字符/换行）；
  - `priority`：可选，默认 `normal`，仅允许 `urgent` | `normal` | `silent`；
  - `sensitive`：可选，默认 `false`；
  - `title`：必填，1~120 字符；
  - `summary`：可选，上限 240 字符（可留空由客户端兜底生成）；
  - `body`：必填，UTF-8 字节上限 `16384`（16 KiB，业务推荐 ≤200 字）；
  - `source`：可选，上限 64 字符；
  - `dedupe_key`：可选，上限 128 字符。
- **响应**：
  - 首次写入成功：`201 Created`
    ```json
    {
      "status": "created",
      "id": "msg_9f3c...",
      "seq": 42,
      "created_at": "2026-12-30T01:10:02Z"
    }
    ```
    并异步触发一次 `ntfy` 合并唤醒。
  - 7 天内命中同 `dedupe_key`：`200 OK`
    ```json
    {
      "status": "duplicate",
      "id": "msg_9f3c...",
      "seq": 42,
      "created_at": "2026-12-30T01:10:02Z"
    }
    ```
    **不**重写入库、**不**续期、**不**重复发 `ntfy`。

#### 2) 手机增量拉取：`GET /api/v1/messages`（经 Nginx 同域对外反代）

- **鉴权**：`Authorization: Bearer {PHONE_TOKEN}`（NAS 部署时可与 `clipboard-sync` 的 `PHONE_TOKEN` 配置同一随机值，实现手机端单令牌零新增配置项；亦可随时独立拆分）。
- **查询参数**：
  - `since`：可选不透明游标 `{instance_id}:{seq}`（例如 `inst_9f2a1c4b:42`）。留空或 `instance_id` 不匹配时视为从 0 开始拉取最近 7 天消息；
  - `limit`：可选正整数，默认 `50`，上限 `100`。
- **响应 `200 OK`**（按 `seq ASC` 升序返回，确保客户端分页拉取不丢消息）：
  ```json
  {
    "cursor": "inst_9f2a1c4b:42",
    "has_more": false,
    "messages": [
      {
        "id": "msg_9f3c...",
        "channel": "投资",
        "priority": "normal",
        "sensitive": false,
        "title": "今日 A 股新股：沪市 1 只",
        "summary": "787xxx 某科技 · 发行价 28.40 元 · 15:00 前申购",
        "body": "**某科技（787xxx）**\n- 发行价：28.40 元\n- 申购上限：5,000 股\n- 截止：今日 15:00",
        "source": "a-stock-push",
        "created_at": "2026-12-30T01:10:02Z"
      }
    ]
  }
  ```
  - 无新消息时返回 `200 OK`、`messages: []`、`has_more: false`，`cursor` 保持当前有效游标（若库空则为 `""`）。

#### 3) 探活：`GET /health`（仅容器/内网）

- 返回 `200 OK` `{"status":"ok"}`，检查 SQLite 连通性，不依赖 `ntfy`。

### 3.4 异步 `ntfy` 唤醒器与配置项

- 直接沿用 `clipboard-sync/internal/ntfy` 的单槽合并 + 超时 3 秒 + `2s / 5s / 15s`（尊重 `Retry-After`）重试模型。
- 目标主题为独立的 `NTFY_TOPIC`（与手机端 `notifyTopic` 对应），`NTFY_TOKEN` 仅具该主题 `write-only` 权限，发布正文固定为纯文本 `message_available`。
- 所有新写入消息（包括 `silent`）均触发合并唤醒，保证手机端本地未读数实时同步；由 Android 客户端依据 `priority` 决定是否响铃/震动/亮屏（`silent` 仅静默落库）。

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LISTEN_ADDR` | `:8081` | 监听地址 |
| `DB_PATH` | `/data/xinjia.db` | SQLite 数据库文件路径 |
| `RETENTION_TTL` | `168h`（7 天） | 服务端消息留存时长 |
| `MAX_BODY_BYTES` | `16384` | 单条 `body` UTF-8 字节上限 |
| `WRITE_TOKEN` | 必填 | 内网写入 Bearer 令牌（>= 43 字符，且不得与 `PHONE_TOKEN` 相同） |
| `PHONE_TOKEN` | 必填 | 手机拉取 Bearer 令牌（>= 43 字符，可与 `clipboard-sync` 复用同值） |
| `NTFY_ENABLED` | `false` | 是否开启 ntfy 异步唤醒 |
| `NTFY_BASE_URL` | 启用时必填 | 自建 ntfy 地址（不可内嵌凭据） |
| `NTFY_TOPIC` | 启用时必填 | 消息通知主题（与剪贴板主题隔离） |
| `NTFY_TOKEN` | 启用时必填 | 仅具该主题 `write-only` 权限的 ntfy 令牌 |

### 3.5 Nginx 同域反代安全边界

在现有 `clipboard-sync` 所在的 HTTPS `server {}` 块内追加精确路径（与 `/api/v1/clipboard*` 并列）：

```nginx
upstream xinjia_inbox_backend {
    server xinjia-inbox:8081;
    keepalive 4;
}

location = /api/v1/messages {
    limit_except GET {
        deny all;
    }
    auth_basic off;

    proxy_buffering off;
    proxy_cache off;

    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Authorization $http_authorization;

    proxy_connect_timeout 5s;
    proxy_send_timeout 10s;
    proxy_read_timeout 10s;

    proxy_pass http://xinjia_inbox_backend;
}
```

> `limit_except GET { deny all; }` 从 Nginx 入口层硬隔离公网写入，确保公网即使拿到路径也无法调用 `POST /api/v1/messages`；`/health` 同样不对外反代。

---

## 4. `task-web` 投递接入设计（`deliver: kind: xinjia`）

### 4.1 后端全局环境变量

与钉钉按频道拆分环境变量不同，「信夹」凭证在 `task-web` 后端**全局唯一**（业务分类 `channel` 仅作展示分组，不绑定独立密钥）：

- `XINJIA_INBOX_BASE_URL`：内网地址，默认如 `http://xinjia-inbox:8081`
- `XINJIA_WRITE_TOKEN`：对应 `xinjia-inbox` 的 `WRITE_TOKEN`

### 4.2 `tasks.yaml` 声明规范与双产物协议

```yaml
deliver:
  kind: xinjia
  channel: 投资          # 必填：1~16 字符展示分类名（支持中文）
  priority: normal       # 可选：urgent | normal | silent，默认 normal
  sensitive: false       # 可选：布尔值，默认 false
  title: A股新股通知     # 可选：默认标题（可被 JSON sidecar 动态覆盖）
  payload_from_path: /workspace/stock-info-dingding/data/xinjia/a_stock_{today}.json
  require_file: true     # 可选：默认 false；true 时文件不存在直接 skipped，不回退 final_response
  dedupe_key: ""         # 可选：支持 {today} / {today_iso} 占位，缺省自动生成
```

- **产物读取与“无事不推”语义**：
  - 当 `require_file: true` 且目标文件不存在或内容为空时，直接返回 `skipped`（绝不把 `final_response` 或兜底日志误推到手机）。
  - 支持两种产物格式：
    1. **JSON sidecar（`.json`，推荐用于脚本任务）**：
       ```json
       {
         "title": "今日 A 股新股：沪市 1 只",
         "summary": "787xxx 某科技 · 发行价 28.40 元 · 15:00 前申购",
         "body": "**某科技（787xxx）**\n- 发行价：28.40 元\n- 申购上限：5,000 股\n- 截止：今日 15:00",
         "priority": "normal",
         "sensitive": false,
         "dedupe_key": "a-stock-push:2026-12-30"
       }
       ```
       - `body` 为必填非空字符串（空则视作 `skipped`）；
       - `title` / `summary` / `priority` / `sensitive` / `dedupe_key` 均为可选覆盖项，缺省回退至 `tasks.yaml` 默认值；
       - 若 sidecar 中的 `priority` 不在合法枚举内，记录告警并回退 `tasks.yaml` 配置（或 `normal`）。
    2. **纯 Markdown 文件（`.md`，适合简单文本任务）**：
       - 文件正文直接作为 `body`，其余元数据全部取 `tasks.yaml` 配置。
- **默认幂等键规则**：
  - 若 `deliver.dedupe_key` 与 sidecar `dedupe_key` 均未提供，自动生成：
    `taskweb:{task_id}:{today_iso}:{sha256(title + "\n" + body)[:12]}`
  - 兼顾“同日重试绝对去重”与“同日不同内容不误拦截”。

### 4.3 `task-web` 代码改造落点（零新增依赖）

| 文件 | 变更内容 |
| :--- | :--- |
| [registry.py](file:///F:/personal-projects/personal-web/backend/task-web/src/registry.py) | `VALID_TARGETS` 新增 `"xinjia"`；`deliver.kind` 允许 `"xinjia"`；对 `kind == "xinjia"` 使用独立的展示名校验（1~16 非空白字符，支持中文，不套用 `_SKILL_NAME_RE`）；校验 `priority`（`urgent`/`normal`/`silent`）、`sensitive`（bool）、`require_file`（bool） |
| [executor.py](file:///F:/personal-projects/personal-web/backend/task-web/src/executor.py) | `_deliver_after_success` 允许的 `kind` 白名单新增 `"xinjia"` |
| [queue.py](file:///F:/personal-projects/personal-web/backend/task-web/src/queue.py) | `_run_deliver` 与 `_run_deliver_multi` 支持 `"xinjia"`；补齐 `require_file` 严格跳过逻辑、JSON sidecar 字段解析（`title`/`summary`/`body`/`priority`/`sensitive`/`dedupe_key`）并默认透传 `source = task_id` |
| [notify.py](file:///F:/personal-projects/personal-web/backend/task-web/src/notify.py) | 新增 `push_xinjia(...)`（纯标准库 `urllib.request`，无需新增第三方包，超时 15s，不跟随重定向）；返回口径统一为 `201 → sent`、`200(duplicate) → duplicate`、超时/连接断开不确定是否落库 → `unknown`、其他 4xx/5xx/缺环境变量 → `failed` |
| `tests/test_notify_deliver.py` | 补充 `xinjia` 的注册校验（含中文 `channel`）、`require_file` 跳过、JSON sidecar 覆盖、`sent/duplicate/unknown/failed` 状态映射与 `runs.delivery_status` 单元测试 |

---

## 5. 首批最小试点方案与推进节奏

### 5.1 试点任务：`a-stock-push` & `hk-stock-push`

首批仅迁移工作日早间触发的两个新股任务，直接切换为仅推「信夹」（不再双发钉钉，避免打扰；`task-web-daily-check` 在试点期保持原 `rss-relay` 不受影响）：

| 任务 ID | 调度 | `channel` | `priority` | 产物路径（容器内 → 宿主机共享卷） |
| :--- | :--- | :--- | :--- | :--- |
| `a-stock-push` | `10 9 * * mon-fri` | `投资` | `normal` | `/workspace/stock-info-dingding/data/xinjia/a_stock_{today}.json` |
| `hk-stock-push` | `15 9 * * mon-fri` | `投资` | `normal` | `/workspace/stock-info-dingding/data/xinjia/hk_stock_{today}.json` |

- **业务脚本改造要点（`a_stock_push.py` / `hk_stock_push.py`）**：
  - 保留原有抓取与过滤逻辑；
  - 接收输出路径环境变量（如 `XINJIA_OUTPUT_PATH`），每次运行开始先清除当日旧残留文件；
  - **有新股时**：将新股核心信息（股票名/代码、发行价、申购上限/入场费、截止时间）精炼排版为 **≤200 字 Markdown**，写入 JSON sidecar（含动态 `title` 与 `summary`），不再调用 `dingtalk_push`；
  - **无新股时**：不写入文件，正常退出码 0 → `task-web` 记 `delivery_status = skipped`。
- **`tasks.yaml` 清理要点**：
  - 移除 `a-stock-push` 与 `hk-stock-push` 的 `PUSH_MODE`、`DINGTALK_PUSH_SKILL_DIR` 与 `/opt/dingtalk-push` 只读挂载；
  - `targets` 改为 `[xinjia]`，挂载 `deliver: kind: xinjia`（`require_file: true`）。

### 5.2 分阶段实施与 24h HyperOS 实测门禁

1. **阶段 1（后端闭环）**：实现并部署 `backend/xinjia-inbox` + Nginx `GET /api/v1/messages` 反代 + `task-web` `deliver: kind: xinjia`，内网 `curl` 冒烟验证写入、去重、7 天过滤与 `ntfy` 唤醒。
2. **阶段 2（Android 客户端 1.0）**：按 [2026-12-30-xinjia-android-app-design.md](file:///F:/personal-projects/personal-web/docs/superpowers/specs/2026-12-30-xinjia-android-app-design.md) 完成「信夹」客户端升级与覆盖安装。
3. **阶段 3（最小试点 + 24h 息屏实测）**：
   - 切换 `a-stock-push` 与 `hk-stock-push` 走「信夹」；
   - 在 REDMI K90 Pro Max（HyperOS：省电无限制 + 自启动 + 多任务加锁 + 通知亮屏）上执行 24 小时实测（早间新股真实到达 + 息屏 1~2 小时测试消息 + Wi-Fi/5G 切换 + 夜间息屏验证）。
4. **阶段 4（批量迁移）**：24h 实测达标后，按同样“落盘 + `deliver: kind: xinjia`”范式批量迁入 `task-web-daily-check`（`任务` / `urgent`）、`etf-rotation-push` / `fund-m120-push`（`投资` / `normal`）与 `damai-hz-push` / `damai-sz-push`（`生活` / `normal`）；若实测出现 HyperOS 深度冻结延迟，再单独评估为 `urgent` 消息增加飞书脱敏兜底。
