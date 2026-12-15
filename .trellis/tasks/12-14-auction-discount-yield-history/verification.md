# 实施记录（2026-12-15 完成，待 NAS 真实数据验收）

## 落地范围

### A. 法拍折价率

后端：
- 新增 `backend/housing-map/src/services/auction_discount.py`：`SnapshotIndex`
  （TMSF 来源 id 归一 + 合并组借价）、`signed_price_as_of`（趋势点月份=成交月
  且快照采集时刻 ≤ 该月月底，同月多次取最新）、`signed_price_before`
  （时点前最新签约价，供 B 复用）、`record_discounts`（签约折价与评估价折价
  独立）、`discount_summary` / `market_summary`
- `auction_history.build_history` 扩展：每条记录附 `discount` /
  `appraisal_discount`；顶层 `discount_summary`（小区层 sample_count/avg_ratio
  + 市场层 market_sample_count/market_avg_ratio）。市场层跨全部已成交房源，
  不受 period / area_band / 分页过滤影响。无独立端点，一次请求带出。

前端（价格详情页法拍视图）：
- 每条记录「签约折价 −17%」徽标；分母缺失显示「—」并在悬浮说明原因；
  评估价折价在同一悬浮/行内分开标注，不与签约折价混算
- 顶部说明区：滨江整体平均折价率 + 样本数（标注"成交单价可比样本、不含流拍"）；
  小区样本 ≥2 才给小区平均，<2 时如实写"样本不足 2 套，不给小区结论"；
  负比率标注「溢价」

### B. 租售比历史

后端：
- 新增 `backend/housing-map/src/services/yield_history.py` +
  `GET /communities/{community_id}/yield-history`（rental_routes）：
  遍历 `runs/*/batch.json` 按 published_at 升序回放；90–144㎡ 全房型口径
  （select_valid + 与 CommunityRentalMetrics 相同的统计管线）；售价取
  ≤ published_at 最新签约快照的最新月度点；无签约价的 run 跳过不插值；
  样本 <3 → `insufficient_samples`、售价 >30 天 → `stale_sale_price`，
  点保留但打 degraded。契约：未知小区 404、无 run 200+available=false、
  存储错误 503；单个 run 文件损坏跳过不拖垮整条曲线。

前端（地图小区弹窗租金/收益区域）：
- 新增 `YieldTrendChart.tsx` + module css：双序列切换（月租售比/年化毛收益）、
  12m/36m/all 窗口切换（复用 `lib/trend-chart.ts`）、降级点浅色圈标记、
  悬浮显示样本数/所用售价与月份/降级原因、口径说明注明"历史采集回放重建"
- `CommunityRentalMetrics` 在两个统计数字下挂载该曲线卡

## 验证

- 后端：新增 tests/test_auction_discount.py（10 例）、test_yield_history.py
  （10 例）；housing-map 全量 pytest **1416 passed**
- 前端：price-detail.test.cjs 新增 4 例、新文件 yield-trend.test.cjs 4 例；
  全量前端 node --test **236 passed**；`tsc --noEmit` 通过；lint 0 错误；
  `BUILD_EXPORT=1 pnpm build` 静态导出成功（/prices 路由保留）
- 折价率算式核对：测试内以已知分母人工核对算式（3.2 万成交 / 4 万签约 → 20%；
  市场均值 = 逐条样本均值）；真实数据 3 条抽样核对需 NAS 部署后进行

## 待办（部署验收）

本地 data/ 无 auction_records.json 与 rentals/（生产数据在 NAS）。部署后需：
1. NAS 上抽 3 条已知法拍成交核对分母月份与算式
2. 核对曲线点数 ≤ 该小区历史 run 数；无租金历史小区显示空态
3. 浏览器验收：空态/加载/失败/窄屏/键盘
