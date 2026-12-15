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

## NAS 真实数据验收（2026-12-15 完成）

### 口径偏差（与规划的偏差，已修正并重新部署）

PRD A2 字面规则"快照采集日须不晚于成交月月底"经真实数据核查会让分母全为
0（31 条成交中 15 条的月度点存在、只是首次采集在次月——月度均价本来就是
次月才被采集到的）。已改为**取该月均价点首次被采集到的值**：这是"当时点
价格"的如实解读，不用更晚的修订值倒推。commit `c5fb933f`，后端全量
1415 passed。

### 折价率（抽 3 个小区 5 条记录人工核对算式）

| 小区 | 成交 | 分母（签约月均价） | 算式 | 结果 |
|---|---|---|---|---|
| 六合天寓 | 29887 元/㎡ (11-08) | 32262（2026-11） | 1−29887/32262 | 7.36% ✓ |
| 金盛曼城 | 16805 元/㎡ (10-26) | 19137（2026-10） | 1−16805/19137 | 12.19% ✓ |
| 钱塘大观 | 23199 元/㎡ (11-23) | 22432（2026-11） | 1−23199/22432 | −3.42%（溢价）✓ |

- 滨江整体汇总：17 套样本、平均折价 9.93%，小区层样本数正确（聚合等式由
  test_auction_discount 的 market_summary 用例覆盖）
- 无分母记录显示「—」并在悬浮注明原因 ✓；评估价折价独立展示 ✓
  （如钱塘大观评估价 31451 元/㎡、相对评估价折价 26.24%）

### 租售比历史

- 5000930：7 个点（≤ 该小区历史 run 数）✓；每点租金来自对应 run、
  售价来自 ≤ 该时点的最新签约快照（如 sale 29311 元/㎡、2026-09）✓
- 降级标记正确：样本 <3 → insufficient_samples；12-03 run 用 9 月售价 →
  stale_sale_price ✓
- 大部分小区曲线为空属真实数据状态：签约快照 2026-12-15 才开始批量采集，
  10 月的租金 run 当时点没有签约价，按 PRD 跳过不插值 ✓（随采集积累自然填充）
- 未知小区 404 ✓；无点小区 200 + available=false ✓

### 前端部署

- `deploy-nas.sh housing-map both` 完成：后端容器 healthy，静态产物 45 文件
  就位 nginx/html/pw/housing-map，prices.html 正常，新 UI 文案已进 bundle
