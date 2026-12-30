#!/usr/bin/env bash
# NAS 上 `sh` 是 dash 的别名，dash 不支持 set -o pipefail；
# 如果被 dash 调用，自动 reexec 到 bash
if [ -z "${BASH_VERSION:-}" ]; then
    exec bash "$0" "$@"
fi

# =============================================================================
# NAS 部署脚本（Ubuntu Server + docker-compose.nas.yml）
# 完整帮助: ./scripts/deploy-nas.sh --help
# =============================================================================

set -euo pipefail

# 切到 repo root（脚本位于 <root>/scripts/）— docker compose -f 用相对路径必须在此目录
cd "$(dirname "$0")/.."

# 加载根 .env 到环境变量：compose 会自动读它做插值，但下面 frontend 走 buildx
# 直构建、不经 compose，NEXT_PUBLIC_* 的 build args 需要从 shell 环境取值
if [[ -f .env ]]; then
    set -a
    . ./.env
    set +a
fi

COMPOSE_FILE="docker-compose.nas.yml"
COMPOSE_ARGS=(-f "$COMPOSE_FILE")
# 带国内 registry mirror 的 builder（旧名 nas-builder 不继承 daemon.json 加速，会直连 Docker Hub 超时）
BUILDX_BUILDER="nas-builder-cn"
BUILDKITD_CONFIG="scripts/buildkitd-nas.toml"
# 前端静态导出用的共享 Dockerfile（12 个前端共用；与各 app 自带的 standalone Dockerfile 并存，供回滚）
EXPORT_DOCKERFILE="scripts/export/Dockerfile.export"
# nginx target 配置（容器名可被环境变量覆盖）
# 注：nginx 容器已 bind mount 仓库 nginx/web.conf → /etc/nginx/conf.d/web.conf，
# 所以脚本只负责 reload，不再 cp/mv；NGINX_CONF_DEST 已废弃。
# nginx compose 文件在另一个项目里（~/-/nginx/），路径可被环境变量覆盖。
NGINX_CONTAINER="${NGINX_CONTAINER:-nginx}"
NGINX_COMPOSE_FILE="${NGINX_COMPOSE_FILE:-/home/ohyes768/nginx/docker-compose.yml}"
# task-web 业务仓库（方案 B：脚本+依赖由 stock-info-dingding 自维护）
# STOCK_INFO_HOST_PATH  = 业务镜像 stock-info:latest 的构建 context
# TASK_WEB_WORKSPACE_HOST_PATH = task-web-backend 挂载给 docker 任务用的 workspace
# 两者默认同一份 checkout；这里显式给默认值并 export，保证 compose 插值
# 与下面 git pull 的目标是同一个路径。
STOCK_INFO_HOST_PATH="${STOCK_INFO_HOST_PATH:-/home/ohyes768/stock-info-dingding}"
TASK_WEB_WORKSPACE_HOST_PATH="${TASK_WEB_WORKSPACE_HOST_PATH:-$STOCK_INFO_HOST_PATH}"
export STOCK_INFO_HOST_PATH TASK_WEB_WORKSPACE_HOST_PATH

show_help() {
    cat <<'EOF'
NAS 部署脚本（Ubuntu Server + docker-compose.nas.yml）

用法:
  ./scripts/deploy-nas.sh <target> [side] [options]

target:
  dividend | douyin | rss-relay | macro | fund-select | housing-map | skill-manager | kids-catalog | index-trends | task-web | service-manager | daily-review | family-parking | clipboard-sync | xinjia-inbox | nginx | all
  （nginx 只同步 nginx/web.conf 到 nginx 容器并 reload，不走 build/up，忽略 side）

side:（默认 both）
  backend | frontend | both
  backend  = 只部后端容器
  frontend = 只产出前端静态导出（不跑任何前端容器）
  both     = 两者都做
  （target=all 时 side 同样生效：all frontend = 重建全部 12 个前端静态产物，不碰容器）

options:
  --no-pull     跳过 git pull（personal-web 与 task-web 业务仓库都跳过）
  --cold        强制冷构建：清 Docker 层缓存 + 换新的空 pnpm store（真正重下依赖）
  --no-buildx   前端静态导出改走宿主机构建（node + pnpm），不起 buildx builder
  --legacy-frontend
                回滚模式：前端改回独立容器（standalone 镜像 + legacy-frontend
                profile），不再产出静态导出。注意 compose 的 build 段缺
                NEXT_PUBLIC_* 参数，回滚镜像仍走 buildx 构建。
  --tail        部署完后 tail 日志（默认关）
  -h, --help    显示本帮助

前端已全部静态化（2026-11-30）：
  12 个 Next 前端不再跑独立容器。部署 frontend 时用 BUILD_EXPORT=1 构建纯静态
  产物，落到仓库 nginx/html/pw/<app>/；nginx（bind mount 仓库 nginx/html →
  /var/www/personal）按 location alias 直接 serve，零常驻内存。
  产物由部署时生成，不再提交进 git（.gitignore 忽略 nginx/html/pw/）。
  回滚：docker-compose.nas.yml 的 legacy-frontend profile 与各 app 自带的
  standalone Dockerfile 都还在，随时可切回容器模式。

构建行为（两个正交开关）:
  (默认)              frontend → buildx 静态导出；backend → compose 热构建
  --cold              同上路径，但 --no-cache + 新 pnpm store（不复用已下包）
  --no-buildx         frontend 走宿主机构建；backend 仍走 compose 热构建
  --cold --no-buildx  全部真冷构建

说明:
  git pull 前若工作区有未提交改动，脚本会自动 stash → pull → stash pop，
  改动原样保留，不再因 "cannot pull with rebase" 中止部署；只有真正
  冲突（本地提交与远端分叉）时才停下并提示处理方式。

  task-web 连带处理业务仓库 stock-info-dingding（方案 B：业务代码不进本仓）：
    1) 先在业务仓库 checkout 上 git pull --ff-only 更新代码（同样带自动 stash）
    2) 重建两个 build-only 镜像：
       stock-info:latest      ← 业务仓库（含脚本与依赖）
       hermes-trigger:latest  ← 本仓 backend/task-web/trigger/（13 个 AI 任务的执行载体）
    3) 校验 /workspace/stock-info-dingding 下的运行时 env_file 是否就位（缺失只告警）
  路径默认 /home/ohyes768/stock-info-dingding，可用根 .env 里的
  STOCK_INFO_HOST_PATH / TASK_WEB_WORKSPACE_HOST_PATH 覆盖；
  side=frontend 时跳过以上全部步骤（前端不依赖这两个镜像）。

  buildx 使用 docker-container 驱动时，不会继承宿主机 daemon.json 的
  registry-mirrors。脚本会创建 nas-builder-cn，并加载
  scripts/buildkitd-nas.toml（Docker Hub → 国内镜像）。
  若拉基础镜像仍超时：改 toml 里的 mirrors，然后
    docker buildx rm nas-builder-cn
  再重新部署。临时绕过可用 --no-buildx（走 compose，用宿主机镜像缓存）。

示例:
  ./scripts/deploy-nas.sh dividend backend
  ./scripts/deploy-nas.sh dividend frontend
  ./scripts/deploy-nas.sh dividend both
  ./scripts/deploy-nas.sh douyin both
  ./scripts/deploy-nas.sh rss-relay both
  ./scripts/deploy-nas.sh macro both
  ./scripts/deploy-nas.sh macro backend
  ./scripts/deploy-nas.sh fund-select both
  ./scripts/deploy-nas.sh housing-map both
  ./scripts/deploy-nas.sh skill-manager both
  ./scripts/deploy-nas.sh kids-catalog both
  ./scripts/deploy-nas.sh index-trends both
  ./scripts/deploy-nas.sh task-web both      # 连带更新业务仓库 + 重建 stock-info:latest
  ./scripts/deploy-nas.sh service-manager both   # 前端 3012 + 后端 8102 + socket-proxy
  ./scripts/deploy-nas.sh nginx              # 同步 nginx/web.conf + reload（忽略 side）
  ./scripts/deploy-nas.sh all
  ./scripts/deploy-nas.sh dividend frontend --no-pull
  ./scripts/deploy-nas.sh dividend frontend --cold
  ./scripts/deploy-nas.sh dividend frontend --no-buildx
EOF
}

# ---- 参数解析 ----
if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    show_help
    exit 0
fi

if [[ -z "${1:-}" ]]; then
    show_help
    exit 1
fi

TARGET="$1"
shift

# side 可省略；若写成 flag（如 ./deploy-nas.sh dividend --cold），当作 both
if [[ "${1:-}" == backend || "${1:-}" == frontend || "${1:-}" == both ]]; then
    SIDE="$1"
    shift
else
    SIDE="both"
fi

DO_PULL=true
COLD=false        # --cold：强制冷构建
USE_BUILDX=true   # 默认 frontend 走 buildx；--no-buildx 关闭
DO_TAIL=false
LEGACY_FRONTEND=false  # --legacy-frontend：回滚到独立前端容器模式

while [[ $# -gt 0 ]]; do
    case "$1" in
        --no-pull)    DO_PULL=false;    shift ;;
        --cold)       COLD=true;        shift ;;
        --no-buildx)  USE_BUILDX=false; shift ;;
        --legacy-frontend) LEGACY_FRONTEND=true; shift ;;
        --tail)       DO_TAIL=true;     shift ;;
        -h|--help)
            show_help
            exit 0
            ;;
        # 旧 flag 兼容提示（已废弃）
        --no-cache|--no-cache=false|--no-cache-buildx)
            echo "错误: '$1' 已废弃。" >&2
            echo "  热构建是默认行为；强制冷构建用 --cold；关闭 buildx 用 --no-buildx。" >&2
            echo "  查看帮助: $0 --help" >&2
            exit 1
            ;;
        *)
            echo "未知参数: $1" >&2
            echo "查看帮助: $0 --help" >&2
            exit 1
            ;;
    esac
done

# ---- nginx 同步（nginx 容器已 bind mount nginx/web.conf，需 restart 重挂载）----
# skill-manager 已合并到 docker-compose.nas.yml，与其他服务一起部署
case "$TARGET" in
esac

# bind mount 在文件 inode 层是同步的（同一路径），但 nginx master 进程
# 启动时 open() 拿到 fd 后不会重读，reload 也不重新挂载。所以
# 改完 web.conf 之后必须 docker compose restart nginx（3 秒）才能生效。
# 单纯 nginx -s reload 在「bind mount + nginx worker」这个组合下会
# 静默不生效，看起来 reload 成功但实际加载的是旧版本。
sync_nginx() {
    echo "==> nginx -t（测试配置，失败则中止，不会 reload）"
    docker exec "$NGINX_CONTAINER" nginx -t
    echo "==> docker compose -f $NGINX_COMPOSE_FILE restart $NGINX_CONTAINER（重新挂载 bind mount，加载新配置）"
    docker compose -f "$NGINX_COMPOSE_FILE" restart "$NGINX_CONTAINER"
    echo "============================================================"
    echo "nginx 配置已更新并 reload"
    echo "============================================================"
}

# ---- git pull 封装：工作区脏时自动 stash → pull → 恢复 ----
# 本仓和业务仓都配置了 pull.rebase=true，只要工作区有未提交改动，
# `git pull` 会直接报 "cannot pull with rebase: You have unstaged changes"
# 而中止整个部署。NAS checkout 上带临时改动是常态，这里自动收尾，
# 拉取完成后把改动原样恢复，不需要人工先 stash。
# 额外参数原样传给 git pull（业务仓用 --ff-only）。
# 失败时打印可直接照做的处理步骤，并把 stash 保留下来方便取回。
git_pull_tolerant() {
    # 规范化成绝对路径：-C 的相对路径 + 下面 rebase-merge 等 gitdir 探测
    # 都依赖它，否则提示里会出现 "cd ." 这种没法照做的命令
    local dir
    dir=$(cd "$1" 2>/dev/null && pwd) || {
        echo "错误: 目录不存在: $1" >&2
        return 1
    }
    shift || true
    local -a g=(git -C "$dir")
    local has_dirty=false stashed=false rc=0 gitdir

    if [[ -n "$("${g[@]}" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
        has_dirty=true
    fi

    if $has_dirty; then
        echo "  工作区有未提交改动 → 自动 stash，拉取完成后恢复"
        if ! "${g[@]}" stash push --quiet -m "deploy-nas auto-stash $(date '+%F %T')"; then
            echo "错误: $dir 的未提交改动无法 stash，部署已中止（文件未被修改）。" >&2
            echo "  处理: cd $dir && git status 查看后手动处理。" >&2
            return 1
        fi
        stashed=true
    fi

    "${g[@]}" pull "$@" || rc=$?

    if [[ $rc -ne 0 ]]; then
        # 拉取失败且停在 rebase/merge 冲突态：此时不能 pop，改动留在 stash
        # --absolute-git-dir：相对路径会按调用方 cwd 解析，探测就错了
        gitdir=$("${g[@]}" rev-parse --absolute-git-dir 2>/dev/null || echo "$dir/.git")
        if [[ -d "$gitdir/rebase-merge" || -d "$gitdir/rebase-apply" || -f "$gitdir/MERGE_HEAD" ]]; then
            echo "错误: $dir 拉取进入冲突态（本地提交与远端分叉），部署已中止。" >&2
            if $stashed; then
                echo "  本地改动仍保存在 stash: git -C $dir stash list" >&2
            fi
            echo "  处理: cd $dir 解决冲突（git rebase --continue 或 git rebase --abort）后重跑。" >&2
            return 1
        fi
        echo "错误: $dir 的 git pull 失败，部署已中止。" >&2
        if $stashed; then
            echo "  正在恢复本地改动…"
            if ! "${g[@]}" stash pop --quiet; then
                echo "  警告: 恢复本地改动冲突，改动仍完整保存在 stash（git -C $dir stash list）。" >&2
                return 1
            fi
            echo "  本地改动已恢复"
        fi
        echo "  处理: cd $dir && git status 查看；修好后重跑，或加 --no-pull 用当前 checkout 构建。" >&2
        return 1
    fi

    if $stashed; then
        if "${g[@]}" stash pop --quiet; then
            echo "  本地改动已恢复"
        else
            echo "错误: $dir 拉取后恢复本地改动发生冲突。" >&2
            echo "  改动仍完整保存在 stash 里（git -C $dir stash list），未丢失。" >&2
            echo "  处理: cd $dir && git status 解决冲突，完成后 git stash drop。" >&2
            return 1
        fi
    fi
    return 0
}

# ---- 服务映射：后端容器服务（compose 管理）----
# 2026-11-30 起 12 个前端全部静态化，不再有前端容器：side=frontend 只产出静态
# 导出产物（见 get_frontend_apps），side=both = 后端容器 + 前端导出。
get_backend_services() {
    local target="$1" side="$2"
    case "$target" in
        dividend|douyin|rss-relay|macro|fund-select|housing-map|skill-manager|kids-catalog|index-trends|task-web|service-manager|daily-review|family-parking|xinjia-inbox)
            case "$side" in
                backend|both) echo "${target}-backend" ;;
                frontend)    echo "" ;;
                *)
                    echo "错误: side 必须是 backend | frontend | both，实际 '$side'" >&2
                    exit 1
                    ;;
            esac
            ;;
        clipboard-sync)
            case "$side" in
                backend|both) echo "clipboard-ntfy clipboard-sync-backend" ;;
                frontend)    echo "" ;;
                *)
                    echo "错误: side 必须是 backend | frontend | both，实际 '$side'" >&2
                    exit 1
                    ;;
            esac
            ;;
        all)
            # side 现在如实生效：all frontend = 只重建 12 个前端静态产物（不碰容器），
            # all backend = 只部后端容器，all（both）= 两者都做。
            case "$side" in
                backend|both) echo "dividend-backend douyin-backend rss-relay-backend macro-backend fund-select-backend housing-map-backend skill-manager-backend kids-catalog-backend index-trends-backend task-web-backend service-manager-backend daily-review-backend" ;;
                frontend)    echo "" ;;
                *)
                    echo "错误: side 必须是 backend | frontend | both，实际 '$side'" >&2
                    exit 1
                    ;;
            esac
            ;;
        *)
            echo "错误: target 必须是 dividend | douyin | rss-relay | macro | fund-select | housing-map | skill-manager | kids-catalog | index-trends | task-web | service-manager | daily-review | all，实际 '$target'" >&2
            exit 1
            ;;
    esac
}

# ---- 前端 app 列表（静态导出，不起容器）----
# app 名同时是 apps/<app> 源码目录名与 nginx/html/pw/<app> 产物目录名。
get_frontend_apps() {
    local target="$1" side="$2"
    case "$target" in
        dividend|douyin|rss-relay|macro|fund-select|housing-map|skill-manager|kids-catalog|index-trends|task-web|service-manager|daily-review|family-parking|clipboard-sync|xinjia-inbox)
            case "$side" in
                frontend|both) [[ "$target" == "family-parking" || "$target" == "clipboard-sync" || "$target" == "xinjia-inbox" ]] && echo "" || echo "$target" ;;
                backend)      echo "" ;;
                *)
                    echo "错误: side 必须是 backend | frontend | both，实际 '$side'" >&2
                    exit 1
                    ;;
            esac
            ;;
        all)
            case "$side" in
                frontend|both) echo "dividend douyin rss-relay macro fund-select housing-map skill-manager kids-catalog index-trends task-web service-manager daily-review" ;;
                backend)      echo "" ;;
                *)
                    echo "错误: side 必须是 backend | frontend | both，实际 '$side'" >&2
                    exit 1
                    ;;
            esac
            ;;
        *)
            echo "错误: target 必须是 dividend | douyin | rss-relay | macro | fund-select | housing-map | skill-manager | kids-catalog | index-trends | task-web | service-manager | daily-review | all，实际 '$target'" >&2
            exit 1
            ;;
    esac
}

# ---- frontend buildx context 映射 ----
# USE_BUILDX=true 时前端走 docker buildx，pnpm install 走 Dockerfile cache mount 复用
# 格式 ctx:df:tag[:build_args]，build_args 段用 | 分隔多个 ARG=值（可省略）。
# buildx 不读 compose 的 build.args，需要 build-time inline 的 NEXT_PUBLIC_*
# 必须在这里显式传（值经顶部 .env 加载进入 shell 环境）
get_buildx_config() {
    local svc="$1"
    case "$svc" in
        dividend-frontend)  echo "apps/dividend:apps/dividend/Dockerfile:dividend-frontend" ;;
        douyin-frontend)    echo "apps/douyin:apps/douyin/Dockerfile:douyin-frontend:NEXT_PUBLIC_DOUYIN_RSS_TOKEN=${DOUYIN_RSS_TOKEN:-${NEXT_PUBLIC_DOUYIN_RSS_TOKEN:-}}" ;;
        rss-relay-frontend) echo "apps/rss-relay:apps/rss-relay/Dockerfile:rss-relay-frontend:NEXT_PUBLIC_RSS_TOKEN=${RSS_RELAY_TOKEN:-}" ;;
        macro-frontend) echo "apps/macro:apps/macro/Dockerfile:macro-frontend" ;;
        fund-select-frontend) echo "apps/fund-select:apps/fund-select/Dockerfile:fund-select-frontend" ;;
        housing-map-frontend) echo "apps/housing-map:apps/housing-map/Dockerfile:housing-map-frontend:NEXT_PUBLIC_GAODE_MAP_KEY=${GAODE_MAP_KEY:-${NEXT_PUBLIC_GAODE_MAP_KEY:-}}|NEXT_PUBLIC_GAODE_MAP_SECURITY_KEY=${GAODE_MAP_SECURITY_KEY:-${NEXT_PUBLIC_GAODE_MAP_SECURITY_KEY:-}}" ;;
        skill-manager-frontend) echo "apps/skill-manager:apps/skill-manager/Dockerfile:skill-manager-frontend" ;;
        kids-catalog-frontend) echo "apps/kids-catalog:apps/kids-catalog/Dockerfile:kids-catalog-frontend" ;;
        index-trends-frontend) echo "apps/index-trends:apps/index-trends/Dockerfile:index-trends-frontend" ;;
        task-web-frontend) echo "apps/task-web:apps/task-web/Dockerfile:task-web-frontend" ;;
        service-manager-frontend) echo "apps/service-manager:apps/service-manager/Dockerfile:service-manager-frontend" ;;
        daily-review-frontend) echo "apps/daily-review:apps/daily-review/Dockerfile:daily-review-frontend" ;;
        *) return 1 ;;
    esac
}

# ---- 确保 buildx builder 存在（docker-container + 国内 registry mirror） ----
ensure_buildx_builder() {
    local builder_name="${1:-$BUILDX_BUILDER}"
    local config_file="$BUILDKITD_CONFIG"

    # 清理旧 builder（无 mirror 配置，会直连 Docker Hub 超时）
    if docker buildx inspect nas-builder >/dev/null 2>&1; then
        echo ""
        echo "==> 移除旧 builder 'nas-builder'（无 registry mirror）"
        docker buildx rm nas-builder >/dev/null 2>&1 || true
    fi

    if docker buildx inspect "$builder_name" >/dev/null 2>&1; then
        return 0
    fi

    if [[ ! -f "$config_file" ]]; then
        echo "错误: 缺少 BuildKit 配置 $config_file" >&2
        exit 1
    fi

    echo ""
    echo "==> 创建 buildx builder '$builder_name'（docker-container + $config_file）"
    docker buildx create \
        --name "$builder_name" \
        --driver docker-container \
        --config "$config_file" \
        --bootstrap >/dev/null
    echo "    已创建 '$builder_name'（pnpm cache 持久 + Docker Hub 走国内 mirror）"
}

# ---- 部署收尾：停掉 buildx builder，不让它常驻吃内存（~340M） ----
# docker-container 构建器只在构建期间干活，构建完 stop 掉；
# pnpm cache 在 state volume 里不受影响，下次部署 ensure_buildx_builder/--bootstrap 会自动拉起。
cleanup_buildx_builder() {
    local cname="buildx_buildkit_${BUILDX_BUILDER}0"
    if docker inspect -f '{{.State.Status}}' "$cname" 2>/dev/null | grep -q running; then
        echo ""
        echo "==> 停止 buildx builder '$BUILDX_BUILDER'（释放内存，下次部署自动拉起）"
        docker stop "$cname" >/dev/null
    fi
}
trap cleanup_buildx_builder EXIT

# ---- 重建前清掉占着 container_name 的容器 ----
# compose 固定 container_name 时，旧容器还占着这个名字，新容器只能拿临时名
# （<hash>_<service>），随后改名就报
#   "The container name ... is already in use by container ..."，整次部署在最后一步挂掉。
# 重建前把目标服务的旧容器（含上次失败留下的临时容器）删掉，compose 就能直接用回正式名字。
cleanup_conflicting_containers() {
    local services="$1" svc ids
    for svc in $services; do
        # -a 覆盖停止与 Created 状态；临时容器带着同样的 compose 标签，一并清掉
        ids=$(docker compose "${COMPOSE_ARGS[@]}" ps -aq "$svc" 2>/dev/null || true)
        if [[ -n "$ids" ]]; then
            echo "  --- 清理旧容器 $svc（$ids）---"
            docker rm -f $ids >/dev/null 2>&1 || true
        fi
    done
}

compose_build() {
    local svc="$1"
    local args=()
    if $COLD; then
        # --no-cache 清层；PNPM_CACHE_BUST 换新 id → cache mount 是空的，真正重下包
        args+=(--no-cache --build-arg "PNPM_CACHE_BUST=cold-$(date +%s)")
    fi
    docker compose "${COMPOSE_ARGS[@]}" build "$svc" "${args[@]}"
}

buildx_build_frontend() {
    local svc="$1"
    local cfg ctx df tag build_args
    cfg=$(get_buildx_config "$svc")
    ctx=$(echo "$cfg" | cut -d: -f1)
    df=$(echo  "$cfg" | cut -d: -f2)
    tag=$(echo "$cfg" | cut -d: -f3)

    local args=(
        --builder "$BUILDX_BUILDER"
        --tag "${tag}:latest"
        --load
        -f "$df"
    )
    # 第 4 段：build args（| 分隔），有 KEY=* 形态的 NEXT_PUBLIC_* 需要 build-time inline
    build_args=$(echo "$cfg" | cut -d: -f4)
    if [[ -n "$build_args" ]]; then
        local pair
        for pair in ${build_args//|/ }; do
            args+=(--build-arg "$pair")
        done
    fi
    if $COLD; then
        args+=(--no-cache --build-arg "PNPM_CACHE_BUST=cold-$(date +%s)")
    fi
    docker buildx build "${args[@]}" "$ctx"
}

# ---- 前端静态导出（BUILD_EXPORT=1 → next output:"export" → out/）----
# 产物落到仓库 nginx/html/pw/<app>/，nginx bind mount 仓库 nginx/html → /var/www/personal，
# location /<basePath>/ 直接 alias 该目录 serve，前端不再起独立 Next 容器。
# buildx --output type=local 把容器内 out/ 直接落到宿主机目录：不产生镜像、不留容器。
build_static_export() {
    local app="$1"
    local cfg ctx build_args dest
    cfg=$(get_buildx_config "${app}-frontend")
    ctx=$(echo "$cfg" | cut -d: -f1)
    build_args=$(echo "$cfg" | cut -d: -f4)
    dest="nginx/html/pw/${app}"

    echo "  --- 静态导出 $app → $dest ---"
    rm -rf "$dest"
    mkdir -p "$dest"

    if $USE_BUILDX; then
        local args=(
            --builder "$BUILDX_BUILDER"
            --output "type=local,dest=${dest}"
            -f "$EXPORT_DOCKERFILE"
        )
        # build args 段（| 分隔）：NEXT_PUBLIC_* 需要 build-time inline
        if [[ -n "$build_args" ]]; then
            local pair
            for pair in ${build_args//|/ }; do
                args+=(--build-arg "$pair")
            done
        fi
        if $COLD; then
            args+=(--no-cache --build-arg "PNPM_CACHE_BUST=cold-$(date +%s)")
        fi
        docker buildx build "${args[@]}" "$ctx"
    else
        # 宿主机构建回退（--no-buildx）：NAS 上有 node + pnpm，直接 next build 出 out/
        echo "    （--no-buildx：宿主机构建 node $(node -v) / pnpm $(pnpm -v)）"
        if [[ -n "$build_args" ]]; then
            local pair
            for pair in ${build_args//|/ }; do
                export "${pair?}"
            done
        fi
        if [[ ! -d "$ctx/node_modules" ]]; then
            echo "    安装依赖（$ctx/node_modules 缺失）"
            ( cd "$ctx" && pnpm install --no-frozen-lockfile )
        fi
        ( cd "$ctx" && BUILD_EXPORT=1 pnpm build )
        cp -a "$ctx/out/." "$dest/"
    fi

    # 权限归一：Next 导出的 out/ 目录是 700，nginx 以 uid 101 读会 403；
    # 统一成目录 755 / 文件 644（与仓库里原有产物一致）。
    find "$dest" -type d -exec chmod 755 {} +
    find "$dest" -type f -exec chmod 644 {} +
    echo "    产物就位: $(find "$dest" -type f | wc -l) 个文件"
}

# ---- 下线 legacy 前端容器（静态化后由 nginx 直接 serve）----
# compose 里这些服务挂在 legacy-frontend profile 下，普通 up 不会拉起；
# 但显式点名会重新启用该 profile，所以部署时顺手清掉残留容器。
stop_legacy_frontend() {
    local app="$1" svc="${app}-frontend" ids
    ids=$(docker compose "${COMPOSE_ARGS[@]}" ps -aq "$svc" 2>/dev/null || true)
    if [[ -n "$ids" ]]; then
        echo "  --- 下线 legacy 前端容器 $svc（静态化后由 nginx 直接 serve）---"
        docker rm -f $ids >/dev/null 2>&1 || true
    fi
}

# ---- 静态产物完整性自检 ----
# 产物不再入库，由部署脚本生成。若某 app 的产物缺失（例如 git checkout/rebase
# 覆盖过旧跟踪路径、或手工删过目录），站点对应页面会直接 404 —— 这里点名并
# 给出重建命令，不让问题等到用户点开页面才发现。
check_static_artifacts() {
    local app dir missing=()
    for app in dividend douyin rss-relay macro fund-select housing-map skill-manager kids-catalog index-trends task-web service-manager daily-review; do
        dir="nginx/html/pw/${app}"
        [[ -f "$dir/index.html" ]] || missing+=("$app")
    done
    if (( ${#missing[@]} > 0 )); then
        echo "警告: 以下前端的静态产物缺失，站点对应页面会 404：" >&2
        printf '    - %s\n' "${missing[@]}" >&2
        echo "  修复: ./scripts/deploy-nas.sh all frontend" >&2
        return 1
    fi
    return 0
}

# ---- task-web 业务仓库（stock-info-dingding）更新与就位校验 ----
# 方案 B 下业务代码不进本仓，但仍要「一条命令打包到位」：
# 镜像源码来自 STOCK_INFO_HOST_PATH 的 checkout，运行时 env_file 来自
# TASK_WEB_WORKSPACE_HOST_PATH 的 checkout —— 两者部署前都必须是最新的。
update_task_web_business_repo() {
    local path seen="" current
    for path in "$STOCK_INFO_HOST_PATH" "$TASK_WEB_WORKSPACE_HOST_PATH"; do
        # 默认两者同路径，去重避免 pull 两遍
        case " $seen " in *" $path "*) continue ;; esac
        seen="$seen $path"

        if [[ ! -d "$path" ]]; then
            echo "错误: task-web 业务仓库不存在: $path" >&2
            echo "  处理: 在根 .env 设置 STOCK_INFO_HOST_PATH / TASK_WEB_WORKSPACE_HOST_PATH 指向真实路径，" >&2
            echo "        或加 --no-pull 跳过业务仓库更新（仅用现有文件构建镜像）。" >&2
            exit 1
        fi
        if ! git -C "$path" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            echo "  提示: $path 不是 git 仓库，跳过 git pull（按现有文件构建镜像）"
            continue
        fi

        current=$(git -C "$path" rev-parse --short HEAD 2>/dev/null || echo "?")
        echo "  --- git pull 业务仓库 $(basename "$path") ($path, 当前 $current) ---"
        if ! git_pull_tolerant "$path" --ff-only; then
            echo "  也可加 --no-pull 用当前 checkout 直接构建（会打进旧代码）。" >&2
            exit 1
        fi
    done
}

# docker 任务靠 env_file 注入密钥：文件缺失时容器起不来，但镜像构建不受影响，
# 所以这里只告警，不阻断部署（历史镜像/无密钥环境仍可部署）。
check_task_web_business_env() {
    local name missing=()
    for name in .env .env.hermes-default; do
        [[ -f "$TASK_WEB_WORKSPACE_HOST_PATH/$name" ]] || missing+=("$TASK_WEB_WORKSPACE_HOST_PATH/$name")
    done
    if (( ${#missing[@]} > 0 )); then
        echo "  警告: 缺少 docker 任务的 env_file（对应任务运行时会失败）：" >&2
        printf '    - %s\n' "${missing[@]}" >&2
    else
        echo "  env_file 就位: $TASK_WEB_WORKSPACE_HOST_PATH/.env(.hermes-default)"
    fi
}

# ---- nginx target：只同步 web.conf + reload，不走 build/up ----
if [[ "$TARGET" == "nginx" ]]; then
    if $DO_PULL; then
        echo ""
        echo "==> git pull"
        git_pull_tolerant "." || exit 1
    fi
    sync_nginx
    exit 0
fi

BACKEND_SERVICES=$(get_backend_services "$TARGET" "$SIDE")
FRONTEND_APPS=$(get_frontend_apps "$TARGET" "$SIDE")

echo "============================================================"
echo "部署目标:"
echo "  后端容器:   ${BACKEND_SERVICES:-（无）}"
echo "  前端静态导出: ${FRONTEND_APPS:-（无）}"
echo "  pull:      $DO_PULL"
echo "  cold:      $COLD"
echo "  buildx:    $USE_BUILDX"
echo "  tail:      $DO_TAIL"
if [[ "$TARGET" == "task-web" && "$SIDE" != "frontend" ]]; then
    echo "  业务仓库:  $STOCK_INFO_HOST_PATH"
fi
echo "============================================================"

# ---- Step 1: git pull ----
if $DO_PULL; then
    echo ""
    echo "==> [1/3] git pull"
    git_pull_tolerant "." || exit 1
fi

# ---- Step 2: build ----
# task-web 前置：业务仓库更新 + 两个 build-only 镜像（stock-info:latest 来自业务仓库，
# hermes-trigger:latest 来自本仓 trigger/）。前端不依赖这两个镜像，side=frontend 时整段跳过。
if [[ "$TARGET" == "task-web" && "$SIDE" != "frontend" ]]; then
    echo ""
    if $DO_PULL; then
        echo "==> [2/3] 更新 task-web 业务仓库（stock-info-dingding）"
        update_task_web_business_repo
    else
        echo "==> [2/3] 跳过业务仓库 git pull（--no-pull，按当前 checkout 构建）"
    fi
    echo ""
    echo "  --- compose build stock-info-image（context=$STOCK_INFO_HOST_PATH）---"
    compose_build stock-info-image
    echo ""
    echo "  --- compose build hermes-trigger-image（context=./backend/task-web/trigger）---"
    compose_build hermes-trigger-image
    check_task_web_business_env
elif [[ "$TARGET" == "task-web" ]]; then
    echo ""
    echo "==> [2/3] side=frontend：跳过业务仓库更新与 stock-info / hermes-trigger 镜像构建"
fi
echo ""
if $USE_BUILDX && [[ -n "$FRONTEND_APPS" ]]; then
    ensure_buildx_builder "$BUILDX_BUILDER"
fi
if [[ -n "$BACKEND_SERVICES" ]]; then
    if $COLD; then
        echo "==> [2/3] compose build backend（--cold）"
    else
        echo "==> [2/3] compose build backend（热构建）"
    fi
    for svc in $BACKEND_SERVICES; do
        echo "  --- compose build $svc ---"
        compose_build "$svc"
    done
fi
if [[ -n "$FRONTEND_APPS" ]]; then
    if $LEGACY_FRONTEND; then
        echo "==> [2/3] 前端 legacy 容器镜像（--legacy-frontend，回滚模式）"
        for app in $FRONTEND_APPS; do
            echo "  --- buildx build ${app}-frontend ---"
            buildx_build_frontend "${app}-frontend"
        done
    else
        if $COLD; then
            echo "==> [2/3] 前端静态导出（--cold）"
        else
            echo "==> [2/3] 前端静态导出"
        fi
        for app in $FRONTEND_APPS; do
            build_static_export "$app"
        done
    fi
fi

# ---- Step 3: restart（--no-build：镜像已由上一步 buildx/compose 打好，禁止 compose 再用旧名偷偷重建） ----
# 回滚模式下前端重新算容器服务，跟着一起 up
UP_SERVICES="$BACKEND_SERVICES"
if $LEGACY_FRONTEND && [[ -n "$FRONTEND_APPS" ]]; then
    for app in $FRONTEND_APPS; do
        UP_SERVICES="$UP_SERVICES ${app}-frontend"
    done
fi

echo ""
if [[ -n "$UP_SERVICES" ]]; then
    echo "==> [3/3] docker compose up -d --force-recreate --no-build"
    cleanup_conflicting_containers "$UP_SERVICES"
    docker compose "${COMPOSE_ARGS[@]}" up -d --force-recreate --no-build $UP_SERVICES
else
    echo "==> [3/3] 无后端容器变更（本次只做前端静态导出）"
fi

# ---- legacy 前端容器下线 ----
# 静态化后前端容器已无用途（nginx 不再 proxy 到它们），留着只是空跑吃内存；
# 而且显式点名会重新启用 legacy-frontend profile，所以部署该 app 时一并清掉。
# side=backend 也会清：该 app 的前端同样已是静态产物。
# 回滚模式（--legacy-frontend）不清，前端容器要留着跑。
CLEANUP_APPS="$FRONTEND_APPS"
if $LEGACY_FRONTEND; then
    CLEANUP_APPS=""
elif [[ -z "$CLEANUP_APPS" && "$TARGET" != "all" ]]; then
    CLEANUP_APPS="$TARGET"
fi
if [[ -n "$CLEANUP_APPS" ]]; then
    echo ""
    echo "==> 清理 legacy 前端容器（静态化后由 nginx 直接 serve）"
    for app in $CLEANUP_APPS; do
        stop_legacy_frontend "$app"
    done
fi

# ---- 验证状态 ----
echo ""
echo "============================================================"
echo "部署完成。当前容器状态："
echo "============================================================"
if [[ -n "$BACKEND_SERVICES" ]]; then
    docker compose "${COMPOSE_ARGS[@]}" ps $BACKEND_SERVICES
else
    echo "（本次无后端容器变更）"
fi
if [[ -n "$FRONTEND_APPS" ]]; then
    echo ""
    echo "前端静态产物（nginx 直接 serve，无需容器）："
    for app in $FRONTEND_APPS; do
        echo "  $app → nginx/html/pw/$app（$(find "nginx/html/pw/$app" -type f 2>/dev/null | wc -l) 个文件）"
    done
fi

# ---- 静态产物完整性自检 ----
echo ""
check_static_artifacts || true

# ---- tail logs ----
if $DO_TAIL && [[ -n "$BACKEND_SERVICES" ]]; then
    echo ""
    echo "============================================================"
    echo "tail logs（Ctrl+C 退出，不会停止容器）："
    echo "============================================================"
    docker compose "${COMPOSE_ARGS[@]}" logs -f --tail 50 $BACKEND_SERVICES
fi
