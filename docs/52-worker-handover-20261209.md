# 52 机器交接清单（2026-12-09）

今天有两批改动落到 52 侧。NAS 侧代码已全部提交推送（`5aeff231` 宏观周报转投、`ab19feab` dividend 通道开关），52 需要做的事如下，全部完成并通过验证后才算闭环。

## 一、宏观周报 worker52 兜底（a-share / bond）

### 背景

task-web 里 `hermes-a-share-macro-impact`（周一 20:00）和 `hermes-bond-macro-impact`（周一 20:05）已登记 `fallback: worker52`：hermes 限流/配额类失败时自动转投 52 拉取队列。52 只在兜底时才会被派活。取数端点 `/api/macro/analysis/snapshot` 已在 nginx 豁免 basic auth（52 只需出站可达 `https://web.duomi77.cn:9443`）。

### 52 要做的

1. **同步两个 skill 到 `/data/skills`**：
   - `skills/finance-macro/a-share-macro-impact-skill`（SKILL.md + references/ + scripts/）
   - `skills/finance-macro/bond-market-macro-impact-skill`（同上，**必须含 `scripts/verify_report.py`**——三道闸门在 52 侧照常执行）
2. **Python 环境**：脚本全是标准库（urllib/json/ssl），Python 3 直跑即可，无第三方依赖。
3. **网络**：出站可达 `https://web.duomi77.cn:9443`（取数快照端点；两个任务都**不做推送**，RSS/看板由 NAS 侧 deliver 统一投递，52 不需要任何凭证）。
4. **执行口径**（prompt 已写明，52 worker 只需照 prompt 干活）：
   - 取数：`python scripts/fetch_snapshot.py --output-dir <固定日期目录>`（目录已存在时不重跑 fetch，复用 evidence.json；bond 先写 `claims.json` 并跑 `verify_report.py` 过闸后才允许定稿）
   - 报告写到 `output/<skill>/<YYYYMMDD>/report.md`，**第一行必须是一级标题**（标题格式见任务 prompt；deliver 靠这个标题推 RSS）
   - 把 `report.md`（bond 还有 `claims.json`）作为**同名产物回传**；不调用任何推送脚本

### 验证

- NAS 侧对这两条任务手动投 worker52 通道跑一轮（或等真实限流触发）：
  - task-web `/worker52` 页面看到任务被领取、回传成功
  - RSS macro 频道出现报告（标题取自报告一级标题）
  - NAS 看板 `/api/macro/reports` 有该报告（deliver shell 步 `macro_board_push.py` 补投，token 不出 NAS）

---

## 二、dividend 分析执行通道（评级 / 估值可切 52）

### 背景

dividend 页面「任务队列」面板新增执行通道开关：本机 Hermes（默认）/ 52 队列。切到 52 后，评级和估值任务经 task-web 服务间 API 入队，52 claim 到的是**逐条 prompt**（不再来自 tasks.yaml 登记内容），结果由 dividend 后端轮询取回并做现有校验落盘。

### 52 要做的

1. **同步两个 skill 到 `/data/skills`**（NAS 源：`skills/investment-analysis/`）：
   - `basic-quality-rating`（当前 4.4.0）
   - `stock-four-level-valuation`（当前 1.4.0，含 `scripts/validate_result.py`、`valuation_math.py`）
   - **版本必须与 NAS 完全一致**：dividend 有版本门禁，prompt 里要求的目标版本来自 NAS 侧 skill metadata，版本不符会被直接判失败
2. **Python ≥ 3.12**（评级 skill 明确要求；脚本全部标准库）。
3. **网络**：出站可达 `https://web.duomi77.cn:9443`（task-web claim/result/heartbeat 走 nginx `/taskweb-api/`，应已具备）；评级会调东财 F10 接口、估值允许最多两轮联网补查（搜索链路已通，走 SearXNG 远程入口 + token 的既有方式）。
4. **执行口径**：完全按 claim 返回的 `prompt` 干活（prompt 里点名 skill、内联全部材料 JSON、规定输出只回一个 JSON 对象）。**注意**：claim 的 `prompt` 优先于该任务在 tasks.yaml 里的登记 prompt——这是本次新增的契约（逐条 prompt），**需要确认 52 worker 现在就是这么实现的**；如果 52 是按 task_id 找本地预置内容执行，需要小改为直接使用 claim 返回的 prompt。
5. 估值的「系统指令」（预算 6 次/收口/完成定义）已折进 prompt 正文（「执行纪律」一节），52 不需要额外处理。

### 验证

- NAS 页面切到「52 队列」→ 选一只股票发起评级：
  - `/worker52` 页面出现 `dividend` 来源徽章的任务并被领取
  - dividend 队列面板条目变「52 执行中」，完成后报告可读、评级落盘正常
- 同样跑一只估值（17 字段契约校验应通过）
- 取消：对 52 执行中的条目点取消，`/worker52` 显示已取消
- 切回「本机 Hermes」确认不受影响

---

## ⚠️ 已知问题（2026-12-10 联调实测，需要 52 侧修）

**pi 最终回复是叙述性总结，不是 skill 要求的裸 JSON。**

实测（601958 金钼股份评级）：52 侧 pi 完整跑完了分析，但回传的 final_response 是一段
中文总结（"金钼股份为中国钼行业龙头……加权 2.95/5"），而 dividend 契约要求最终回复
是**唯一一条完整 JSON 对象**（11 字段含 report_md，见 basic-quality-rating SKILL.md
输出约束）。dividend 校验闸门如实拒绝了它（`解析失败: output 不是合法 JSON`）——闸门
工作正常，但结果没能入库展示。

可能的根因（52 侧排查）：
1. pi 执行器回传的是"最后一句话"而 skill 交付的 JSON 在更早的消息/文件里——应改为
   回传交付物原文；
2. 或 pi 未遵守 prompt 的输出约束——需要强化（比如让 skill 把 rating.json 落盘后，
   worker 直接读该文件作为回传正文）。

**推荐修法**：52 worker 在执行结束后，若工作目录存在 `rating.json`（评级）/
`result.json`（估值）或最终 JSON 文件，直接以其文件内容作为 final_response 回传；
文本总结可以丢弃。这是最稳的对接方式，绕开模型最后一句话不可控的问题。

估值任务的对应交付物是 finalize 产出的 `result.json`（17 字段），同样适用。

## 三、一次性核查项

- [ ] `/data/skills` 同步 4 个 skill：`a-share-macro-impact-skill`、`bond-market-macro-impact-skill`、`basic-quality-rating`、`stock-four-level-valuation`
- [ ] 两个 skill 版本号与 NAS `~/.hermes/skills/` 下的软链目标一致（不一致会被 dividend 版本门禁判失败，宏观周报不受版本门禁但行为应保持同版本）
- [ ] 52 worker 对 `claim().prompt`（逐条 prompt）的处理方式确认/改造
- [ ] 出站连通性：`web.duomi77.cn:9443`（必测）、SearXNG 远程入口（估值补查用）
- [ ] Python 版本 ≥ 3.12

## 四、不需要 52 做的

- RSS / 看板 / 任何推送——全部在 NAS 侧 deliver 投递，52 不持有任何凭证
- nginx 豁免、token 配置、容器重启——都是 NAS 侧已完成或待 NAS 操作员做的事（`TASK_WEB_ENQUEUE_TOKEN` + `TASK_WEB_QUEUE_TOKEN` 同值写入 `.env`，重启 `task-web-backend` / `dividend-backend`）
