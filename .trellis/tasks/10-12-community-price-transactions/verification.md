# 实施记录（2026-12-14 完成）

## 与规划的偏差：路由形式改为查询参数

**规划**：`/communities/[communityId]/prices` 动态路由。
**实际**：`/map/prices?community=…&source=auction|signed`。

原因：housing-map 前端 2026-11-30 起全量静态导出（`next.config.js` 的
`output: 'export'`），动态路由段在构建时无法枚举全部小区 id，线上刷新必 404。
`BUILD_EXPORT=1` 构建确认只产出 `out/prices.html`，nginx 的
`try_files $uri $uri.html` 可直接命中。可分享/可刷新/浏览器返回三项需求
均不受影响，`source` 切换通过 `history.pushState` 同步 URL。

## 实际落地的结构

### 后端

| 文件 | 作用 |
|---|---|
| `src/services/price_series.py`（新增） | 月度签约序列的**唯一**解析实现 |
| `src/services/signed_history.py`（新增） | 详情页数据组装 |
| `src/api/routes.py` | 新增 `GET /communities/{id}/signed-history` |
| `src/services/second_hand_overview.py` | 改为从 `price_series` 取解析逻辑（行为不变） |
| `src/services/auction_history.py` | 响应补 `community_name` |

`price_series` 抽出的原因：全览页和详情页必须按同一口径取月度价，否则两处
会算出不同走势。原 `_record_points` / `_positive` / `_MONTH_KEY` 仅挪位置，
语义未改（全览页 68 个既有用例原样通过）。

契约（`design.md` 的 `available` 至此明确）：
- `available=false` + HTTP 200 = 台账里有该小区、但没有有效月度签约点
- 小区不存在 → 404；存储损坏 → 503
- `reference.kind` 区分 `signed` / `listing`，挂牌兜底不产出任何月度点
- `reference.month` 缺失保持 `null`，不用采集日顶替

### 前端

| 文件 | 作用 |
|---|---|
| `src/app/prices/page.tsx`（新增） | 静态导出入口 |
| `src/components/community/PriceDetailPage.tsx`（新增） | 页面主体 + 取数外壳 |
| `src/components/community/PriceDetailPage.module.css`（新增） | 页面样式 |
| `src/components/community/SignedTrendChart.tsx`（新增） | 月度签约曲线 |
| `src/lib/trend-chart.ts`（新增） | 折线几何与时间轴（全览页共用） |
| `src/lib/price-format.ts`（新增） | 万元/㎡、元/㎡、总价、百分比格式化 |
| `src/lib/price-detail-types.ts`（新增） | 接口契约 + 来源参数解析 |
| `src/lib/price-detail-links.ts`（新增） | 详情页/返回地图 URL 构造 |

卡片接入：
- `LatestAuctionCard`：有记录时渲染为 `<a>` 指向 `source=auction`；无记录/未采集
  保持纯展示格（不可点）
- `PriceDetails`：仅「签约均价」格可点，带 `month` 突出引用月份；挂牌格不跳转

## 实施中修正的问题

1. **lint 抓到级联渲染**：详情页最初在 effect 里同步 `setLoading/setError`，
   改为「结果自带 key、loading 由 key 是否匹配派生」，effect 内不再 setState。
   顺带让"旧请求覆盖新小区"由 key 不匹配天然挡掉。
2. **法拍视图标题回退成裸 id**：`auction-history` 原响应不带小区名，已补
   `community_name`，两个来源共用同一套标题。
3. **链接构造函数的依赖方向**：卡片最初从 `PriceDetailPage.tsx` 导入
   `buildDetailUrl`，把整页（含图表与 CSS module）拖进卡片，node 测试解析失败。
   已抽到 `lib/price-detail-links.ts`。
4. **共享曲线组件抽取**：`trendPath`/`nearestIndex`/`axisTicks`/`sliceRecentMonths`
   与时间窗口配置移入 `lib/trend-chart.ts`，`SecondHandOverview.tsx` 保留同名
   再导出，既有消费方与测试无需改动。

## 验证记录（2026-12-14）

| 检查项 | 结果 |
|---|---|
| `pytest`（backend/housing-map 全量） | 1396 passed |
| 新增 `test_signed_history.py` | 12 passed |
| 前端 `node --test tests/*.test.cjs` | 229 passed |
| 新增 `tests/price-detail.test.cjs` | 15 passed（含卡片跳转共 19）|
| `pnpm eslint` / `npx eslint` | 无报错 |
| `tsc --noEmit` | 无报错 |
| `BUILD_EXPORT=1 next build` | 成功，路由含 `/prices` |
| 浏览器（真实数据 10001742 顺发倾城之恋） | 签约视图 7 个月（2026-04~10）曲线+表；法拍视图 476.00万元 / 149.3㎡ / 31,882元/㎡ / 2026-09-29；来源切换同步 URL；控制台无报错 |

法拍视图的端到端验证用临时数据目录构造了一条真实结构的已成交记录，
并借映射关联到小区；本机没有 `auction_records.json`（法拍存储只存在于 NAS）。
临时目录已删除。

## 收尾清理

- `price-format` 只保留实际被使用的三个函数（万元/㎡、元/㎡、总价）；
  未使用的 `percentText` 已删除，不留死代码。
- `LatestAuctionCard` 的万元换算改为调用同一 `wanPerSquareMetre`，不再内联 `/10000`，
  满足 R4「卡片与详情口径一致」。
