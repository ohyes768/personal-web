# Docker 部署文件清单

本文档列出了所有用于 NAS 部署的 Docker 相关文件。

## 核心配置文件

### 1. docker-compose.nas.yml
NAS 生产环境 Docker Compose 配置文件。
**位置**: `/docker-compose.nas.yml`

**服务定义**:
- `dividend-backend`: 股息率后端（FastAPI，端口 8092）
- `douyin-backend`: 抖音后端（端口 8093）
- …其余 11 个后端服务见 `docker-compose.nas.yml`
- 前端：12 个 app **不再有容器**（2026-11-30 起全部静态化）。compose 里保留的
  `*-frontend` 服务挂在 `legacy-frontend` profile 下，只作回滚用，默认不拉起。

**数据卷**: dividend-data, dividend-logs, dividend-config, douyin-data, douyin-logs

**网络**: 连接外部 Nginx 网桥 `nginx_nginx-bridge`

### 2. 本地开发

本地使用 `scripts/start-*-dev.bat` 启动各服务；当前仓库没有根目录 `docker-compose.yml`。NAS 部署使用 `docker-compose.nas.yml`。

### 3. nginx/web.conf + nginx/html/
NAS 上 nginx 容器的反向代理配置与静态首页（source of truth，已纳入版本管理）。
**位置**: `/nginx/web.conf`、`/nginx/html/index.html`

**说明**: NAS nginx 是独立容器（容器名 `nginx`），不在 docker-compose.nas.yml 内。
启动时将仓库 `nginx/web.conf` **bind mount** 到容器内 `/etc/nginx/conf.d/web.conf`，
`nginx/html/` 目录 bind mount 到 `/var/www/personal`（`location = /` 由它 serve 静态驾驶舱首页）。
所以容器直接读宿主文件——改完 web.conf 后部署 `./scripts/deploy-nas.sh nginx`，
脚本只做 `nginx -t` + 容器 restart（不再 cp/mv，避免触发 nginx 持有的目录 inode 锁 EBUSY）。
**改 index.html 不需要任何 nginx 操作**（git pull 即生效；conf 配了 no-cache 回源校验）。
容器名可用环境变量覆盖：`NGINX_CONTAINER`（默认 `nginx`）。

web.conf 另有 5 条 health 精确匹配 location（`/api/{funds,skills,douyin,kids}/health`、
`/rss/api/rss-relay/health`），供首页状态点探测；不能删——对应前缀 location 的 rewrite
会把 health 路径改坏导致 404。

## Dockerfiles

### 前端静态导出（scripts/export/Dockerfile.export）
12 个前端共用一个 Dockerfile：`BUILD_EXPORT=1` → `next.config` 的 `output:"export"`
→ 产物在 `out/`，由 `docker buildx build --output type=local,dest=nginx/html/pw/<app>/`
直接落到宿主机仓库目录（不产生镜像、不留容器）。

```bash
# 构建并发布单个前端静态产物，同时下线它的 legacy 容器
./scripts/deploy-nas.sh task-web frontend
```

nginx（bind mount 仓库 `nginx/html` → `/var/www/personal`）按 `location /<basePath>/`
alias 直接 serve 该目录。产物是构建输出，**不入库**（.gitignore 忽略 `nginx/html/pw/`）。

### 前端 legacy Dockerfile（apps/*/Dockerfile，仅回滚用）
每个前端 app 保留独立 Dockerfile（`node:20-alpine`，standalone 镜像）：

| App | Dockerfile | 端口 | basePath |
|----|-----------|------|----------|
| dividend | `apps/dividend/Dockerfile` | 3003 | /dividend |
| douyin | `apps/douyin/Dockerfile` | 3004 | /douyin |
| macro | `apps/macro/Dockerfile` | 3001 | /macro |

默认路径不再走它们；回滚用 `./scripts/deploy-nas.sh <app> frontend --legacy-frontend`。

### 后端（backend/*/Dockerfile）

| 服务 | Dockerfile | 端口 | 说明 |
|------|-----------|------|------|
| dividend-select | `backend/dividend-select/Dockerfile` | 8092 | FastAPI，uvicorn |
| douyin-processor | `backend/douyin-processor/Dockerfile` | 8093 | uvicorn src.server.main |
| macro | `backend/macro/Dockerfile` | 8094 | .venv/bin/uvicorn |

## 环境变量

### dividend-select
`backend/dividend-select/.env.example` → `.env.local`

关键配置:
- `ALIYUN_ACCESS_KEY`: 阿里云行情 API key
- `LOG_LEVEL`: 日志级别（INFO）

### douyin-processor
`backend/douyin-processor/.env.example` → `.env`

关键配置:
- `ALIYUN_ACCESS_KEY`: 阿里云 key

### 全局（项目根目录 .env）
```
DIVIDEND_ALIYUN_ACCESS_KEY=你的key
DOUYIN_ALIYUN_ACCESS_KEY=你的key
```

## 部署流程

```bash
# 1. 准备 .env
cat > .env << 'EOF'
DIVIDEND_ALIYUN_ACCESS_KEY=你的key
DOUYIN_ALIYUN_ACCESS_KEY=你的key
EOF

# 2. 克隆（包含 submodule）
git clone --recurse-submodules <repo-url>

# 3. 启动
docker compose -f docker-compose.nas.yml up -d --build

# 4. 验证
docker compose -f docker-compose.nas.yml ps
```

## 数据卷说明

| 卷名 | 用途 |
|------|------|
| dividend-data | 股息率数据（CSV 等） |
| dividend-logs | 股息率服务日志 |
| dividend-config | 股息率配置文件 |
| douyin-data | 抖音视频数据 |
| douyin-logs | 抖音服务日志 |

## 相关文档

- [DOCKER_DEPLOY.md](../DOCKER_DEPLOY.md) — 快速部署指南
- [docs/deployment.md](../docs/deployment.md) — 详细部署文档
- [README.md](../README.md) — 项目总览

---

最后更新: 2025-06
