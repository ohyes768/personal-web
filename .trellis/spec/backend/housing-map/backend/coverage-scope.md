# 服务范围：滨江 + 萧山接壤街道

> 2026-12-29 建立（任务 12-29-housing-xs-coverage）。触发放宽/收紧覆盖范围、给新模块加区域判断、或新增数据源时必读。
> 来源：`src/core/boundary.py`、`src/core/coverage.py`、`src/services/community_admission.py`、`apps/housing-map/src/lib/coverage.ts`。

## 1. Scope / Trigger

- 服务范围 = 滨江全区 + 萧山**盈丰、北干、城厢、闻堰**四个街道（与滨江直接接壤）。宁围、蜀山经边界数据核实不接壤，不纳入。
- 建立统一范围的原因：项目此前扩过一次萧山（闻堰/宁围/盈丰），之后新增的采集、租金、法拍、全览又各自写回"仅滨江"。区域判断散落多处必然回退，所以新代码**不得**再写 `district == '滨江'` 或 `adcode == '330108'` 这类字面量，一律走本文件的入口。

## 2. Signatures

后端：

- `core.boundary.XIAOSHAN_BORDER_BOUNDARIES: dict[str, list[list[float]]]`，键即四个街道名（GCJ-02）。
- `core.boundary.xiaoshan_street(lng, lat) -> str | None`：按 GCJ-02 坐标返回街道名，区外或非数值返回 None。
- `core.boundary.is_in_binjiang / is_in_xiaoshan_border / is_in_scope(lng, lat) -> bool`。
- `core.coverage.in_tmsf_scope(district, plate, *, kind='community') -> bool`：透明售房网候选是否在采集范围。
- `core.coverage.XIAOSHAN_PLATES`、`XIAOSHAN_PROJECT_PLATES`、`XIAOSHAN_OTHER_STREETS`、`XIAOSHAN_STREET_PATTERN`、`XIAOSHAN_STREET_ALIASES`、`street_address_matches(address, target_street, *, point_street=None)`。
- `community_admission.community_views(store, data_dir, ...)`：目录视图，每行带 `coverage_street`。

前端：`lib/coverage.ts` 的 `DISTRICTS`、`DistrictFilter`、`AREA_OPTIONS`、`areaLabel`、`matchesArea`、`areaBounds`；围栏在 `lib/binjiang-boundary.ts`。

接口：`GET /api/map/communities` 每行带 `district`（不带"区"）和 `coverage_street`；`GET /api/map/second-hand-overview?district=滨江|萧山|all`，默认滨江。

## 3. Contracts

### 两类名字不能混用

| 概念 | 字段 | 来源 | 用途 |
|---|---|---|---|
| 房产板块 | `subdistrict` | 透明售房网板块（钱江世纪城、宁围、开发区、闻堰…） | 只用于**发现候选**，原样保留 |
| 行政街道 | `coverage_street` | 坐标落入哪个围栏 | 展示、筛选、统计、准入 |

板块会跨行政边界（旧快照里 6 条"宁围"、2 条"开发区"的地址实际落在盈丰），所以**板块名永远不能当归属证据**；反过来，为了不丢候选，宁围和开发区两个板块仍在 `XIAOSHAN_PLATES` 里。

### `in_tmsf_scope`

- 滨江：community 和 project 都返回 True。
- 萧山 community：板块（去掉"街道"）在 `XIAOSHAN_PLATES` 内。
- 萧山 project：板块在 `XIAOSHAN_PROJECT_PLATES`（多出萧山市北/老城区/新区/湘湖这几个新房索引的销售区域名，只作发现提示）。

### `coverage_street` 与准入（`community_admission._project_views`）

- 只对萧山小区计算；坐标需非冲突、GCJ-02、有限数值。
- 旧流程"先收录后定位"：已收录但未定位或落在四街道外的萧山小区，**保留库里的收录决定**，对外投影为 `admission_state="excluded"`、`qualification="coverage_pending"`、`exclusion_reason="请核实小区位置是否位于萧山接壤街道"`，仍可发起高德定位。
- 萧山小区的坐标只取 TMSF/高德且同区的来源记录；租金或法拍来源自带的点位不能给主档定街道。
- `scripts/fetch_street_boundaries.py` 重新生成围栏：先用 OSM 原始外环逐段核对与滨江有共同边，再转 GCJ-02 并抽稀。

### 前端

- `areaLabel(c)`：滨江显示板块（`subdistrict`），萧山显示 `coverage_street`。
- `matchesArea`：先按区，再按上面的标签匹配街道。
- `areaBounds`：萧山街道用完整围栏定位；滨江板块没有行政围栏，用该板块名录点位估算。切换区域或街道会重置地图视野、分页和已打开的详情。

## 4. Validation / Error Matrix

| 条件 | 结果 |
|---|---|
| 萧山小区坐标缺失、冲突或非 GCJ-02 | `coverage_street=None`，不展示、不采价、不进统计 |
| 坐标在萧山但不在四街道 | 同上 |
| `in_tmsf_scope` 收到带"区"的行政区或带"街道"的板块名 | 自动去后缀再比较 |
| 全览 `district` 传其他值 | 422（`Literal` 约束） |

## 5. Good / Base / Bad

- Good：板块"宁围"、坐标落在盈丰 → 保留 `subdistrict="宁围"`，`coverage_street="盈丰"`，正常展示。
- Base：板块"钱江世纪城"、尚未定位 → `coverage_pending`，等定位后自动归位。
- Bad：用 `subdistrict == "盈丰"` 判断是否在范围内，或把整个 330109 当作服务范围。

## 6. Tests Required

- `tests/test_boundary.py`：四街道各取一点在范围内（北干、城厢另断言街道名）；宁围、义桥、主城的点不在范围内。
- `tests/test_xiaoshan_collection.py`：候选保留来源板块；采集不放开全部项目；定位是准入和采价的前提。
- `tests/test_second_hand_overview.py`：两区统计隔离，默认滨江。
- 前端 `tests/dashboard-filter.test.cjs`、`tests/dashboard-page.test.cjs`（区域/街道筛选与视野联动）、`tests/auction-list.test.cjs`、`tests/rental-selection-table.test.cjs`。

## 7. Wrong vs Correct

```python
# Wrong：新模块里再写一次字面量，下一次扩范围时又漏掉。
if (c.get("district") or "").removesuffix("区") == "滨江":
    ...

# Correct：按用途选入口——范围用 in_tmsf_scope / coverage_street，坐标用 xiaoshan_street。
if not in_tmsf_scope(c.get("district"), c.get("subdistrict"), kind="project"):
    continue
```

```ts
// Wrong：用来源板块给萧山分组，宁围板块的小区会被归到一个并不展示的"宁围"组。
const street = c.subdistrict;
// Correct：萧山只认后端按坐标判定的街道。
const street = areaLabel(c);
```
