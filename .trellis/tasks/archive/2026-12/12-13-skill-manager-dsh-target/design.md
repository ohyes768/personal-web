# 设计：skill-manager 增加 NAS DSH 软链接同步目标

## 1. 现状（已核对代码）

### 1.1 目标模型是 Hermes 专用

| 位置 | 现状 |
| --- | --- |
| `backend/skill-manager/src/models.py:30-36` | `INSTALL_TARGET_PATTERN = ^hermes(?::profile:[a-z0-9][a-z0-9-]{0,62})?$`；`is_install_target()` 只认 `hermes` 与 `hermes:profile:*` |
| `backend/skill-manager/src/models.py:32` | `PublishTargetId` 同样只允许 hermes 系 + `windows-codex` / `windows-claude` |
| `backend/skill-manager/src/models.py:49` | `InstallTarget.provider: Literal["hermes"]` |
| `backend/skill-manager/src/models.py:83-84` | `target_kind()`：install target → `link`，其余 → `export` |
| `backend/skill-manager/src/services/targets.py:70-95` | `root()`：`hermes` 走 env 固定根，其余走 `hermes_profiles_root/<profile>/skills`；统一校验 `resolve()` 与 DB `last_root` 一致、目录可读写 |
| `backend/skill-manager/src/services/targets.py:110-111` | `editable()` 只对 profiles 根下的非默认目标为真 |
| `backend/skill-manager/src/services/publisher.py:294-300` | `_target_root()` 用 `target_kind(target) == "link"` 把关，之后的原子替换（`:244-273`）、占用/越界拦截（`:275-290`）、下架（`:188-240`）与目标种类无关 |
| `backend/skill-manager/src/api/routes.py:257-262` | `_require_target_kind()` 是发布/安装/导出的统一分类闸门 |
| `backend/skill-manager/src/services/install.py:56-71` | `affected_installations()` 用 `is_install_target()` 过滤，共享缓存影响范围自动跟随 |
| `backend/skill-manager/src/services/migration.py:105` | 启动重发布同样用 `is_install_target()` |

结论：**发布链路的绝大部分逻辑与目标种类无关**，只要让 `dsh` 通过分类闸门并给 `TargetResolver` 一条固定根分支即可。

### 1.2 授权模型（spec 约束）

`.trellis/spec/backend/skill-manager/backend/profiles.md` 明确：

- 「env 每次启动重种目标」是 **Wrong**；「一次性受信任 seed，操作时 live 读取 managed/tombstone/revision」是 **Correct**。
- 分类必须用 `is_install_target()`，不得用固定集合补集，也不得用 `TargetKey` 枚举解析。
- 默认 `hermes` 只读、固定、不可删除；根变更且有 active 记录时阻止。

### 1.3 一次性迁移的坑

`backend/skill-manager/src/db.py:219-227` 的 `initialize_install_targets()` 在 `state_migration` 已有 `install_targets_ui_v1` 时**直接 return**。线上库已有该标记，所以新增 env 目标不会自动入库、也不会置 `managed=1` —— 必须加一个新的迁移 id。

### 1.4 部署白名单是等值断言

`backend/skill-manager/tests/test_deployment_files.py:22-29` 的 `BACKEND_ALLOWED_MOUNTS` 与 `:121-127` 的 `assert normalized == BACKEND_ALLOWED_MOUNTS` 是**集合相等**；`_volume_lines()`（`:80-94`）要求 long syntax 的 bind 必须带 `create_host_path: false`。新增挂载必须同步改白名单。

## 2. DSH 侧事实（详见 `research/dsh-skill-discovery.md`）

- NAS 上 `web` / `desktop` 两个 profile 共用 `~/.dsh`；`~/.dsh/skills` 是 `user-dsh` 根（rank 400）。
- 顶层 `<name>/SKILL.md` 目录 bundle，**软链接目录受支持**（`stat` 判类型、`realpath` 读文件、Chokidar `followSymlinks` 默认 true）。
- frontmatter 必须有 kebab-case `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）与 `description`，否则**整条静默丢弃**（只有 warn 日志）。
- 重名 first-wins：项目根 / custom 根 / preset-runtime 优先于 `user-dsh`。
- 目录收集结果按 revision 缓存，靠监听事件失效 → 「不重启 DSH 即生效」需要实测。

## 3. 设计决策

### D1 · 目标 id 与分类

- 新增固定 id `dsh`（单根，覆盖 web + desktop 两个 profile）。不做 `dsh:profile:*`：DSH 配置根下没有 profile/skills 两级结构，且 spec 的 profiles 授权模型是 Hermes 专用。
- `INSTALL_TARGET_PATTERN` → `^(hermes(?::profile:[a-z0-9][a-z0-9-]{0,62})?|dsh)$`；`PublishTargetId` 追加 `dsh`。
- `is_install_target()` 增加 `target == "dsh"`；`target_kind()` 因此返回 `link`，发布/安装/导出闸门自动放行发布、拒绝导出。
- `InstallTarget.provider` 扩为 `Literal["hermes", "dsh"]`；`catalog()` 改为传 `row.get("provider", "hermes")`（DB 列 `provider` 默认 `'hermes'`，`db.py:29-30`）。
- 不动 `TargetKey` 枚举（spec 明确禁止用它解析）。

### D2 · 配置

`src/config.py` 新增可选字段 `dsh_skills_root: Path | None`，env `SKILL_MANAGER_DSH_SKILLS_ROOT`。

启动校验（与 hermes targets 同口径，**不 mkdir**）：

- 必须是绝对路径；保存 `absolute()` 形式以便运行期检测符号链接重定向（与 `config.py:96-97` 同理）。
- `resolve()` 后不得与 `skills_source_root` / `github_skill_cache_root` / `state_dir` 互相包含，也不得与任一 hermes target 根或 `hermes_profiles_root` 互相包含。
- 设置了 `targets_mount_root`（本地 dev）时必须位于其内。
- 目录是否存在留到 `TargetResolver.root()` 判定（缺失 → 目标不可用），与现有 hermes 目标一致。

未设置该 env 时，不产生 `dsh` 目标，行为与现在完全一致。

### D3 · DB：一次性 seed

新增 `SkillStateStore.initialize_dsh_target(root: Path, name: str)`，用新的迁移 id `dsh_target_v1`：

- 迁移行不存在时：插入/更新 `install_target(id='dsh', provider='dsh', profile_name='default', name='NAS DSH', last_root=str(root.resolve()), managed=1)`，写 `target_config_history` 审计，插入迁移行。
- 迁移行已存在时：**什么都不做**（不重种、不覆盖 `name`、不复活）。
- 已有同 id 行但 `last_root` 不同：保持原行不动、记审计（不静默改授权）。
- 由 `TargetResolver.__init__` 在 `operation_lock` 下调用（与现有 `initialize_install_targets` 一致）。

后续若要合法迁移 DSH 根，需要显式的新迁移或人工改库；本版不做自动跟随（宁可不可用，也不写入意料之外的目录）。

### D4 · TargetResolver

- `__init__`：保存 `self.dsh_root = settings.dsh_skills_root`（未 resolve 的配置路径）与 `self.dsh_resolved`；有配置时调用 D3 的 seed。
- `root('dsh')`：
  - env 未配置 → `TargetUnavailable('DSH 目标未配置')`。
  - DB 行不存在 / `managed=0` / `removed_at` 非空 → `TargetUnavailable`。
  - 根本身是符号链接 → `TargetUnavailable('DSH skills 目录发生符号链接重定向')`（对齐 `profile_path()` 的做法）。
  - `root.resolve() != Path(row['last_root'])` 或 `str(expected) != row['last_root']` → `TargetUnavailable('DSH 目标目录已变化，请恢复原目录')`。
  - 非目录或缺 R/W/X → `TargetUnavailable(...)`。
  - 通过则返回 `root.resolve()`。
- `editable()` 对 `dsh` 恒为 False；`create()` / `mutate()` 收到 `dsh` → `TargetConfigError('reserved_target', ...)`。
- `catalog()`：env 未配置且 DB 无行 → 不列出；DB 有行但 env 未配置/不一致 → 列出且 `available=false` + 原因。
- `fingerprint()`、`profiles()` 不变。

**与默认 `hermes` 的有意差异**：env 与 DB 不一致时 `dsh` 降级为不可用，而默认 `hermes` 是启动即 `ValueError`（`targets.py:41-43`）。理由：`dsh` 是可选目标，不应让整个服务因一个可选根漂移而起不来；降级后没有任何写权限，安全边界不降低。此差异提请评审确认。

### D5 · 发布 / 下架

`publisher.py` 不改。`dsh` 走与 Hermes 完全相同的路径：临时链接 `.{skill_id}.{uuid}.next` → `os.replace` 原子替换 → 写 deployment/history；普通目录占用（如已存在的 `hk-ipo-helper`）与越界链接一律 blocked；下架只 `unlink` 指向受控根的链接。

`migration.republish_active_github_skills()` 因为用 `is_install_target()`，会自动把 `dsh` 的 active GitHub 链接纳入启动重发布 —— 符合预期，无需改动。

### D6 · DSH 兼容性预检

新增 `src/services/dsh_compat.py`：`dsh_compat_issue(source: Path) -> str | None`。

规则（只拦明确违规，避免误拦）：

1. `<source>/SKILL.md` 首行必须是 `---`，且存在闭合 `---`。
2. `name` 存在且匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（去掉成对引号后比较）。
3. `description` 存在且非空。
4. 取值是 YAML 块标量指示符（`|`、`>` 及其变体）时：`description` 视为存在；`name` 视为不合法（块标量不可能是 kebab 名）。

实现复用 `registry.parse_skill_md_frontmatter()`（`registry.py:56-82`，只读前 4096 字节的单行标量解析），**不引入 PyYAML**（当前依赖只有 fastapi / uvicorn / pydantic）。与 DSH 的真实 YAML 解析存在差异是已知风险：预检只做保守拦截，DSH 仍是最终裁判，端到端验收覆盖。

接入点：

- `routes._plan_one()`：`target == 'dsh'` 时先做预检，不通过 → `PlanItem(action='blocked', reason='DSH 不兼容：…')`。
- `routes._publish_one()`：同样前置拦截，保证不经计划直接发布也拦得住。
- 安装流程（`InstallManager`）复用 `_plan_one` 产出的 blocked 项，`_execute` 对 blocked 项直接跳过；源内容变化会被 `source_state()` 的 `dir_hash` 判为 `stale_plan`，不会出现「预览通过、执行时已不兼容」。
- 下架不受预检影响（已发布的不兼容链接仍可移除）。

**待评审的替代方案**：只告警不拦截（允许发布成功但 DSH 里看不到）。本设计选拦截，因为静默丢弃对使用者等同于「发布失败却显示成功」。

### D7 · 部署

`docker-compose.nas.yml` 的 `skill-manager-backend`：

```yaml
      - type: bind
        source: ${DSH_SKILLS_HOST_PATH:-/home/ohyes768/.dsh/skills}
        target: ${DSH_SKILLS_HOST_PATH:-/home/ohyes768/.dsh/skills}
        bind:
          create_host_path: false
```

environment 增加 `SKILL_MANAGER_DSH_SKILLS_ROOT=${DSH_SKILLS_HOST_PATH:-/home/ohyes768/.dsh/skills}`。

- 源库与 GitHub 缓存已是同路径挂载，所以链接字符串在容器与宿主两侧都成立。
- `tests/test_deployment_files.py` 的 `BACKEND_ALLOWED_MOUNTS` 追加 `"${DSH_SKILLS_HOST_PATH}:${DSH_SKILLS_HOST_PATH}:rw"`；`test_skill_manager_exposes_required_mounts` 视需要加入该变量。
- `docs/skill-manager-nas-setup.md` 增补 env 与挂载说明。
- 宿主目录 `~/.dsh/skills` 已存在；缺失时容器启动失败（不自动创建），与现有 Hermes 挂载一致。

### D8 · 前端

| 文件 | 改动 |
| --- | --- |
| `apps/skill-manager/src/lib/targets.ts:1-2` | `LinkTargetKey` 增加 `'dsh'`；`isInstallTarget()` 认 `dsh` |
| `apps/skill-manager/src/lib/installTargets.tsx:7,24` | `provider: 'hermes' \| 'dsh'`；`installTargetLabel` 兜底文案 |
| `apps/skill-manager/src/components/ProfileScopePicker.tsx` | `PROVIDER_LABEL` 增加 `dsh: 'DSH'` |
| `apps/skill-manager/src/app/page.tsx:575` | 手写的 `target === 'hermes' \|\| target.startsWith('hermes:profile:')` 改用 `isInstallTarget` |
| `apps/skill-manager/src/components/InstallTargetManager.tsx` | 固定目标只读展示（沿用 `editable/deletable` 标记），补测试 |

默认选中目标保持 `hermes`（`page.tsx:146`）。

## 4. 数据流（发布到 `dsh`）

```
UI 选 dsh 目标
  → POST /api/skills/install/preview
      _require_target_kind('dsh','link')            # models 分类
      TargetResolver.root('dsh')                    # env ↔ DB 一致性 + 可读写
      _plan_one(...) → dsh_compat_issue(source)     # frontmatter 预检
      TargetResolver.fingerprint('dsh', skill_id)   # 根 inode + 链接状态
  → POST /api/skills/install {plan_id, request_id, password}
      复验 source_state / fingerprint / affected_installations
      Publisher.publish → 临时链接 → os.replace → deployment + history
  → ~/.dsh/skills/<skill-id>  (symlink → /home/ohyes768/skills/... 或 github-skills/repos/...)
  → DSH Chokidar 一层 addDir 事件 → 目录失效 → 下次模型步骤可见
```

## 5. 错误矩阵（新增部分）

| 条件 | 结果 |
| --- | --- |
| 未设置 `SKILL_MANAGER_DSH_SKILLS_ROOT` 且 DB 无行 | 不列出 `dsh`；其余行为不变 |
| env 根与 DB `last_root` 不一致 / 根是符号链接 / 缺失 / 不可读写 | catalog `available=false` + 原因；发布/安装 `400 target_unavailable`；无任何写操作 |
| 对 `dsh` 调用目标 CRUD | `400 reserved_target` |
| 目标位置已有普通目录（如 `hk-ipo-helper`）或越界链接 | 该项 blocked，其他项继续 |
| 源 frontmatter 缺 `name`/`description` 或 `name` 非 kebab-case | 对 `dsh` 的计划项与发布项 blocked，原因写明 DSH 不兼容；对 Hermes 目标不受影响 |
| `dsh` 传入导出接口 | `400 invalid_target_kind` |
| 预览后目标链接/根/源内容变化 | `409 stale_plan` |

## 6. 测试清单

后端（真实符号链接，沿用 `requires_symlink` 标记）：

- `tests/test_config.py`：`dsh_skills_root` 相对路径、与源/缓存/state/hermes 根/profiles 根重叠、缺 `targets_mount_root` 包含 → Settings 校验失败；未设置时不受影响。
- `tests/test_db.py`：`dsh_target_v1` 只 seed 一次；二次启动不覆盖 `name`/不重种；已有不同 `last_root` 的行不被改写。
- `tests/test_targets.py` / `tests/test_target_ui.py`：`root('dsh')` 正常解析；根为符号链接被拒；env 与 DB 不一致 → 不可用且原因可读；`editable/deletable` 为假；CRUD → `reserved_target`。
- `tests/test_profiles.py`：`dsh` 与两个 Hermes 目标并存时的 add/update/unchanged、独立下架、共享缓存影响范围含 `dsh`、stale 失效。
- `tests/test_api.py`：安装预览 `target_ids=['dsh']`；不兼容 frontmatter 在 plan 与 publish 两条路径都被拦；导出接口拒绝 `dsh`。
- `tests/test_deployment_files.py`：白名单与必需挂载断言。

前端：`lib/targets.test.ts`、`components/InstallTargetManager.test.ts`、`components/ProfileScopePicker` 标签、`app/page.tsx` 的共享缓存提示改用 `isInstallTarget`。

## 7. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| Chokidar 对 `os.replace` 的目录事件漏报 / 收集缓存未失效，导致「发布了但 DSH 看不到」 | 端到端实测必做；若不稳定，先确认 DSH 侧 `watchFollowSymlinks` 配置，再评估发布后 touch 或提示重启（本版不改 DSH 配置） |
| frontmatter `name` 与 preset/runtime/project 根重名被静默遮蔽 | 文档说明 + 验收时选一个不重名的 Skill；重名检测列为范围外后续项 |
| 预检解析与 DSH YAML 解析差异（引号、块标量、多行） | 只拦明确违规；规则与差异写进代码注释与本文件；端到端验证 |
| 容器以 root 写，链接属主 root | DSH 以 `ohyes768` 读 root 属主链接无碍（与 Hermes 现状一致）；验收时确认 |
| GitHub 缓存更新即时影响 DSH（无版本快照） | 与 Hermes 相同语义，README 已有说明；不做额外快照 |
| 可选目标导致服务启动失败 | 已选降级而非硬失败（见 D4） |

回滚：从 compose 移除挂载与 env（或只 unset env）→ `dsh` 目标不可用，Hermes 目标不受影响；`~/.dsh/skills` 中已存在的链接**不会被自动清理**，需先在管理台下架再停用，或手工删除；DB 行保留但因 env 缺失不授予写权限。

## 8. 备选方案与取舍

| 方案 | 取舍 |
| --- | --- |
| `~/.agents/skills`（rank 500） | 已被 Hermes 的 lark-* 链接指向，归属不清；优先级低于 `user-dsh` |
| DSH `customSkillDirs` 指向新目录 | rank 300 更优先、隔离更好，但需要改 DSH profile 配置（本次明确不改 DSH）并多维护一个目录 |
| 复制 / 导出（export 目标） | 用户明确要软链接；复制会失去「源更新即时生效」 |
| 把 `dsh` 做成可网页新增的 profiles 式目标 | DSH 根没有 profile/skills 两级结构，且会绕过「一次性受信任 seed」的授权模型 |
