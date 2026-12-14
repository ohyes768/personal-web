# dividend 分析执行通道开关（Hermes API / 52 队列）

## Goal

dividend 评级/估值任务增加界面开关：走本机 Hermes API，或经 task-web 通用入队 API 推送到 worker52 队列执行；含 task-web 队列逐条 prompt/外部任务互斥/结果查询能力

## 背景

- dividend 后端有自带的进程内队列（评级 `QualityService` / 估值 `ValuationService`），目前只会直接调 Hermes Runs API，全局并发 `HERMES_MAX_CONCURRENT`（默认 1），每只股票数分钟。
- task-web 已有 worker52 拉取队列（52 单向出站 claim/result），但只服务登记制 cron 任务：prompt 取自 tasks.yaml、同任务只允许一条排队、回传后只做推送。
- 两个 skill（`basic-quality-rating` 4.4.0、`stock-four-level-valuation` 1.4.0）都是「内联材料进、JSON 出」，无 NAS 内网依赖，可在 52 执行。

## Requirements

### R1 执行通道开关（用户可见）

- 「任务队列」面板头部提供两段切换：**本机 Hermes**（默认）/ **52 队列**。
- 开关是全局的、持久化的（后端重启后保持），保存在 dividend 数据目录，原子写。
- 开关只影响**新受理**的任务：受理时给条目记录执行通道快照，切换不影响已在队列中的条目。
- 队列通道不可用（task-web 地址或 token 未配置）时，开关置灰并说明原因；后端拒绝切到该通道。
- 队列面板中每条任务可见其执行通道；状态文案区分「52 队列排队中 / 52 执行中」。

### R2 task-web 通用入队能力（服务间）

- worker 队列可承载**逐条 prompt**（与可选的来源标识、调用方条目 id），`claim()` 优先返回逐条 prompt，登记任务行为不变。
- 外部任务按「来源 + 调用方条目 id」互斥，登记任务保持「同任务一条」的原口径。
- 新增服务间 API（独立 token，未配置即关闭）：入队、查结果、取消。
- 外部任务回传后**不触发 deliver**，结果保存在 run 上可查询；超时清扫后的失败同样可查询。
- `/worker52` 页面对外部任务显示来源徽章。

### R3 dividend 队列通道执行

- 条目通道为「52 队列」时：受理后立即入队 task-web，不占 Hermes 全局并发名额；状态随 task-web run 同步。
- 拿回结果后走**现有的**解析与契约校验路径（评级评分模型、估值 17 字段、`skill_version` 版本门禁），落盘格式与幂等键不变。
- 取消：条目未被执行时同步取消 task-web 侧 run；调序在该通道下禁用（顺序即受理顺序）。
- dividend 重启：该通道下未终态的条目按现有语义置 interrupted，并尽力取消 task-web 侧 run，避免 52 空跑。
- 「下载会话记录」在该通道下改为下载 task-web 执行记录（最终回复 + 日志尾部），Hermes 通道行为不变。

### R4 登记

- tasks.yaml 登记两条模板任务（评级、估值）：`group: ai`、无 cron、无 deliver、无 fallback，说明由 dividend 投递、prompt 逐次携带；超时评级 1800s、估值 3600s。

### R5 52 侧前提（人工步骤，写入上线清单）

- 同步两个 skill 到 52，**版本必须与 NAS 部署一致**（版本不符会被 dividend 版本门禁判失败）；运行环境 Python ≥ 3.12；东财 F10 接口与搜索可达。

## Non-goals

- 自动兜底（Hermes 失败/积压时自动转 52）：本期不做，开关为手动；API 设计不排除后续加。
- 按单次提交覆盖通道。
- 其他服务接入（API 保持通用，但本期只接 dividend）。

## Acceptance Criteria

- [ ] 开关默认「本机 Hermes」，现有评级/估值流程与测试全部不变（后端单测、前端 lint/tsc 通过）。
- [ ] 切到「52 队列」后发起单只评级：条目入 task-web 队列，被 52 领取并执行，结果经现有校验落盘，页面可读报告。
- [ ] 同上跑通单只估值，17 字段契约校验通过。
- [ ] 连续受理多只股票，全部入队（不被「同任务一条」互斥挡住），顺序为受理顺序。
- [ ] 切回「本机 Hermes」后，已在 52 队列的条目仍正常完成；新条目走 Hermes。
- [ ] 取消、重启中断两条路径下，task-web 侧 run 被取消或如实标 failed，无孤儿成功结果被写入。
- [ ] task-web：登记任务（natgeo 等）的 claim 内容与转投行为不变；外部任务回传不触发任何推送。
- [ ] 未配置 token 时入队 API 返回 503，dividend 开关不可切到队列通道。
- [ ] `/worker52` 页面能看到 dividend 来源的外部任务。

## 风险与待确认

- 52 worker 是否只使用 `claim()` 返回的 `prompt` 执行（不依赖 task_id 映射 skill 目录）——需看 52 侧代码确认；若依赖，52 worker 需小改。
- 52 的并发度未知（可能串行）：队列通道的吞吐取决于此。
- skill 版本漂移：NAS 升级 skill 而 52 未同步时，队列通道会稳定失败并提示版本不符——提示文案要指向这个原因。
