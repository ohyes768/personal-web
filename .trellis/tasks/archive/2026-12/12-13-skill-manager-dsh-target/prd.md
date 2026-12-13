# skill-manager 增加 NAS DSH 软链接同步目标

## 目标

skill-manager 现在只把已登记 Skill 软链接到 Hermes 的两个安装目标（默认 `hermes` 与 `hermes:profile:ohyes768`）。本任务增加一个**固定的 NAS DSH 目标 `dsh`**，把同一批 Skill 源以软链接同步到 `~/.dsh/skills`，使 NAS 上的 DSH（`web` / `desktop` 两个 profile 共用同一 DSH 配置根）直接加载同一份源内容，不做拷贝、不做版本快照。

根目录已与用户确认用 `~/.dsh/skills`（DSH 的 `user-dsh` 根），不用 `~/.agents/skills`（已被 Hermes 的 lark-* 链接占用，归属不清），也不新增 `customSkillDirs`。

## 需求

- R1 · **固定目标 `dsh`**。根目录由部署 env `SKILL_MANAGER_DSH_SKILLS_ROOT` 授权，缺省 `/home/ohyes768/.dsh/skills`；容器按宿主同路径读写 bind mount（`create_host_path: false`）。`dsh` 不提供网页新增、改名、删除；默认安装目标仍是 `hermes`。
- R2 · **与 Hermes link 目标同语义**。链接固定为 `${DSH_ROOT}/${skill-id}`，指向受控源（源库或 GitHub 缓存）；同目录临时链接 + `os.replace` 原子替换；目标位置被普通目录/文件占用、或已有链接指向受控根之外时，该项 blocked，不触碰其他项；下架只删除指向受控根的受管链接，绝不 `rmtree`。
- R3 · **授权真源与降级**。env 只在一次性迁移中 seed `dsh` 行；之后以 DB 行（`managed` / `removed_at` / `last_root`）为授权真源，env 不再覆盖。env 路径与 DB `last_root` 不一致、根被符号链接重定向、根缺失或不可读写时，`dsh` 目标降级为「不可用」并给出原因，**不写任何文件、不阻断服务启动**。
- R4 · **DSH 兼容性预检**。DSH 会静默丢弃 frontmatter 缺 `name`/`description` 或 `name` 非 kebab-case 的 Skill。对 `dsh` 目标，这类 Skill 在计划预览与发布执行阶段都标记为 blocked 并写明原因，避免「发布成功但 DSH 里看不到」。预检只拦截明确违规，不因解析歧义误拦。
- R5 · **既有契约对 `dsh` 同样生效**。共享仓库缓存影响范围（`affected_installations`）、计划指纹与 `stale_plan` 复验、批量上限（100 Skill / 20 目标 / 500 组合）、管理密码边界、目标根与源/缓存/state 不重叠校验，对 `dsh` 与 Hermes 目标一致。导出目标（`windows-codex` / `windows-claude`）行为不变；`dsh` 不可用于导出。
- R6 · **前端**。目标选择器能选中 `dsh`，显示为固定只读目标（不可编辑/删除），provider 标签为 `DSH`；页面里按目标 id 手写判断 Hermes 的地方改用统一的 `isInstallTarget`。
- R7 · **部署与测试同步**。`docker-compose.nas.yml`、`.env` 注释与 `tests/test_deployment_files.py` 的挂载白名单同步更新；后端全量 `pytest` 与前端类型 / lint / 单测保持通过。

## 验收

| 需求 | 验收场景 |
| --- | --- |
| R1 | 未设置 `SKILL_MANAGER_DSH_SKILLS_ROOT` 时行为与现在完全一致（无 `dsh` 目标）。设置后 `GET /api/skills/install-targets` 出现 `dsh`，`install_path` 为 `/home/ohyes768/.dsh/skills`，`editable=false`、`deletable=false`；对其调用 POST/PATCH/DELETE 返回 `reserved_target`。 |
| R2 | 对一个 local Skill 与一个 GitHub Skill 发布到 `dsh`：`~/.dsh/skills/<skill-id>` 是指向受控源的软链接，deployment 记为 active。`~/.dsh/skills/hk-ipo-helper`（已有实体目录）同名发布时该项 blocked，其他项照常。已有越界链接的目标项 blocked 且链接原样保留。 |
| R3 | 把 env 根改成另一目录后重启：`dsh` 在 catalog 中 `available=false` 且带原因，发布/安装请求返回 `target_unavailable`，目标目录无任何新增文件；改回原路径后恢复。重启不会用 env 覆盖 DB 中已 seed 的行。 |
| R4 | 构造 frontmatter `name: 新技能`（或缺 `description`）的源：对 `dsh` 的计划项为 `blocked` 且原因说明 DSH 不兼容；同一 Skill 对 Hermes 目标仍可正常发布。直接调用 `POST /api/skills/publish` 同样被拦。已发布的不兼容链接仍可下架。 |
| R5 | 同一仓库缓存版本变化时，`affected_installations` 包含 `dsh` 的 active 部署；计划生成后改动目标链接再提交 → `409 stale_plan`；`dsh` 传入导出接口 → `400 invalid_target_kind`。 |
| R6 | 前端目标下拉里能选到 `DSH · default`，管理面板中该目标没有改名/删除入口；默认选中目标仍为 Hermes。 |
| R7 | `docker compose config` 中新增挂载为同路径、`rw`、不自动创建宿主目录；`UV_CACHE_DIR=.uvcache uv run pytest tests/ -v` 全绿；前端 `pnpm exec tsc --noEmit`、`pnpm lint`、单测通过。 |
| 端到端 | 在 NAS 上发布一个兼容 Skill 到 `dsh` 后，**不重启 DSH**，新会话的 skill 目录里能看到并能加载该 Skill；下架后目录里消失，源目录与 Hermes 链接均未受影响。 |

## 首版范围外

- 按 DSH profile 隔离（`customSkillDirs`、独立 `DSH_HOME`）与多个 DSH 根。
- DSH 侧任何配置改动（profile、插件、preset）。
- Windows 侧 DSH。
- 同一 DSH 根内 frontmatter `name` 重名的检测与提示（先记录，实现后视需要追加）。
- 把 DSH 目录里既有的实体 Skill（如 `hk-ipo-helper`）纳入纳管或迁移。
