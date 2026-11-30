# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## 项目概述

个人财富网站，9 个独立 Next.js 前端 + 9 个 Python 后端。
```
apps/
├── dividend/      # A 股高股息分析（Next.js 15, React 19, Tailwind CSS v4）
├── douyin/         # 抖音视频文字转写
├── macro/       # 宏观经济
├── fund-select/  # 债基筛选平台
├── housing-map/  # 滨江区购房地图（Next.js 16, basePath /map）
├── skill-manager/  # Skill 发布管理台（Next.js 15, basePath /skills）
├── kids-catalog/  # 宝宝音频库（Next.js 15, basePath /kids）
├── index-trends/  # 宽基趋势观察（Next.js 15 + ECharts, basePath /index-trends）
├── task-web/  # 定时任务管理（Next.js 15, basePath /tasks）
├── service-manager/  # NAS 服务管理台（Next.js 15, basePath /services）
└── rss-relay/   # RSS 转发

backend/
├── dividend-select/  # 股息率后端（FastAPI, akshare, 阿里云行情 API）
├── douyin-processor/  # 抖音后端
├── macro/ # 宏观金融后端
├── fund-select/  # 债基筛选后端
├── housing-map/  # 滨江购房地图后端（FastAPI + 透明售房网采集脚本）
├── skill-manager/  # Skill 发布管理台后端（FastAPI，受限 NAS 目录内发布 Skill 到 OpenClaw/Hermes）
├── kids-catalog/  # 宝宝音频库后端（FastAPI，月度榜单采集 + 喜马拉雅/蜻蜓免费专辑下载 + 设备歌单编号）
├── index-trends/  # 宽基趋势观察后端（FastAPI，沪深300周线通道与估值，每日刷新，SQLite 存储；Hermes 负责简报投递）
├── task-web/  # 定时任务管理后端（FastAPI + APScheduler，预登记任务调度/执行记录/日志，SQLite 存储）
├── service-manager/  # NAS 服务管理台后端（FastAPI，服务台账 + 只读 Docker 发现 + URL/TLS/Release 检查，SQLite 存储）
└── rss-relay/   # RSS 转发后端
```

## 常用命令

### 前端开发（apps/dividend 为例）
```bash
cd apps/dividend
pnpm dev          # 启动开发服务器（端口 3003）
pnpm build        # 生产构建
pnpm lint         # ESLint 检查
```

### 后端开发
```bash
# dividend-select
cd backend/dividend-select
python -m pytest tests/ -v          # 运行所有测试
python -m pytest tests/test_calculator.py::test_calculate_dividend_yield -v  # 单个测试

# 启动后端服务
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8092

# douyin-processor
cd backend/douyin-processor
python -m uvicorn src.server.main:app --reload --host 0.0.0.0 --port 8093

# macro
cd backend/macro
./.venv/bin/uvicorn src.main:app --reload --host 0.0.0.0 --port 8094

# fund-select（已在 monorepo 内）
cd backend/fund-select
uv sync
python -m pytest tests/ -v
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8095
# fund-select 前端
cd apps/fund-select
pnpm dev          # 端口 3005，访问 /funds

# housing-map（滨江购房地图，已在 monorepo 内）
cd backend/housing-map
uv sync
python -m pytest tests/ -v
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8096
# housing-map 前端
cd apps/housing-map
pnpm dev          # 端口 3007，访问 /map（需 .env.local 填高德地图 key）

# skill-manager（Skill 发布管理台，已在 monorepo 内）
cd backend/skill-manager
uv sync
UV_CACHE_DIR=.uvcache uv run pytest tests/ -v
# 启动需先设置环境变量（SKILLS_SOURCE_ROOT 等五个受限路径 + SKILL_MANAGER_ADMIN_PASSWORD），
# 本机可直接跑 scripts/start-skill-manager-dev.bat
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8097
# skill-manager 前端
cd apps/skill-manager
pnpm dev          # 端口 3008，访问 /skills

# kids-catalog（宝宝音频库，已在 monorepo 内）
cd backend/kids-catalog
.venv/Scripts/python -m pytest -q          # Windows 用 .venv/Scripts，Linux 用 .venv/bin
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8098
# kids-catalog 前端
cd apps/kids-catalog
pnpm dev          # 端口 3009，访问 /kids

# index-trends（宽基趋势观察，已在 monorepo 内）
cd backend/index-trends
uv sync
uv run python -m pytest tests/ -v
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8100
# index-trends 前端
cd apps/index-trends
pnpm dev          # 端口 3010，访问 /index-trends

# task-web（定时任务管理，已在 monorepo 内）
cd backend/task-web
uv sync --extra dev
uv run python -m pytest tests/ -v
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8101
# task-web 前端
cd apps/task-web
pnpm dev          # 端口 3011，访问 /tasks

# service-manager（NAS 服务管理台，已在 monorepo 内）
cd backend/service-manager
uv sync
uv run python -m pytest tests/ -v
# 启动前需从 .env.local.example 复制出 .env.local 并填管理口令与签名密钥；
# 本机直连 Docker 时 SERVICE_MANAGER_DOCKER_HOST=unix:///var/run/docker.sock
python -m uvicorn src.main:app --reload --host 0.0.0.0 --port 8102
# service-manager 前端
cd apps/service-manager
pnpm dev          # 端口 3012，访问 /services
pnpm lint / pnpm exec tsc --noEmit / pnpm build
pnpm exec playwright test    # e2e（需先起 8102 + 3012）
```

### Windows 开发脚本
```bash
scripts\start-dividend-dev.bat   # 启动股息率前后端
scripts\stop-dividend-dev.bat   # 停止
scripts\start-macro-dev.bat    # 宏观经济
scripts\start-douyin-dev.bat    # 抖音
scripts\start-housing-dev.bat   # 滨江购房地图
scripts\start-skill-manager-dev.bat   # Skill 发布管理台
scripts\start-index-trends-dev.bat   # 宽基趋势观察
scripts\start-task-web-dev.bat   # 定时任务管理
scripts\start-service-manager-dev.bat   # NAS 服务管理台
```

### Docker（本地）
```bash
docker compose up -d --build
docker compose logs -f [service-name]
docker compose down
```

### NAS 部署（scripts/deploy-nas.sh）
```bash
./scripts/deploy-nas.sh <app> backend   # 只部后端容器
./scripts/deploy-nas.sh <app> frontend  # 只产出前端静态导出
./scripts/deploy-nas.sh <app> both      # 两者都做
./scripts/deploy-nas.sh nginx           # 同步 nginx/web.conf + reload
```
前端已于 2026-11-30 全部静态化：12 个 Next 前端**不再跑独立容器**。`side=frontend`
用 `BUILD_EXPORT=1` 构建静态导出产物，发布到 `nginx/html/pw/<app>/`（不入库），
nginx 按 `location /<basePath>/` alias 直接 serve。compose 里保留的 `*-frontend`
服务挂在 `legacy-frontend` profile 下仅作回滚用——**显式点名会重新启用该 profile**，
所以部署脚本不再 up 它们，并会顺手下线残留容器。

## 架构说明

### 股息率数据流（dividend-select）
```
红利指数成分股 (akshare index_stock_cons_weight_csindex)
         ↓ data/fetcher.py → IndexHoldingsFetcher 获取股票列表
         ↓ core/calculator.py → DividendCalculator 计算股息率
  ↓ 分红数据: akshare.stock_dividend_cninfo() (巨潮财富)
  ↓ 价格数据: 阿里云行情 API /query/comkm
  ↓ 公式: 股息率 = 年度分红 / 年度均价 × 100%
         ↓ services/m120_service.py → M120均线及偏离度
         ↓ api/routes.py → RESTful API 输出
         ↓ apps/dividend (前端)
```

### 关键 API 路由（dividend-select/src/api/routes.py）
| 路由 | 说明 |
|------|------|
| GET /api/dividend/stocks | 股息率股票列表 |
| GET /api/dividend/stocks/{code} | 股票详情 |
| POST /api/dividend/refresh | 刷新股息率数据 |
| GET /api/dividend/m120 | M120均线及偏离度 |
| POST /api/dividend/m120/refresh | 刷新M120数据 |
| POST /api/dividend/realtime-price | 实时价格 |
| GET /api/dividend/report/one-pager | A4 一页通报告 |
| GET /api/dividend/report/carousel | 移动端轮播报告 |

### 前端状态管理（apps/dividend/src/lib/hooks.ts）
- `useDividendData()` — 股息率主数据 Hook
- `useTechnicalData()` — M120/实时价格 Hook
- `useDataUpdate()` — 数据刷新状态管理

## 后端开发说明

三个后端已合并进 monorepo，是 `backend/` 下的普通 git 目录（不再是 git submodule）：

| 目录 | 说明 |
|--------|------|
| `backend/dividend-select` | A 股股息率后端，FastAPI + akshare |
| `backend/douyin-processor` | 抖音视频文字转写处理后端 |
| `backend/macro` | 宏观金融后端 |

改动流程（与前端一致，单仓库）：
1. 在 `backend/<服务>/` 下改代码
2. 主仓库 `git add` + `git commit` + `git push origin master`

不再有两阶段提交、gitlink、`git submodule update` 等概念。

## 其他约定

- 首页 `/` 是 `nginx/html/index.html` 静态驾驶舱（状态点 + KPI），由 nginx 容器从 `/var/www/personal`（仓库 `nginx/html/` 的 bind mount）serve；改它无需 restart nginx，改 `nginx/web.conf` 才需要 `./scripts/deploy-nas.sh nginx`
- 不要在代码中硬编码端口号，使用环境变量
- 前端 `basePath` 配置：dividend 用 `/dividend`，douyin 用 `/douyin`，macro 用 `/macro`，housing-map 用 `/map`，skill-manager 用 `/skills`，kids-catalog 用 `/kids`，index-trends 用 `/index-trends`，task-web 用 `/tasks`，service-manager 用 `/services`，其他无 basePath
- 所有环境变量文件（.env.local）已被 .gitignore 忽略，不要提交
- 同一个 app 同时只允许运行一个 dev server 实例（`next dev` 独占 `.next` 目录，多实例会互相清缓存）。第二个会话需要验证时，直接复用已有端口的 server，不要另起实例或改端口
