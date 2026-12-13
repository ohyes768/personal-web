"""Task 7 NAS 部署链路静态断言。

直接读取仓库内部署文件文本，验证 Compose 挂载边界、Nginx 路由与
部署脚本映射；不启动容器，纯静态检查。
"""

from pathlib import Path
import re

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
COMPOSE_FILE = REPO_ROOT / "docker-compose.nas.yml"
NGINX_CONF = REPO_ROOT / "nginx" / "web.conf"
DEPLOY_SCRIPT = REPO_ROOT / "scripts" / "deploy-nas.sh"

# skill-manager-backend 允许的完整挂载清单（design 2.2 / R6：仅已授权目录；
# 同路径挂载——两侧同一宿主路径，保证 symlink target 宿主机可解析）。
# 同时支持 compose 文件中的 `${VAR:?…}` 默认值防御语法（3f9d6b5 之前已引入）。
BACKEND_ALLOWED_MOUNTS = {
    "${SKILLS_SOURCE_HOST_PATH}:${SKILLS_SOURCE_HOST_PATH}:rw",
    "${GITHUB_SKILL_CACHE_HOST_PATH}:${GITHUB_SKILL_CACHE_HOST_PATH}:rw",
    "${HERMES_SKILLS_HOST_PATH}:${HERMES_SKILLS_HOST_PATH}:rw",
    "${HERMES_PROFILES_HOST_PATH}:${HERMES_PROFILES_HOST_PATH}:rw",
    "${DSH_SKILLS_HOST_PATH}:${DSH_SKILLS_HOST_PATH}:rw",
    "skill-manager-state:/app/state",
    "./deploy/fastgithub-ca.pem:/etc/ssl/fastgithub-ca.pem:ro",
}


def _normalize_mounts(text: str) -> set[str]:
    # 把 compose 中的 `${VAR:?…}` 防御性默认值规约为 `${VAR}`，再比对。
    return {re.sub(r"\$\{([A-Z_]+)(?::[^}]*)?\}", r"${\1}", m)
            for m in text.splitlines()}


@pytest.fixture(scope="module")
def compose_text() -> str:
    assert COMPOSE_FILE.exists(), f"missing {COMPOSE_FILE}"
    return COMPOSE_FILE.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def nginx_text() -> str:
    assert NGINX_CONF.exists(), f"missing {NGINX_CONF}"
    return NGINX_CONF.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def deploy_text() -> str:
    assert DEPLOY_SCRIPT.exists(), f"missing {DEPLOY_SCRIPT}"
    return DEPLOY_SCRIPT.read_text(encoding="utf-8")


def _service_section(compose_text: str, service: str) -> str:
    """提取 compose 中某个顶级服务的 YAML 段落（到下一个同级键为止）。"""
    lines = compose_text.splitlines()
    start = None
    for i, line in enumerate(lines):
        if line.rstrip() == f"  {service}:":
            start = i
            break
    assert start is not None, f"service '{service}' not found in compose file"
    end = len(lines)
    for j in range(start + 1, len(lines)):
        line = lines[j]
        top_level_key = line and not line.startswith(" ") and line.rstrip().endswith(":")
        sibling_service = (
            line.startswith("  ")
            and not line.startswith("   ")
            and line.rstrip().endswith(":")
        )
        if top_level_key or sibling_service:
            end = j
            break
    return "\n".join(lines[start:end])


def _volume_lines(section: str) -> list[str]:
    """提取服务段落中 volumes: 块内的挂载行（去掉缩进与 '- ' 前缀）。"""
    block = re.search(r"^    volumes:\n(.*?)(?=^    [a-z_]+:|\Z)",section,re.M|re.S)
    if not block:
        return []
    result = []
    entries = re.split(r"^      - ",block.group(1),flags=re.M)[1:]
    for entry in entries:
        if entry.startswith('type: bind'):
            source = re.search(r'^        source: (.+)$',entry,re.M).group(1)
            target = re.search(r'^        target: (.+)$',entry,re.M).group(1)
            assert 'create_host_path: false' in entry
            mode = 'ro' if re.search(r'^        read_only: true$',entry,re.M) else 'rw'
            result.append(f'{source}:{target}:{mode}')
        else:
            result.append(entry.splitlines()[0].strip())
    return result


def test_compose_does_not_mount_docker_sock(compose_text: str):
    # 红线：skill-manager 服务不得挂 docker.sock。
    # 2026-11-07 起收窄到 skill-manager 两个服务：task-web-backend 按方案 B 需要
    # docker.sock 起业务容器（compose 内已有边界注释，NAS 单用户自用环境接受），
    # 全文断言会误伤该服务的合法挂载。
    for service in ("skill-manager-backend", "skill-manager-frontend"):
        assert "/var/run/docker.sock" not in _service_section(compose_text, service)


def test_skill_manager_services_in_base_compose(compose_text: str):
    # skill-manager 已合并到主 compose 文件
    assert "\n  skill-manager-backend:" in compose_text
    assert "\n  skill-manager-frontend:" in compose_text


def test_skill_manager_exposes_required_mounts(compose_text: str):
    # 验证必要的挂载路径变量（兼容 compose 中的 `${VAR:?…}` 防御性写法）
    normalized = re.sub(r"\$\{([A-Z_]+)(?::[^}]*)?\}", r"${\1}", compose_text)
    for variable in ("SKILLS_SOURCE_HOST_PATH", "GITHUB_SKILL_CACHE_HOST_PATH",
                     "HERMES_SKILLS_HOST_PATH", "HERMES_PROFILES_HOST_PATH",
                     "DSH_SKILLS_HOST_PATH"):
        mounts = _volume_lines(_service_section(normalized,"skill-manager-backend"))
        assert any("${"+variable+"}:" in line for line in mounts)


def test_skill_manager_backend_has_only_allowed_mounts(compose_text: str):
    section = _service_section(compose_text, "skill-manager-backend")
    actual_mounts = set(_volume_lines(section))
    # 把 `${VAR:?…}` 与 `${VAR}` 统一为 `${VAR}` 再比对
    normalized = {re.sub(r"\$\{([A-Z_]+)(?::[^}]*)?\}", r"${\1}", m)
                  for m in actual_mounts}
    assert normalized == BACKEND_ALLOWED_MOUNTS


def test_skill_manager_services_and_state_volume_defined(compose_text: str):
    assert _service_section(compose_text, "skill-manager-backend")
    assert _service_section(compose_text, "skill-manager-frontend")
    assert "\n  skill-manager-state:" in compose_text
    # 前端走 127.0.0.1 本地端口映射，与其他前端服务一致
    assert '"127.0.0.1:3008:3008"' in compose_text
    # 后端仅在内部网络暴露 8097
    assert '"8097"' in compose_text


def test_skill_manager_admin_password_only_reaches_backend(compose_text: str):
    backend = _service_section(compose_text, "skill-manager-backend")
    frontend = _service_section(compose_text, "skill-manager-frontend")
    assert "SKILL_MANAGER_ADMIN_PASSWORD" in backend
    assert "SKILL_MANAGER_ADMIN_PASSWORD" not in frontend


def test_nginx_routes_skill_manager(nginx_text: str):
    # 两个 upstream
    assert "server skill-manager-backend:8097" in nginx_text
    assert "server skill-manager-frontend:3008" in nginx_text
    # 三件路由：静态资源、页面、API
    assert "location /skills/_next/static/" in nginx_text
    assert "location /skills" in nginx_text
    assert "location /api/skills/" in nginx_text
    # 列表端点 GET /api/skills 无子路径（前端请求无尾斜杠），需要精确匹配防 404
    assert "location = /api/skills" in nginx_text
    # 静态资源走长缓存
    skills_static_block = nginx_text.split("location /skills/_next/static/")[1]
    assert "immutable" in skills_static_block
    # API 原样转发（后端路由本身是 /api/skills 前缀，不剥前缀）
    api_block = nginx_text.split("location /api/skills/")[1]
    assert "proxy_pass http://skill_manager_backend;" in api_block
    assert "rewrite ^/api/skills/" not in api_block
    # 根聚合页有 /skills 导航链接（位于 nginx/html/index.html）
    home = (REPO_ROOT / "nginx/html/index.html").read_text(encoding="utf-8")
    assert re.search(r'href="/skills/?"', home)


def test_nginx_routes_export_target_collection_and_items(nginx_text: str):
    # Collection uses no trailing slash; item CRUD must reach the same backend.
    for location in ("location = /api/export-targets {", "location /api/export-targets/ {"):
        assert location in nginx_text
        block = nginx_text.split(location, 1)[1].split("}", 1)[0]
        assert "proxy_pass http://skill_manager_backend;" in block
        assert "rewrite" not in block


def test_deploy_script_maps_skill_manager(deploy_text: str):
    # target 校验与 get_services 分支
    assert "fund-select|housing-map|skill-manager" in deploy_text
    # all 组包含两个服务
    assert "skill-manager-backend skill-manager-frontend" in deploy_text
    # buildx 配置
    assert (
        'skill-manager-frontend) echo "apps/skill-manager:apps/skill-manager/Dockerfile:skill-manager-frontend"'
        in deploy_text
    )
    # 帮助文本 target 列表
    assert "skill-manager" in deploy_text


def test_skill_manager_frontend_dockerfile_exists():
    dockerfile = REPO_ROOT / "apps" / "skill-manager" / "Dockerfile"
    assert dockerfile.exists(), "前端镜像构建需要 apps/skill-manager/Dockerfile"
    text = dockerfile.read_text(encoding="utf-8")
    # standalone 惯例 + 端口 3008
    assert ".next/standalone" in text
    assert "3008" in text
    # 红线：前端镜像不接收管理密码（ARG/ENV 均禁止；注释提及变量名无妨）
    assert "ARG SKILL_MANAGER_ADMIN_PASSWORD" not in text
    assert "ENV SKILL_MANAGER_ADMIN_PASSWORD" not in text
