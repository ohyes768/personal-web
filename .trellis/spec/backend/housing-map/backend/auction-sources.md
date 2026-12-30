# 来拍法拍来源、范围与按区统计契约

> 2026-12-29 建立（任务 12-29-housing-xs-coverage）。来源：`src/services/auction_fetcher.py`、`auction_scope.py`、`auction_refresh.py`、`auction_history.py`、`auction_association.py`、`src/api/auction_routes.py`。
> 触发：改动法拍采集、区域范围、关联规则、列表筛选或折价率统计前必读。

## 1. Scope / Trigger

- 服务范围 = 滨江全区 + 萧山盈丰/北干/城厢/闻堰四个街道。两区数据各自关联、各自统计，互不混用。
- 萧山归属只认两类证据：落在四街道围栏内的 GCJ-02 坐标，或同区**唯一**的精确同名已收录且已定位小区。名称相似、板块名都不算。

## 2. Signatures

- `AuctionClient.list_page(page)`：`GET /searchObject`，参数固定为 province=330000、city=330100、second_class=residence、perPage=12。返回**全杭州**住宅列表，每条带 `area_code`；上游不支持按区筛选（传 city=330109 返回 0 条），必须翻完列表再按 `area_code` 过滤。
- `AuctionClient.detail(auction_id)`：`GET /auction/{id}`，返回上游数据并**补上** `coordinate_system="gcj02"`、`longitude`、`latitude`；上游没有可解析坐标时不带这三个键。
- `normalize_auction(data, communities) -> dict | None`：归一化一条轮次；`None` 表示丢弃。
- `auction_scope`：`DISTRICTS={"330108":"滨江","330109":"萧山"}`；`district_of(row)`（无 district 的历史记录按滨江）；`point_street(row)`；`home_street(home)`；`fits(row, home=None)`；`targets(registry, communities)`；`check_binding(registry, db, record, master)`。
- `associate_records(rows, communities, mappings, *, keep_unmatched=False)`：输出行恒带 `community_id`、`district`（"滨江区"/"萧山区"）、`coverage_street`。
- `collect_auctions(path, *, client, communities, max_pages, limit, delay, cancelled)`、`directory_collection.laipai_names(cancel, ignored, *, communities=())`：两条采集入口都覆盖两区。
- `GET /api/auctions`：新增 `district=all|滨江|萧山`（默认 all）、`street`（≤20 字，必须是四个接壤街道之一且 district≠滨江，否则 422"请选择萧山接壤街道"）。
- `GET /api/communities/{id}/auction-history`：`discount_summary.market_district` 为 `滨江|萧山`。

## 3. Contracts

### 上游坐标（最容易搞错的一点）

> **Warning**：上游详情**没有** `longitude`/`latitude`/`coordinate_system` 字段，只有 `location_xy: "经度,纬度"` 字符串。直接读 `data["longitude"]` 得到的永远是空。
>
> `location_xy` 是 GCJ-02：2026-12-29 用 4 条已关联样本与小区目录的高德坐标比对，偏差中位数 66 米、最大 134 米（其他坐标系会有 250 米以上的系统性偏移）。转换只在 `auction_fetcher._location` 做，由 `AuctionClient.detail()` 调用；缺失、非数字、"0,0" 一律当作无坐标。测试里的假客户端直接给出转换后的三个键。

### 一条萧山记录被保留的条件（`normalize_auction`）

1. `area_code` 属于两区且 `second_class=residence`，否则丢弃；`auction_id`/`object_id` 不是数字则抛 `RuntimeError`。
2. 有标题；地址含"区"字时必须含"萧山区"。
3. 带 GCJ-02 坐标时坐标必须在四街道内，否则丢弃。
4. 满足以下之一：恰好有一个同区、精确同名、通过 `fits` 的目录小区；或这条记录自身通过 `fits(scope)`（坐标在接壤街道内，且地址不矛盾）。两者都不满足即丢弃，**不进入待关联队列**。
5. 滨江保持原规则：精确同名 → 唯一高分模糊匹配 → 待关联；萧山不做模糊匹配。

### `fits(row, home=None)`

显式证据优先于名称。记录的区不在两区内、地址点名了其他行政区（滨江/萧山/上城/拱墅/西湖/余杭/临平/钱塘/富阳/临安）、带 GCJ-02 坐标却不在四街道内 → False。给了 `home` 时还要求：同区；`home_street(home)` 非空（萧山小区必须当前已收录且已定位）；记录坐标所在街道与小区街道一致；地址里的街道/镇名通过 `core.coverage.street_address_matches` 校验（默认全部等于目标街道；因盈丰原属宁围拆分，**仅当记录 GCJ-02 坐标实证落在盈丰内时**，地址写「宁围街道」视为与盈丰兼容）。

### 关联与历史

- `associate_records` 按区分别建名称索引，滨江和萧山的同名小区互不可见；显式历史映射用 `fits` 复核，不通过的降为未关联，不删除。
- `CommunityRegistry._associate`（`check_binding`）在写入事务内重算萧山目标小区的当前准入；候选列表（`candidates`）与维护任务（`_auction_tasks`）只对"已收录 + 已定位"的萧山小区开放。
- `sync_records`：同一房产的多条轮次跨区 → 忽略。`directory_coverage.attach_coverage` 只统计通过 `fits` 的记录。
- `prepare_directory` 导入旧 `auction_records.json` 时按 `district_of(item)` 写入真实区，旧映射逐条用 `fits` 复核。

### 列表与统计

- `overall_total` 是**通过区域校验后**的条数（越界记录在界面上完全不可见，文件里保留），`total` 是当前筛选后的条数；`district/street` 在分页前过滤。
- 折价率两层：小区层只看本小区；市场层只看**同区**跨小区成交样本，前端按 `market_district` 切换文案（"滨江整体" / "萧山接壤街道"）。

### 上游限流

连续快速请求（约每分钟上百次）后上游会返回 HTTP 200 但 `status≠200`，`_get` 抛 `auction upstream business error`，几十秒到一分钟后自行恢复。手工探测请间隔 ≥1 秒并缓存响应，不要重试轰炸。

## 4. Validation / Error Matrix

| 条件 | 结果 |
|---|---|
| `area_code` 不是 330108/330109 | 采集跳过 |
| 详情的 `area_code` 与列表项不一致 | 采集跳过该条 |
| 萧山记录坐标在四街道外 | `normalize_auction` 返回 None |
| 萧山记录无坐标、无唯一同名已定位小区 | 返回 None |
| `location_xy` 缺失或非法 | 视为无坐标，不抛错 |
| `district=滨江&street=…` 或 street 不是接壤街道 | 422 |
| 记录与目标小区不同区，或目标不在已收录的接壤街道 | 绑定抛"法拍与目标小区区域不一致，或目标不在已收录的萧山接壤街道内" |
| 查询的小区不在名录 | 404（`build_history` 抛 KeyError） |
| 旧记录没有 `district` | 按滨江处理 |

## 5. Good / Base / Bad

- Good：坐标在北干、地址"萧山区北干街道…"，同名小区恰好一个且已收录已定位 → 保留并绑定，`coverage_street="北干"`。
- Base：坐标在闻堰、目录里没有同名小区 → 保留为未关联，进入待关联列表，由人工决定。
- Bad：无坐标或坐标在北干/宁围，地址写"萧山区宁围街道…" → 丢弃；坐标在盈丰但地址写"萧山区蜀山街道…" → 丢弃。
- Good（拆分历史兼容）：坐标在盈丰、地址写"萧山区宁围街道…" → 保留，`coverage_street="盈丰"`。

## 6. Tests Required

- `tests/test_auction_xiaoshan.py`：坐标与同名边界（同名跨区不绑、区外坐标丢弃、地址点名其他街道/区丢弃、目标被排除不绑）；`detail()` 把 `location_xy` 转成 GCJ-02 三键，五种非法值不带坐标键；历史映射复核；刷新与人工绑定重查准入；目录导入不建跨区绑定。
- `tests/test_auction_history.py::test_list_filters_verified_district_and_street_before_pagination`：`district/street` 在分页前过滤，`overall_total/total` 口径，非法组合 422。
- `tests/test_auction_discount.py`：同名小区分属两区时市场层样本互不可见。
- `tests/test_auctions.py`：滨江旧行为不变（价格面积解析、分页、失败保留文件）。

## 7. Wrong vs Correct

```python
# Wrong：上游没有这些键，萧山记录永远拿不到坐标，只能靠唯一同名小区进入。
lng, lat = data["longitude"], data["latitude"]

# Correct：在客户端边界解析 location_xy，缺失时当作无坐标。
data = self._get("/auction/" + str(auction_id))
return {**data, **_location(data)}
```

```python
# Wrong：放开整个 330109，或用名称模糊匹配给萧山记录找小区。
fuzzy_community_match(name, all_xiaoshan_communities)

# Correct：先过范围证据，再按区建索引；萧山只认精确同名。
communities = [c for c in communities if district_of(c) == district and fits(scope, c)]
```

```python
# Wrong：市场层折价率用两区全部成交样本，萧山少量样本被滨江淹没。
market = market_summary(completed, index)

# Correct：只取本区样本，并把区名带给前端。
market = market_summary([r for r in completed if district_of(r) == district], index)
```

## 历史街道拆分兼容（2026-12-30 更新）

2026-12-29 只读空跑上游 42 条萧山住宅法拍中，有 2 条坐标落在盈丰街道但地址仍写拆分前的「宁围街道」。2026-12-30 经产品确认放宽：`core.coverage.street_address_matches` 仅在 **GCJ-02 坐标已实证落在盈丰内** 时兼容地址里的「宁围街道」（无坐标、坐标不在盈丰、或地址写了其他区外街道/镇仍严格丢弃）。
