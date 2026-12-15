# task-web 补充能力规划：52 AI 能力节点（拉取队列）

日期：2026-12-07
状态：规划稿，待确认后实施

## 背景与目标

- 公司 52 机器已装 pi（coding agent），内网可访问 vLLM 部署的 qwen3.8-27B。
- NAS 上 task-web 已管理 36 个任务（17 个 AI 任务，经 hermes_trigger.py 调 NAS Hermes）。
- 目标：52 作为**纯 AI 能力节点**——只思考、只产出 JSON/Markdown，通过**主动拉取**
  队列领任务；数据、推送、凭证、存档全部留在 NAS。
- 全程只有 52 → NAS 一个方向的出站连接；52 不暴露端口、不持有推送凭证。

## 职责边界（定稿）

| | 52（AI 能力） | NAS（一切 I/O） |
|---|---|---|
| 领任务 | 每隔几分钟 GET claim，跑完回传 | 队列、调度、状态记录 |
| 推送 | **不做** | 按 deliver 配置推钉钉/RSS/微信 |
| 凭证 | 无任何推送凭证 | env_file 全部在 NAS |
| 存档 | 不落盘 | 写 ~/.hermes/cron/output 等价目录 |
| 网络 | 只出站访问 NAS 接口 | 不主动碰 52 |

## task-web 要补充的能力

### 1. 拉取队列 API（后端新增）

认证：Bearer token（env 配置，52 侧同值）。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/queue/claim` | GET | 领取一条到期 pending 的 AI 任务 → 标记 running，返回 `{run_id, task_id, prompt, timeout}` |
| `/runs/{run_id}/result` | POST | 回传结果（契约见下），写 runs 表，触发 deliver |
| `/runs/{run_id}/heartbeat` | POST | 长任务心跳（可选，v1 可不做） |
| claim 超时回收 | 内部 | 领取后 `timeout+300s` 未回传未心跳 → 标记 failed（52 掉线防悬挂） |

### 2. 结果回传契约（52 → NAS）

```json
{
  "run_id": "xxx",
  "status": "completed",
  "final_response": "≤500字摘要（对应原 Hermes final response，喂摘要类推送）",
  "artifacts": [
    {"name": "hk-ipo-daily-2026-12-07-03228.md", "content": "<完整Markdown/JSON>"}
  ]
}
```

- 失败时 `status=failed` + `final_response`=错误描述。
- artifacts 为空数组 = 纯文本任务（只要 final_response）。

### 3. 执行者故障转移（调度层改造，定稿 2026-12-07）

**52 是 Hermes 的降级算力，不是平行执行者**：AI 任务优先 NAS Hermes，
失败才转投 52 队列。

- tasks.yaml AI 任务新增 `fallback: worker52`（默认不写 = 失败即 failed，行为不变）。
- scheduler 到点：照旧跑 hermes_trigger.py（现有链路零改动）。
- hermes_trigger 终态 failed 时：
  - 有 `fallback: worker52` → 任务转投拉取队列（pending，等 52 claim），
    run 记录标注 `executor=hermes(failed) → worker52`，两次执行史都在同一 run 链可见；
  - 无 fallback → 维持现状 failed。
- 触发动机：Hermes Token Plan 429 用量上限（2026-12-04 实例：
  `HTTP 429: 已达到 Token Plan 用量上限` run_285eda3fc94b47a98fa46f9d21321270）。
  **已定稿：仅限流/配额类失败才转投**——判定依据为 trigger 输出中的 429 特征
  （"HTTP 429"、"用量上限"、"rate limit"、"quota"），其他失败（配置错误、
  超时、脚本崩溃）维持 failed，不转投，避免掩盖真问题。
- profile 概念对 52 侧不适用（自带模型配置）；52 执行的 run 在页面标执行者。

### 4. deliver 机制（NAS 侧回传后处理）

tasks.yaml 新增 `deliver:` 段（替代"prompt 里内嵌推送步骤"）：

```yaml
deliver:
  kind: dingtalk | rss | archive | none
  # dingtalk: 复用 dingtalk-push skill（/opt/dingtalk-push）
  # rss:      调 push_rss.py --endpoint https://web.duomi77.cn:9443/rss/api/rss-relay/post
  #           --source <source> --allow-duplicate（沿用现有约定）
  # archive:  落盘到 NAS 存档目录（等价原 ~/.hermes/cron/output/<task>/）
  # wechat 类任务：final_response 即正文，走现有微信通道（kind: none + 现有逻辑）
```

回传处理流程：写 runs → 按 deliver.kind 分发 → 产物落盘 → 推送结果记入 run 日志。
deliver 失败不影响 run 状态本身（研究已成功，推送失败单独可见）。

### 5. prompt 改造约定（迁移的 AI 任务）

- 删除所有"调用 push_rss.py / 推送钉钉 / 推送微信"步骤。
- 追加统一尾段：**"只生成内容：完整产物放 artifacts（Markdown/JSON），final_response
  只写 ≤500 字摘要，不要执行任何推送。"**
- 取数类 prompt（pm25/natgeo/hk-ipo 的本地脚本步骤）：v1 不迁这类任务（见下）。

### 6. Web 页面

- 任务列表：新增「执行者」列（hermes / worker52）。
- runs 详情：显示 final_response + artifacts 数量/名称（内容可展开）。
- 队列状态：pending / claimed / 回传超时 一目了然（复用现有 runs 视图即可，v1 不做新页面）。

### 7. 52 侧 worker（独立小脚本，不在 task-web 仓库）

- 计划任务每 3–5 分钟执行一次：claim → `pi -p "<prompt>"`（内网 vLLM provider）
  → 解析产出为 final_response + artifacts → POST result → 退出。
- 无常驻进程、无监听端口。
- pi 产出约定（已定稿 2026-12-07）：**结构化输出**——pi 以 JSON 产出
  `{final_response, artifacts:[{name, content}]}`，worker 直接解析回传；
  不走临时文件打包。prompt 尾段按此约定要求模型输出单个 JSON。

## 迁移批次（fallback 模式下"迁移"= 加 fallback: worker52 + prompt 兼容化）

| 批次 | 任务 | 说明 |
|---|---|---|
| 试点 1 | hermes-macro-monetary-weekly（或 waytoagi-tracker） | 纯研究+文本，验证 fallback 全链路 |
| 二批 | gold-price / daily-pick / daily-industry / 宏观其余 / portfolio-tracker / xianyu-digest | prompt 去推送步骤 + deliver 段 |
| 三批 | hk-ipo-research / hk-ipo-backtest | 多 artifacts、步骤多，最后迁 |
| 不迁 | pm25-broadcast / hermes-natgeo | 强依赖 NAS 本地脚本与数据；429 期间只能等额度恢复或人工跑 |
| 不涉及 | 其余 19 个非 AI 脚本任务 | 原地不动 |

## 网络与暴露

- **不需要 livesync**：本方案与 Obsidian LiveSync 无关，52 → NAS 只走 task-web 队列接口。
- 暴露方式（已定稿 2026-12-07）：web.duomi77.cn:9443 nginx 加 `/taskweb-api/` 反代到
  task-web 后端，52 走公网出站 HTTPS（与现有 rss-relay 端点同域）。
- 安全：Bearer token + HTTPS；接口只暴露 claim/result/heartbeat 三个路由，其余 task-web
  页面接口不对外。

## 实施顺序

1. 后端：queue 三个接口 + claim 超时回收 + hermes_trigger 失败转投逻辑（含按失败原因过滤）
2. 后端：deliver 机制（v1 支持 dingtalk/rss/archive/none 四种）
3. 52：worker 脚本 + 计划任务 + 内网 vLLM provider 验证
4. 试点任务加 fallback + prompt 兼容化 → 模拟 429 验证转投链路
5. 页面小改（fallback 执行者标注、artifacts 展示）
6. 二批/三批铺开

## 待拍板

- [x] fallback 触发条件：**仅限流/配额类失败（429 等）转投**（已定稿 2026-12-07）
- [x] 队列 API 暴露路径：**web.duomi77.cn:9443 /taskweb-api/ 反代**（已定稿 2026-12-07）
- [x] pi 产出方式：**结构化输出**（已定稿 2026-12-07）
- [ ] 试点任务选哪个？（推荐 hermes-macro-monetary-weekly）
