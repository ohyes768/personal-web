# 技术设计草案

## 依赖与顺序
前置：10-12-community-price-transactions 落地独立价格详情页（查询参数路由 `/prices?community=…&source=…`，静态导出兼容）与共享曲线组件。本任务在其后追加两个视图区块，不新增路由。

## A. 法拍折价率

### 后端
- 新增纯函数模块 `src/services/auction_discount.py`（只读）：
  - `signed_price_as_of(community_id, year_month)` —— 复用 `second_hand_overview._record_points()` 解析 monthly_trend；候选快照须 `captured_at` 早于该月月底，取最新一条；返回 (unit_price_yuan, captured_at) 或 None
  - `discount_stats(records, price_lookup)` —— 逐条算 discount_ratio（None 不编造）；返回 per-record 折扣、小区汇总（样本数、均值）、市场汇总
- 接口：扩展现有 `GET /communities/{id}/auction-history` 响应，每条记录附 `discount` 字段（ratio、signed_month、signed_captured_at、signed_unit_price），顶层附 `discount_summary`（sample_count、avg_ratio、market_avg_ratio、market_sample_count）；不新增独立端点，保持一次请求
- 折扣只对 `status=done` 且 `deal_unit_price` 存在的记录计算；评估价折价率在记录级计算（appraisal 与 signed 两套独立字段，前端分别展示）

### 前端
- 法拍成交视图：每条记录行内显示折价率徽标（如 `−17%`）；分母缺失显示"—"并在悬浮说明原因
- 视图顶部说明区：滨江整体平均折价率 + 样本数；小区样本 ≥2 时加小区平均
- 口径文案：注明"成交单价可比样本、不含流拍；法拍房与签约均价并非同户型"

## B. 租售比历史

### 后端
- 新增 `GET /api/communities/{id}/yield-history`（前端经 `/api/map`）：
  - 输入：rentals_dir 的 `runs/*/batch.json`（现成不清理）+ price_snapshots.jsonl
  - 复用 `rental_reference/statistics.py` 的 group_stats/yield 计算逻辑（90–144㎡、bedrooms=all 合并口径，与 CommunityRentalMetrics 一致），抽公共函数避免两套算法
  - 售价配对：复用 A 的 `signed_price_as_of`，把"月份"换成 run 的 `published_at` 时间点——取 captured_at ≤ published_at 的最新签约快照单价
  - 响应 `success/data`：`points[]`（date、rent_to_sale_ratio、annualized_gross_yield_pct、sample_count、sale_price_yuan、sale_month、degraded 降级原因）、`available`
  - 未知小区 404；无租金 run 返回 available=false 正常响应；存储损坏 503
  - 排序按 published_at 升序；同月多次 run 都保留（点密度即采集频率）

### 前端
- 租金/收益区域新增曲线卡：双序列切换（月租售比 / 年化毛收益），复用共享 Sparkline（从 SecondHandOverview 抽到 `src/lib/trend-chart.tsx`，CSS module 一并迁移）
- 窗口切换沿用 12m/36m/all（按点数切片）；点悬浮显示样本数、所用售价与月份
- 降级点（样本<3、售价过期）正常画但加浅色标记；空态"暂无租金采集历史"

## 风险与共享文件
- SecondHandOverview.tsx / globals.css / CommunityDetailTabs.tsx 是其他任务共享文件：抽曲线组件时保持原导出兼容（SecondHandOverview 里 `trendPath` 有测试引用），实施前先看最新 diff
- price_snapshots.jsonl 体积：yield-history 每次请求全量扫描 runs + 快照，先量数据量；超阈值再做按小区索引缓存（不落库，进程内 memo）
- 折价率样本天然少（法拍成交少 + 分母要求同月快照），UI 必须以样本数为主角，避免给出伪精确结论
- 回滚：移除 auction-history 附加字段与 yield-history 端点、前端两个区块即可，无数据迁移
