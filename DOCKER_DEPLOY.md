# Docker 快速部署指南

快速启动使用 Docker 部署 personal-web 项目。

## 快速启动

### 1. 准备环境变量
```bash
# 在项目目录创建 .env 文件，填入阿里云 key
cat > .env << 'EOF'
DIVIDEND_ALIYUN_ACCESS_KEY=你的key
DOUYIN_ALIYUN_ACCESS_KEY=你的key
EOF
```

### 2. 克隆仓库
```bash
# 包含 submodule
git clone --recurse-submodules <your-repo-url>
cd personal-web

# 如果已经 clone 但没有 submodule
git submodule update --init --recursive
```

### 3. 启动
```bash
# 本地开发
docker compose up -d --build

# NAS 部署
docker compose -f docker-compose.nas.yml up -d --build

# NAS 部署（推荐走脚本：后端容器 + 前端静态导出一次搞定）
./scripts/deploy-nas.sh all
```

### 4. 验证
```bash
docker compose ps
curl http://localhost:8092/api/dividend/health  # dividend 后端健康检查
# 前端静态产物（nginx 直接 serve，无前端容器）
ls nginx/html/pw/dividend/index.html
```

## NAS 部署说明

`docker-compose.nas.yml` 用于 Ubuntu Server NAS，包含 dividend + douyin 两个完整场景。

**网络路由**（由 NAS 上外部 Nginx 统一对外）：

前端已于 2026-11-30 全部静态化——不再有独立前端容器，nginx 直接 serve 仓库
`nginx/html/pw/<app>/` 下的 Next 静态导出产物（产物由部署脚本生成，不入库）：

- `/dividend/*` → nginx/html/pw/dividend/
- `/douyin/*` → nginx/html/pw/douyin/
- `/rss/*` → nginx/html/pw/rss-relay/
- `/macro/*` → nginx/html/pw/macro/
- `/funds/*` → nginx/html/pw/fund-select/
- `/map/*` → nginx/html/pw/housing-map/
- `/skills/*` → nginx/html/pw/skill-manager/
- `/kids/*` → nginx/html/pw/kids-catalog/
- `/index-trends/*` → nginx/html/pw/index-trends/
- `/tasks/*` → nginx/html/pw/task-web/
- `/services/*` → nginx/html/pw/service-manager/
- `/review/*` → nginx/html/pw/daily-review/

后端一律由 nginx 直转，不进前端 BFF：

- `/api/dividend/*` → dividend-backend:8092
- `/api/douyin/*` → douyin-backend:8093
- `/api/funds/*` → fund-select-backend:8095
- `/api/map/*` → housing-map-backend:8096
- `/api/skills/*` → skill-manager-backend:8097
- `/api/index-trends/*` → index-trends-backend:8100
- `/api/task-web/*` → task-web-backend:8101
- `/api/services/*` → service-manager-backend:8102（nginx 剥前缀到后端 `/api/*`）

**数据持久化**（使用 named volume）：
- `dividend-data`、`dividend-logs`、`dividend-config`
- `douyin-data`、`douyin-logs`
- `skill-manager-state`
- `index-trends-data`
- `task-web-data`（SQLite + 运行日志；业务仓库 bind mount 见 docker-compose.nas.yml task-web-backend）
- `service-manager-data`（SQLite 台账 + 恢复前备份）

service-manager 后端读取 Docker 元数据的路径是 **socket-proxy**：只有 `service-manager-socket-proxy` 容器挂载 `/var/run/docker.sock:ro`，且 `POST=0` 只放行 GET/HEAD；后端通过专用 internal 网络 `service-manager-docker-net` 访问 proxy 的 2375，自己不挂 socket、不挂宿主目录。需要 NAS `.env` 提供 `SERVICE_MANAGER_ADMIN_PASSWORD` 与 `SERVICE_MANAGER_SESSION_SECRET`（缺失时 compose 直接拒绝启动），详见 [docs/service-manager-nas-setup.md](docs/service-manager-nas-setup.md)。

skill-manager 后端额外需要四个宿主机目录的 bind mount（Skills 源库、GitHub 缓存、OpenClaw/Hermes 技能目录）与管理密码，均在 NAS `.env` 中配置，详见 [docs/skill-manager-nas-setup.md](docs/skill-manager-nas-setup.md)。

## 常用命令

```bash
# 启动
docker compose -f docker-compose.nas.yml up -d

# 停止
docker compose -f docker-compose.nas.yml down

# 查看日志
docker compose -f docker-compose.nas.yml logs -f [service-name]

# 重启
docker compose -f docker-compose.nas.yml restart

# 重新构建
docker compose -f docker-compose.nas.yml up -d --build
```

## 数据备份

```bash
# 备份数据卷
docker run --rm -v dividend-data:/data -v $(pwd):/backup \
  ubuntu tar czf /backup/dividend-data-backup.tar.gz /data
```

## 故障排查

```bash
# 查看容器日志
docker compose -f docker-compose.nas.yml logs [service-name]

# 进入容器调试
docker exec -it <container-name> bash

# 重新构建镜像（跳过缓存）
docker compose -f docker-compose.nas.yml build --no-cache
```

## 详细文档

- [docs/deployment.md](docs/deployment.md) — 详细部署文档
- [DEPLOYMENT_FILES.md](DEPLOYMENT_FILES.md) — 部署文件清单
- [README.md](README.md) — 项目总览
