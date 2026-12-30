# xinjia-inbox（「信夹」NAS 消息后端）

独立 Go 单实例服务，承接 Android「信夹」App 的消息收件箱：内网写入 + 手机增量拉取 + 7 天留存 + 固定信号 ntfy 唤醒。纯 Go 实现（`net/http` + `slog` + `modernc.org/sqlite`，`CGO_ENABLED=0` 零 CGO），唯一第三方依赖为纯 Go SQLite 驱动。

设计正本：`docs/superpowers/specs/2026-12-30-xinjia-backend-and-taskweb-design.md`。

## 架构与核心规则

- **独立服务**：与 `backend/clipboard-sync` 同域挂载 `/api/v1/messages`（Nginx 反代），不耦合进 task-web 调度器。
- **幂等写入**：`POST /api/v1/messages` 按 `dedupe_key` 幂等去重（7 天窗口）；首次写入 `201` 并异步触发一次 ntfy 合并唤醒，去重命中 `200 duplicate` 不重写、不续期、不重复唤醒；无 `dedupe_key` 不去重。
- **7 天留存**：`GET` 读取瞬间过滤 `created_at_ms >= now - RETENTION_TTL`；写入前清理已过期同 `dedupe_key` 记录（过期先删旧行再写入）；后台每 10 分钟 `DELETE` 过期消息，有删除时执行 `PRAGMA wal_checkpoint(TRUNCATE)`，服务停机时协程退出。
- **游标语义**：`since={instance_id}:{seq}` 单调游标按 `seq ASC` 升序返回；`instance_id` 在首次启动生成（`inst_` + 8 字节 hex）存于 `meta` 表，库重建后自动重新生成，旧游标不匹配时自动降级为最近 7 天全量拉取，防止手机端游标卡死。
- **提醒与正文分离**：ntfy 仅接收固定纯文本 `message_available`（不含标题、摘要、正文或令牌），沿用 clipboard-sync 的单槽合并 + 3 秒超时 + `2s/5s/15s`（尊重 `Retry-After`）重试模型；所有新写入消息（含 `silent`）均触发合并唤醒。
- **零泄露日志**：`slog` 输出方法、路由、状态码、耗时与通知失败类别；严禁记录消息内容、Bearer 令牌与 ntfy 主题（配置 `LogValue` 对 `WRITE_TOKEN` / `PHONE_TOKEN` / `NTFY_TOKEN` / `NTFY_TOPIC` 一律脱敏）。
- **鉴权**：`POST` 校验 `WRITE_TOKEN`、`GET` 校验 `PHONE_TOKEN`，均 `subtle.ConstantTimeCompare` 恒定时间比较；两令牌必填、各 ≥43 字符且互不相同，启动时校验并给出明确错误。写入仅内网可达（Nginx `limit_except GET { deny all; }` 硬隔离公网写入）。
- **限流**：`internal/ratelimit` 对 write / phone 两类令牌分别令牌桶限流（write 1 rps / 突发 20，phone 5 rps / 突发 60），429 携带 `Retry-After`。

## 目录结构

```text
backend/xinjia-inbox/
├── cmd/xinjia-inbox/         # serve（优雅停机）+ healthcheck 内建探活子命令
├── internal/
│   ├── config/               # 环境变量解析、强令牌长度校验（>=43 字符）、脱敏 LogValue
│   ├── store/                # modernc.org/sqlite 存储、instance_id、幂等写入、游标查询与 7 天清理
│   ├── ntfy/                 # 异步单槽合并唤醒器（固定 message_available，超时重试）
│   ├── ratelimit/            # 每令牌（write/phone）令牌桶限流器
│   └── httpapi/              # net/http 路由、Bearer 认证、严格 JSON/UTF-8 校验
├── deploy/
│   └── nginx-xinjia.conf.example
├── Dockerfile                # 多阶段构建（CGO_ENABLED=0，非 root 10001，支持 amd64/arm64）
├── docker-compose.yml        # 单副本部署模板（挂载 ./data:/data，接入 nginx_nginx-bridge）
└── .env.example              # 配置模板（占位符）
```

## HTTP 接口

所有业务响应均带 `Cache-Control: no-store` 与 `Content-Type: application/json; charset=utf-8`，时间字段为 RFC 3339 UTC。

| 方法与路径 | 鉴权 | 说明 | 正常响应 |
| --- | --- | --- | --- |
| `POST /api/v1/messages` | `WRITE_TOKEN`（仅内网） | 请求体 ≤64 KiB、严格 UTF-8、拒绝未知字段；字段校验见设计文档 3.3 | 首次 `201`（created），7 天内同 `dedupe_key` `200`（duplicate） |
| `GET /api/v1/messages` | `PHONE_TOKEN` | `since={instance_id}:{seq}` 增量拉取；`limit` 默认 50 上限 100 | `200` `{"cursor","has_more","messages":[...]}`（不含 dedupe_key） |
| `GET /health` | 无（仅容器/内网） | 检查 SQLite 连通性，不依赖 ntfy | `200` `{"status":"ok"}` |

> `/health` 成功请求不写应用访问日志（降噪，与 clipboard-sync 同款）；排查连通性时勿把「无日志」误判为「未到达」，以响应状态码为准。

## 配置项

详见 `.env.example`。生成强随机令牌（至少 32 字节随机数据编码，≥43 字符）：

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LISTEN_ADDR` | `:8081` | 监听地址 |
| `DB_PATH` | `/data/xinjia.db` | SQLite 数据库文件路径 |
| `RETENTION_TTL` | `168h`（7 天） | 消息留存时长 |
| `MAX_BODY_BYTES` | `16384` | 单条 `body` UTF-8 字节上限 |
| `WRITE_TOKEN` | 必填 | 内网写入 Bearer 令牌（≥43 字符，且不得与 `PHONE_TOKEN` 相同） |
| `PHONE_TOKEN` | 必填 | 手机拉取 Bearer 令牌（≥43 字符，可与 clipboard-sync 复用同值） |
| `RETENTION_INTERVAL` | `10m` | 后台清理协程间隔 |
| `NTFY_ENABLED` | `false` | 是否开启 ntfy 异步唤醒 |
| `NTFY_BASE_URL` | 启用时必填 | 自建 ntfy 地址（不可内嵌凭据） |
| `NTFY_TOPIC` | 启用时必填 | 消息通知主题（与剪贴板主题隔离） |
| `NTFY_TOKEN` | 启用时必填 | 仅具该主题 `write-only` 权限的 ntfy 令牌 |
| `SHUTDOWN_TIMEOUT` | `5s` | 优雅停机超时 |

## 本地开发与测试

```powershell
# Windows（PowerShell）
cd backend\xinjia-inbox
$env:CGO_ENABLED = '0'
go vet ./...
go test ./...
go build ./...   # 仅验证编译，产物不入库

# Linux / macOS
CGO_ENABLED=0 go vet ./... && CGO_ENABLED=0 go test ./...
```

单元测试全部使用 `httptest` 假 ntfy 服务与临时 SQLite 文件，无任何真实网络调用。

### 本地冒烟（模拟双客户端）

```powershell
$env:WRITE_TOKEN = 'w' + ('0'*64)
$env:PHONE_TOKEN = 'p' + ('0'*64)
$env:LISTEN_ADDR = '127.0.0.1:8081'
$env:DB_PATH = "$PWD\data\smoke.db"
go run ./cmd/xinjia-inbox serve
```

```bash
# 探活
curl -s http://127.0.0.1:8081/health

# 写入（首次 201）
curl -s -i -X POST http://127.0.0.1:8081/api/v1/messages \
  -H "Authorization: Bearer $WRITE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"channel":"投资","title":"今日 A 股新股：沪市 1 只","summary":"787xxx 某科技","body":"**某科技（787xxx）** 发行价 28.40 元","source":"a-stock-push","dedupe_key":"a-stock-push:2026-12-30"}'

# 同 dedupe_key 重复写入（200 duplicate，不重复唤醒）
# 增量拉取（cursor 由上一步响应或首次拉取获得）
curl -s "http://127.0.0.1:8081/api/v1/messages?limit=50" -H "Authorization: Bearer $PHONE_TOKEN"
```

## NAS Docker 部署与运维

1. 复制 `.env.example` 为 `.env`，生成独立随机的 `WRITE_TOKEN` 与 `PHONE_TOKEN`，将 `.env` 权限收紧为 `chmod 600 .env`。切勿原样保留 `REPLACE_WITH_*` 占位令牌：服务启动校验会直接拒绝包含 `REPLACE_WITH` 前缀的令牌并给出明确错误（占位值恰好满足长度校验，漏改会以公开已知令牌暴露接口）。
2. 首次部署创建数据目录并授权给容器用户 10001：

   ```bash
   mkdir -p data && chown -R 10001:10001 data
   ```

3. 确认目标架构（默认 `TARGETARCH=amd64`，ARM64 NAS 构建时传 `--build-arg TARGETARCH=arm64`），单副本启动：

   ```bash
   docker compose up -d --build
   docker compose ps        # 健康检查应通过（内建 healthcheck 子命令）
   docker compose logs --tail 50
   ```

4. 反代接入参考 `deploy/nginx-xinjia.conf.example`：在现有 HTTPS `server {}` 内追加 `GET /api/v1/messages` 精确路径；`limit_except GET { deny all; }` 硬隔离公网写入；`/health` 不对外反代。
5. ntfy 访问控制建议：自建 ntfy 设置 `auth-default-access: "deny-all"`，为 NAS 创建仅可 `write-only` `NTFY_TOPIC` 的发布令牌；手机端「信夹」使用独立的只读订阅令牌（与剪贴板主题隔离）。
6. 内网冒烟（写入/去重/7 天过滤在部署后执行，见设计文档 5.2 阶段 1 验收）；验证应用日志、反代日志与 ntfy 通知中均不包含消息内容与凭据。

## 安全边界

- `POST /api/v1/messages` 绝不对外反代（Nginx `limit_except` + 仅接入内网 `nginx_nginx-bridge`）。
- 日志零泄露：应用与 Nginx 日志均不得出现消息内容、Bearer 令牌与 ntfy 主题。
- 令牌轮换：某令牌泄漏时轮换对应环境变量并重启容器；SQLite 数据文件不受令牌轮换影响。
