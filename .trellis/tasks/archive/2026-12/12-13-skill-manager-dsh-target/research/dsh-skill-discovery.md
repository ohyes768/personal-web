# DSH 本机 Skill 发现机制（NAS，2026-12-13 实测）

只读调研，未改动 DSH 配置或 profile。版本与路径均为本机实际值。

## 安装与运行时

| 项 | 值 | 证据 |
| --- | --- | --- |
| 主机 | `n100-nas`（本次会话所在机器即 NAS） | `hostname` |
| DSH 包 | `@deepseek-ai/dsh` 0.2.2-rc.5 | `/home/ohyes768/apps/dsh/node_modules/@deepseek-ai/dsh/package.json` |
| `DSH_PROFILE` | `web` | 环境变量 |
| `DSH_INSTALL_DIR` | `/home/ohyes768/apps/dsh/node_modules/@deepseek-ai/dsh` | 环境变量 |
| `DSH_PROFILE_DIR` | `/home/ohyes768/.dsh/profiles/web` | 环境变量 |
| DSH 配置根 | `/home/ohyes768/.dsh`（`$DSH_HOME` 默认 `~/.dsh`） | `~/.dsh` 目录内容 |
| profiles | `web`、`desktop`，两者目录下**都没有** `skills` 子目录 | `ls ~/.dsh/profiles/*` |
| 用户 Skill 根 | `~/.dsh/skills`，当前只有一个实体目录 `hk-ipo-helper` | `ls ~/.dsh/skills` |

结论：NAS 上 web / desktop 两个 profile 共用同一个 DSH 配置根，因此**一个 `dsh` 目标即可覆盖两个 profile**。

## 发现规则（`@deepseek-ai/dsh-skill-filesystem`）

来源：`node_modules/@deepseek-ai/dsh-skill-filesystem/README.md` 与 `src/index.ts`。

### 根与优先级

| Rank | 来源 | 路径 |
| --- | --- | --- |
| 100 | `project-dsh` | `<projectRoot>/.dsh/skills` |
| 200 | `project-agents` | `<projectRoot>/.agents/skills` |
| 300 | `custom` | `Config.customSkillDirs` |
| 400 | `user-dsh` | `<dshHome>/skills` ← 本任务的目标根 |
| 500 | `user-agents` | `<agentsHome>/skills`（`~/.agents/skills`） |
| 600 | `bundled` | `bundledSkillDir` |

- 用户 DSH 根会跳过 `.system` 子目录（README「Roots and priority」）。
- 重名解析（`@deepseek-ai/dsh-skill` README「Duplicate resolution is first-wins」）：更近的 layer 直接遮蔽更远的 layer；同一 layer 内按 rank、provider 注册顺序、provider 内部顺序，先到者胜，被遮蔽者只记日志。README 另述「Project entries outrank runtime entries, which outrank user entries」。
  - 含义：同步进去的 Skill 若与项目根、custom 根或 preset/runtime 自带 Skill 的 **frontmatter `name`** 重名，会被静默遮蔽。

### Skill 形态与 frontmatter

- 只发现根下**顶层**的目录 bundle `<name>/SKILL.md` 或平铺文件 `<name>.md`；嵌套的 `**/SKILL.md` 故意不发现（README「Skill format」）。
- frontmatter 必须有 `name` 与 `description`；`name` 必须 kebab-case，正则为 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（`@deepseek-ai/dsh-skill/src/index.ts:21`、`dsh-skill-filesystem/src/index.ts:834`）。
- 可选键：`whenToUse`、`metadata`、`disable-model-invocation`、`user-invocable`；后两者走严格布尔文法，非法拼写或非布尔值会让**整条 Skill 被丢弃**并告警。
- 不满足条件的条目：`parseSkillFile` 打 `warn` 后返回 `undefined`（`src/index.ts:811-844`），**模型目录里完全看不到**，也没有逐条诊断。
- 目录名不要求等于 frontmatter `name`；目录名只用于定位 `<name>/SKILL.md`。

### 软链接支持（关键）

- 目录条目分类：`nodeEntryKind` 对 symlink 条目 `stat` 后判 directory / file，失败只告警并跳过（`src/index.ts:913-929`）。
- 读取：`readSkillText` 走 `realpath` 后 `readFile`（`src/index.ts:860-874`）；走 `ctx.fs` 服务时用 `fs.resolve` + `fs.stat`，类型必须是 `file`。
- README 明确：「Catalog entries and loaded skills expose the resolved instruction-file path, so symlinked directories and flat files can open as regular-file previews. Reload locators and resource bases retain the discovered paths, including symlinks.」
- 目录 bundle 与 body 生命周期分离：发现时只解析 frontmatter，每次 load 重新读文件，所以**改 body 无需版本或缓存失效**。

### 监听与失效

- Chokidar：`persistent: true`、`ignoreInitial: true`、`depth: 1`、`followSymlinks: config.watchFollowSymlinks ?? true`、`atomic: true`、`awaitWriteFinish`（`src/index.ts:497-512`、`639`）。
- 相关事件判定 `isRelevantWatchEvent`（`src/index.ts:676-693`）：根自身的 `addDir/unlinkDir`；一层子项的 `addDir/unlinkDir` 或 `.md` 文件事件；二层且名为 `SKILL.md` 的非目录事件。`references/`、`scripts/` 等资源子树变化不触发。
- 事件触发 provider 失效，下一次模型步骤重新收集目录（README「Change detection」）。根不存在时会从最近的已存在祖先逐段探测。
- `dsh-skill` 侧收集结果按 cwd / scope chain / revision 缓存（`@deepseek-ai/dsh-skill` README），因此**如果监听事件漏掉，目录会保持旧缓存**——这是实现后必须实测的一项（见 design.md 的验证清单）。

### 对 skill-manager 的直接影响

1. 链接形态 `${DSH_ROOT}/${skill-id}` → `<skill-id>/SKILL.md`，正好是 DSH 需要的顶层 bundle；skill-manager 已校验源目录含 `SKILL.md`。
2. DSH 的目录名不参与命名，frontmatter `name` 才是目录名；skill-manager 的 `SKILL_ID_PATTERN`（`^[a-z0-9][a-z0-9-]{0,62}$`）与之兼容，但**源 SKILL.md 里的 `name` 可能是中文或缺 `description`**（Hermes 侧 `registry.sync_local` 允许 `name: 新技能`），这类 Skill 在 DSH 里会静默消失 → 需要预检。
3. skill-manager 的发布是「临时 symlink + `os.replace`」原子替换：临时名 `.{skill_id}.{uuid}.next` 是点前缀目录，DSH 不跳过点目录（只跳 `.system`），但它没有 `SKILL.md`，会被当作缺失路径静默忽略；正式链接落位产生一层 `addDir` 事件 → 相关。
4. 容器以 root 写、DSH 以 `ohyes768` 读：root 属主的符号链接对 DSH 可读（与现有 Hermes 链接一致）。

## 未核实 / 留待实测

- `os.replace` 覆盖已有链接时 Chokidar 是否稳定产出相关事件（`atomic: true` 对目录行为）——实现后用真实发布验证「不重启 DSH 即出现在目录」。
- `ctx.fs` 文件系统服务在本机是否挂载、其 `resolve` 对符号链接的行为（README 与 `nodeEntryKind` 表明支持，但未在本机逐条验证）。
