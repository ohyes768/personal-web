# 52 机器交接清单（2026-12-09 起，2026-12-10 联调后更新）

NAS 侧代码已全部提交推送并部署（宏观周报转投 `5aeff231`、dividend 通道开关 `ab19feab`、
超时修正 `8938cd81`）。本文档是 52 侧要做的事的**当前状态版**：已完成联调验证的项标注 ✅，
待 52 处理的项标注 🔴。

## 联调状态总览（2026-12-10）

| 链路环节 | 状态 |
|---|---|
| dividend 入队 → task-web 队列 | ✅ 已验证（3 条真实任务入队） |
| 52 claim 领取（逐条 prompt 契约） | ✅ 已验证——52 worker 天然按 claim 的 prompt 执行，无需改造 |
| pi 执行 skill | ✅ 分析完整跑通（601958 金钼股份，16 分钟） |
| 52 回传 → NAS 入库 | ✅ 回传通道正常 |
| dividend 契约校验 | ✅ 闸门正常工作（格式不符被如实拒绝，未污染数据） |
| **52 回传内容格式** | 🔴 **唯一的断点，见下文「已知问题」** |

超时口径（已对齐 3600s）：task-web 评级/估值壳任务 timeout=3600（claim deadline =
3600+300s）；dividend 本地轮询 HERMES_TIMEOUT=3600。首测 30 分钟超时已排除。

---

## 一、宏观周报 worker52 兜底（a-share / bond）

### 背景

task-web 里 `hermes-a-share-macro-impact`（周一 20:00）和 `hermes-bond-macro-impact`
（周一 20:05）已登记 `fallback: worker52`：hermes 限流/配额类失败时自动转投 52 拉取队列。
52 只在兜底时才会被派活。取数端点 `/api/macro/analysis/snapshot` 已在 nginx 豁免 basic
auth（52 只需出站可达 `https://web.duomi77.cn:9443`）。

### 52 要做的

1. **同步两个 skill 到 `/data/skills`**：
   - `skills/finance-macro/a-share-macro-impact-skill`（SKILL.md + references/ + scripts/）
   - `skills/finance-macro/bond-market-macro-impact-skill`（同上，**必须含
     `scripts/verify_report.py`**——三道闸门在 52 侧照常执行）
2. **Python 环境**：脚本全是标准库（urllib/json/ssl），Python 3 直跑即可，无第三方依赖。
3. **网络**：出站可达 `https://web.duomi77.cn:9443`（取数快照端点；两个任务都**不做推送**，
   RSS/看板由 NAS 侧 deliver 统一投递，52 不需要任何凭证）。
4. **执行口径**（prompt 已写明，52 worker 只需照 prompt 干活）：
   - 取数：`python scripts/fetch_snapshot.py --output-dir <固定日期目录>`（目录已存在时
     不重跑 fetch，复用 evidence.json；bond 先写 `claims.json` 并跑 `verify_report.py`
     过闸后才允许定稿）
   - 报告写到 `output/<skill>/<YYYYMMDD>/report.md`，**第一行必须是一级标题**（deliver
     靠这个标题推 RSS）
   - 把 `report.md`（bond 还有 `claims.json`）作为**同名产物回传**；不调用任何推送脚本

### 验证

- NAS 侧对这两条任务手动投 worker52 通道跑一轮（或等真实限流触发）：
  - task-web `/worker52` 页面看到任务被领取、回传成功
  - RSS macro 频道出现报告（标题取自报告一级标题）
  - NAS 看板有该报告（deliver shell 步 `macro_board_push.py` 补投，token 不出 NAS）

⚠️ 注意「已知问题」的回传格式同样影响这两条：报告请以 `report.md` 文件内容作为
artifact 或 final_response 回传，不要回传任务总结。

---

## 二、dividend 分析执行通道（评级 / 估值可切 52）

### 背景

dividend 页面「任务队列」面板新增执行通道开关：本机 Hermes（默认）/ 52 队列。切到 52 后，
评级和估值任务经 task-web 服务间 API 入队，52 claim 到的是**逐条 prompt**（不来自
tasks.yaml 登记内容），结果由 dividend 后端轮询取回并做现有校验落盘。

### 52 要做的

1. **同步两个 skill 到 `/data/skills`**（NAS 源：`skills/investment-analysis/`）：
   - `basic-quality-rating`（当前 4.4.0）
   - `stock-four-level-valuation`（当前 1.4.0，含 `scripts/validate_result.py`、
     `valuation_math.py`）
   - **版本必须与 NAS 完全一致**：dividend 有版本门禁，版本不符直接判失败
2. **Python ≥ 3.12**（评级 skill 明确要求；脚本全部标准库）。
3. **网络**：出站可达 `https://web.duomi77.cn:9443`（task-web claim/result/heartbeat 走
   nginx `/taskweb-api/`，已验证可达）；评级会调东财 F10 接口、估值允许最多两轮联网补查
   （搜索走 SearXNG 远程入口 + token 的既有方式）。
4. **执行口径**：✅ 已实测确认——52 worker 直接使用 claim 返回的 prompt 执行，无需改造。
   估值的「系统指令」（预算 6 次/收口/完成定义）已折进 prompt 正文（「执行纪律」一节），
   52 不需要额外处理。

### 验证（NAS 侧操作步骤）

- 页面切到「52 队列」→ 选一只股票发起评级：
  - `/worker52` 页面出现 `dividend` 来源徽章的任务并被领取 ✅ 已验证
  - dividend 队列面板条目显示「52 执行中」，完成后报告可读、评级落盘
- 同样跑一只估值（17 字段契约校验应通过）
- 取消：对 52 执行中的条目点取消 → task-web 侧 cancelled ✅ 已验证
- 切回「本机 Hermes」确认不受影响

---

## ⚠️ 已知问题（2026-12-10 联调实测，🔴 需要 52 侧修）

**pi 最终回复是叙述性总结，不是 skill 要求的裸 JSON。**

实测（601958 金钼股份评级）：52 侧 pi 完整跑完了分析，但回传的 final_response 是一段
中文总结（"金钼股份为中国钼行业龙头……加权 2.95/5"），而 dividend 契约要求最终回复
是**唯一一条完整 JSON 对象**（11 字段含 report_md，见 basic-quality-rating SKILL.md
输出约束）。dividend 校验闸门如实拒绝了它（`解析失败: output 不是合法 JSON`）——闸门
工作正常，但结果没能入库展示。

可能的根因（52 侧排查）：
1. pi 执行器回传的是"最后一句话"而 skill 交付的 JSON 在更早的消息/文件里——应改为
   回传交付物原文；
2. 或 pi 未遵守 prompt 的输出约束——需要强化。

**推荐修法**：52 worker 在执行结束后，若工作目录存在 `rating.json`（评级）/
`result.json`（估值）或最终 JSON 文件，直接以其文件内容作为 final_response 回传；
文本总结可以丢弃。这是最稳的对接方式，绕开模型最后一句话不可控的问题。

估值任务的对应交付物是 finalize 产出的 `result.json`（17 字段），同样适用。
宏观周报两条同理：以 `report.md` 文件内容回传（或作为 artifact）。

**2026-12-10 已修复（52 侧）**：`/data/worker52/worker.py` 新增 `find_deliverable()`——pi 执行成功后在工作目录递归查找最新的 `rating.json` / `result.json` / `report.md`，找到即以其文件内容覆盖 final_response 并追加为同名 artifact，文本总结丢弃；查找失败时降级按 pi 原文回传。已通过旧运行目录验证查找逻辑，worker 已重启生效。历史运行目录已挪至 `/data/worker52/archive/` 防止误命中。**待 NAS 侧重发一只股票做端到端闭环确认。**

---

## 三、一次性核查项

- [x] ✅ `/data/skills` 同步 4 个 skill：`a-share-macro-impact-skill`、
      `bond-market-macro-impact-skill`、`basic-quality-rating`（4.4.0）、
      `stock-four-level-valuation`（1.4.0）——版本与 NAS 一致（2026-12-10 核验）
- [x] ✅ 52 worker 对 `claim().prompt`（逐条 prompt）的处理——已实测确认无需改造
- [x] ✅ 出站连通性：`web.duomi77.cn:9443`——已验证可达
- [x] ✅ 回传格式：worker.py 已改为交付物文件优先回传（见「已知问题」修复说明，2026-12-10）
- [x] ✅ Python 版本：已装 Python 3.12.16（uv 独立解释器，venv 在 `/data/py312`），
      worker 服务 PATH 已前置 `/data/py312/bin`，skill 脚本调用解析到 3.12；
      worker 本体仍以系统 3.7.9 绝对路径启动，互不影响
- [x] ✅ pi 会话记录：worker 调 pi 已去掉 `--no-session`，会话落
      `/root/.pi/agent/sessions/--data-worker52--/`

## 四、不需要 52 做的

- RSS / 看板 / 任何推送——全部在 NAS 侧 deliver 投递，52 不持有任何凭证
- nginx 豁免、token 配置（`TASK_WEB_ENQUEUE_TOKEN` / `TASK_WEB_QUEUE_TOKEN` 已配置）、
  容器重启、超时参数——都是 NAS 侧已完成的事
