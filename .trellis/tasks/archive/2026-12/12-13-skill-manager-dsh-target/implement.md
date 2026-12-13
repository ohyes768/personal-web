# 执行计划：skill-manager 增加 NAS DSH 软链接同步目标

前置：本文档与 `prd.md`、`design.md`、`research/dsh-skill-discovery.md` 已评审；实现前先 `python3 ./.trellis/scripts/task.py start 12-13-skill-manager-dsh-target`。

约定：每步结束跑一次相关测试；不改动 DSH 侧任何配置；不触碰 Hermes 现有目标与部署语义。

## 步骤 1 · 模型与分类

文件：`backend/skill-manager/src/models.py`

- `INSTALL_TARGET_PATTERN` 追加 `dsh`；`PublishTargetId` 追加 `dsh`。
- `is_install_target()` 认 `dsh`（`target_kind()` 随之返回 `link`）。
- `InstallTarget.provider` 扩为 `Literal["hermes", "dsh"]`。

检查：`uv run pytest tests/test_models.py -v`。

## 步骤 2 · 配置

文件：`backend/skill-manager/src/config.py`

- 新增 `dsh_skills_root: Path | None`（env `SKILL_MANAGER_DSH_SKILLS_ROOT`）。
- 在 `_validate_mounted_roots` 中加入：绝对路径、保存 `absolute()`、与源/缓存/state、任一 hermes target 根、`hermes_profiles_root` 互不包含；`targets_mount_root` 设置时必须位于其内。**不 mkdir、不要求存在**。

检查：新增 `tests/test_config.py` 用例（相对路径 / 各类重叠 / 未设置时不受影响）。

## 步骤 3 · DB 一次性 seed

文件：`backend/skill-manager/src/db.py`

- 新增 `initialize_dsh_target(root, name)`，迁移 id `dsh_target_v1`：不存在时插入 `id='dsh', provider='dsh', profile_name='default', name='NAS DSH', last_root=str(root.resolve()), managed=1` 并写 `target_config_history`；已存在时不做任何事；已有同 id 行且 `last_root` 不同则保持原行并记审计。

检查：新增 `tests/test_db.py` 用例（二次启动不重种、不同 `last_root` 不被改写）。

## 步骤 4 · TargetResolver

文件：`backend/skill-manager/src/services/targets.py`

- `__init__` 保存 `dsh_root`（未 resolve 的配置路径）与 `dsh_resolved`；有配置时在 `operation_lock` 下调用步骤 3 的 seed。
- `root('dsh')`：env 未配置 / DB 行未授权 / 根是符号链接 / `resolve()` 与 `last_root` 不一致 / 非目录或不可读写 → `TargetUnavailable`；通过则返回 `root.resolve()`。
- `editable()` 对 `dsh` 恒 False；`create()` / `mutate()` 对 `dsh` 抛 `TargetConfigError('reserved_target', ...)`。
- `catalog()` 传 `provider`；env 未配置且 DB 无行时不列出，DB 有行但不可用时列出并带原因。

检查：新增/扩展 `tests/test_targets.py`、`tests/test_target_ui.py`（正常解析、符号链接根被拒、env↔DB 不一致降级、只读、CRUD 拒绝）。

## 步骤 5 · DSH 兼容性预检

文件：新增 `backend/skill-manager/src/services/dsh_compat.py`；接入 `backend/skill-manager/src/api/routes.py`

- `dsh_compat_issue(source) -> str | None`：首行 `---` + 闭合 `---`；`name` 匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（去成对引号）；`description` 非空；块标量指示符按 design D6 处理。复用 `registry.parse_skill_md_frontmatter()`，不新增依赖。
- `_plan_one()` 与 `_publish_one()` 在 `target == 'dsh'` 时前置预检，不通过 → blocked + 原因。
- 下架路径不加预检。

检查：新增 `tests/test_api.py` 用例（plan 与 publish 两条路径都拦；同一 Skill 对 Hermes 目标仍可发布；已发布的不兼容链接可下架）。

## 步骤 6 · 回归与共享语义

- `tests/test_profiles.py`：`dsh` 与两个 Hermes 目标并存时的 add/update/unchanged、独立下架、共享缓存影响范围含 `dsh`、stale 失效。
- 导出接口对 `dsh` 返回 `400 invalid_target_kind`。
- 全量：`cd backend/skill-manager && UV_CACHE_DIR=.uvcache uv run pytest tests/ -v`。

## 步骤 7 · 部署文件与文档

- `docker-compose.nas.yml`：`skill-manager-backend` 增加 DSH skills 的 long syntax 同路径 bind（`create_host_path: false`、`rw`）与 `SKILL_MANAGER_DSH_SKILLS_ROOT` env。
- `tests/test_deployment_files.py`：`BACKEND_ALLOWED_MOUNTS` 追加 `${DSH_SKILLS_HOST_PATH}:${DSH_SKILLS_HOST_PATH}:rw`；必需挂载断言按需加入。
- `docs/skill-manager-nas-setup.md`：补充 env、挂载与「不改 DSH 配置」的说明。
- 校验：`docker compose -f docker-compose.nas.yml config --format json`（用独立临时 env 文件，确认同路径、`rw`、不自动创建宿主目录）。

## 步骤 8 · 前端

- `lib/targets.ts`、`lib/installTargets.tsx`、`components/ProfileScopePicker.tsx`、`app/page.tsx`（共享缓存提示改用 `isInstallTarget`）、`components/InstallTargetManager.tsx`（固定目标只读）。
- 检查：`pnpm exec tsc --noEmit`、`pnpm lint`、相关单测。

## 步骤 9 · NAS 端到端验收

1. `./scripts/deploy-nas.sh skill-manager backend`，确认健康检查通过。
2. `GET /api/skills/install-targets`：`dsh` 出现、`install_path=/home/ohyes768/.dsh/skills`、`editable=false`。
3. 发布一个 frontmatter 合规的 Skill 到 `dsh`：`ls -l ~/.dsh/skills/<id>` 为指向受控源的软链接；**不重启 DSH**，新会话目录中可见并可 `skill` 加载。
4. 发布一个 `name` 为中文或缺 `description` 的 Skill：计划项 blocked 且原因可读。
5. 对 `hk-ipo-helper` 同名发布：blocked，`~/.dsh/skills/hk-ipo-helper` 原样保留。
6. 下架：链接消失，源目录与两个 Hermes 链接未受影响。
7. 回归：两个 Hermes 目标发布/下架正常。

## 步骤 10 · 收尾

- 按 `.trellis/workflow.md` 3.3 更新 spec：`.trellis/spec/backend/skill-manager/backend/profiles.md` 增加 DSH 固定目标契约（分类、一次性 seed、降级规则、预检口径）。
- 记录 Hindsight initiative；提交时只暂存本任务相关文件。

## 回滚

移除 compose 挂载与 env（或仅 unset env）→ `dsh` 不可用，Hermes 不受影响。`~/.dsh/skills` 中已存在的链接不会自动清理：先在管理台下架，或手工删除。DB 行保留但因 env 缺失不授予写权限。
