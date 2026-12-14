# clipboard-sync（NFC 剪贴板同步 NAS 服务）

单实例 Go 标准库中转服务（零第三方依赖），用于在一台手机与一台 Windows 电脑之间双向同步 UTF-8 纯文本剪贴板。

## 架构与核心规则

- **双向独立收件箱**：内存中按接收方（`phone` / `windows`）各维护 1 条最新有效消息，两端同时发送互不覆盖。
- **身份推导方向**：`Authorization: Bearer <token>` 决定发送方，服务端自动投递至另一端；拒绝客户端指定设备、目标或时间字段。
- **128 位随机消息 ID + 原子 ACK**：仅当调用方收件箱当前 ID 与路径 `{id}` 一致时才删除；不存在、已过期、已被覆盖或重复 ACK 均返回 `204`。
- **300 秒过期 + 10 秒清理**：读取瞬间过滤过期消息（到期瞬间即返回 `204`），拉取不续期；后台每 10 秒释放过期引用。
- **10 分钟幂等去重**：按发送设备 + `request_id` 保存首次响应元数据 10 分钟（每端上限 512 条，超限淘汰最早记录）。命中时返回 `200` 与原元数据，不重投、不续期、不重复发 ntfy。
- **异步 ntfy 通知**：仅在手机收件箱发生新写入时异步发布固定文本 `clipboard_available`（不含正文、令牌或链接）。同一时刻最多保留 1 个待发提示并自动合并；单次超时 3 秒，按 `2s / 5s / 15s`（尊重 `Retry-After`）重试，重试前复检消息是否仍有效且未被替换。
- **零泄露日志**：使用 `slog` 输出状态码、路由名、设备名、耗时和通知失败类别，禁止记录剪贴板正文、Bearer 令牌与完整通知请求；自动静默 `GET /api/v1/clipboard/latest` 的 `204` 空轮询与 `/health` 的 `200` 探活日志。

## 目录结构

```text
backend/clipboard-sync/
├── cmd/clipboard-sync/       # serve（优雅停机）+ healthcheck 内建探活子命令
├── internal/
│   ├── config/               # 环境变量解析与严格启动校验（令牌脱敏 LogValue）
│   ├── mailbox/              # 互斥锁保护的内存信箱、128 位 ID、TTL 与去重缓存
│   ├── ntfy/                 # 异步合并通知器、超时重试与有效性复检
│   ├── ratelimit/            # 每设备令牌桶限流器（429 + Retry-After）
│   └── httpapi/              # net/http 路由、Bearer 认证、严格 JSON/UTF-8 校验
├── deploy/
│   └── nginx-clipboard.conf.example
├── Dockerfile                # 多阶段构建（FROM scratch + CA 证书，非 root 10001）
├── docker-compose.yml        # 单副本部署模板（read_only + healthcheck）
└── .env.example              # 配置模板（占位符）
```

## HTTP 接口

所有业务响应均带 `Cache-Control: no-store`，有正文时返回 `application/json; charset=utf-8`，时间为 RFC 3339 UTC。

| 方法与路径 | 鉴权 | 说明 | 正常响应 |
| --- | --- | --- | --- |
| `POST /api/v1/clipboard` | Bearer（手机或电脑） | 请求体 `{"request_id":"...","text":"..."}`，最大文本 262144 UTF-8 字节，整个请求体上限 2 MiB | 首次 `201`，去重命中 `200` |
| `GET /api/v1/clipboard/latest` | Bearer | 读取本机收件箱当前有效消息（不删除、不续期） | 有消息 `200`，无有效消息 `204` |
| `POST /api/v1/clipboard/{id}/ack` | Bearer | 确认并按 ID 精确删除本机收件箱消息（无请求体） | `204` |
| `GET /health` | 无（仅容器/内网） | 探活接口，不依赖 ntfy | `200` `{"status":"ok"}` |

## 配置项

详见 `.env.example`。生成强随机令牌（至少 32 字节随机数据编码，>= 43 字符）：

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LISTEN_ADDR` | `:8080` | 监听地址 |
| `PHONE_TOKEN` | 必填 | 手机端 Bearer 令牌（>= 43 字符，且不得与 `WINDOWS_TOKEN` 相同） |
| `WINDOWS_TOKEN` | 必填 | Windows 端 Bearer 令牌（>= 43 字符） |
| `MESSAGE_TTL` | `5m` | 消息有效期 |
| `MAX_TEXT_BYTES` | `262144` | 单条文本 UTF-8 字节上限 |
| `NTFY_ENABLED` | `false` | 是否开启 ntfy 异步通知 |
| `NTFY_BASE_URL` | 启用时必填 | ntfy 服务地址（`http://` 或 `https://`，不可内嵌凭据） |
| `NTFY_TOPIC` | 启用时必填 | 专用通知主题（`[A-Za-z0-9_-]{1,64}`） |
| `NTFY_TOKEN` | 启用时必填 | 仅具该主题发布权限的 ntfy 令牌 |

## 本地开发与测试

```bash
cd backend/clipboard-sync

# 单元测试与静态检查
go test ./...
go vet ./...

# 支持 CGO/竞态检测的平台（如 Linux / 配有 gcc 的环境）
go test -race ./...
```

### 本地双模拟客户端快速联调

```bash
export PHONE_TOKEN="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
export WINDOWS_TOKEN="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
export LISTEN_ADDR="127.0.0.1:8080"
go run ./cmd/clipboard-sync serve
```

在另一终端执行双向烟雾验证（注意避免把真实敏感文本写入 shell history）：

```bash
# 1. 探活
curl -s http://127.0.0.1:8080/health

# 2. 手机发送 -> Windows 拉取并确认
curl -s -i -X POST http://127.0.0.1:8080/api/v1/clipboard \
  -H "Authorization: Bearer $PHONE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"request_id":"smoke-phone-1","text":"第一行\nhttps://example.com/"}'

curl -s -i http://127.0.0.1:8080/api/v1/clipboard/latest \
  -H "Authorization: Bearer $WINDOWS_TOKEN"

# 替换 <ID> 为上一步返回的 32 位十六进制 id
curl -s -i -X POST http://127.0.0.1:8080/api/v1/clipboard/<ID>/ack \
  -H "Authorization: Bearer $WINDOWS_TOKEN"
```

## NAS Docker 部署与运维

1. 复制 `.env.example` 为 `.env`，生成独立随机的 `PHONE_TOKEN` 与 `WINDOWS_TOKEN`，将 `.env` 权限收紧为 `chmod 600 .env`。
2. 确认目标架构（默认 `TARGETARCH=amd64`，ARM64 NAS 构建时传 `--build-arg TARGETARCH=arm64`）。
3. 启动单副本容器并确认健康检查通过：

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail 50
```

4. 反代接入参考 `deploy/nginx-clipboard.conf.example`：
   - 仅对外暴露 `/api/v1/clipboard`、`/api/v1/clipboard/latest`、`/api/v1/clipboard/{id}/ack`，不暴露 `/health`。
   - 关闭业务缓存与请求体落盘（`proxy_request_buffering off`），同步限制 `client_max_body_size 2m`。
   - 使用固定测试字符串验证应用日志、反代日志和 ntfy 通知中均不包含正文与凭据。
5. ntfy 访问控制建议：自建 ntfy 设置 `auth-default-access: "deny-all"`，为 NAS 创建仅可 `write-only` 该主题的发布令牌，为手机创建仅可 `read-only` 该主题的订阅令牌。
6. 令牌轮换与重启影响：某设备丢失时仅轮换对应 `PHONE_TOKEN` 或 `WINDOWS_TOKEN` 并重启容器；重启会清空全部内存收件箱、去重缓存与待发通知。
