# 幸福里来源发现与按需探查契约

> 2026-11-03：房天下退役，本文件描述的“找来源”流程成为**唯一**的来源建立路径。
> 房天下关键词/链接搜索、候选池与 review bind 写入口全部删除（旧入口保留无副作用的 410 壳），
> 采集任务默认也不再发起平台搜索；发现/探查的请求预算、冷却、人工决定保护与入口归属核验不变。

> 2026-10-29 建立。系统的“找来源”能力：平台内多通道搜索 → 小区资料API验证身份 → 选定后按需获取租房入口API → 双归属核验后绑定。
> 关键结论：**搜索响应永远不是身份证据**，身份来自小区资料API（旧版本为主页HTML）；**平台内可执行，不需要外部搜索引擎**。

## 搜索分页续查与失败状态区分（2026-10-30）

- `XingfuliDiscovery.search(name, channel, offset=0)`：`SEARCH_PAGE_SIZE=20`，URL 透传 offset（白名单本就允许）；`search_complete` 语义不变——**本页响应**是否结束该（名字,通道）的结果列表，不是全通道结论。
- `DiscoveryCheckpoint.VERSION=3`：搜索步键 `['search', name, channel, offset]`，每页独立缓存。**不完整搜索页（complete=False）从"死胡同"改为翻页进度**：参与缓存复用（零请求回放），续查真实请求下一 offset。v2 缓存整体作废重查，回滚同样安全。
- `ProbeService._search` 每（名字,通道）顺序翻页至 `search_complete`；预算（批次与手动均 12 请求/小区轮次）即页数硬上限，每页恰 1 请求，缓存回放不计预算。
- **状态三分**：`deferred`=未查完可继续（本轮预算用尽，已查页已缓存）；`upstream_failed`=请求失败可重试（仅真实请求错误，message 保留原因）；`homepage_not_found`=已查完所有页且无相关候选。不再新增 stage。
- **重复页保护**：offset>0 的页未贡献新 neighborhood_id 且 complete=False → 该通道 degraded，停止翻页；degraded/截断/页错误存在时禁止早停与唯一强候选自动绑定——分页未完成时当前页唯一候选不是完整唯一证据。
- 批次：stage `deferred` → outcome `'incomplete'`（不再计入 failed）；`association.incomplete`=已处理但未查完数，`association.deferred` 保持=剩余队列长度。`_targets('incremental')` 的 completed 集合不含 incomplete，未查完小区下一轮自动重新入队；旧 job json 的 failed 记录不迁移，重查后归位。
- 前端：`deferred`→"未查完，可继续"；来源维护列表 `search_deferred`→"未查完或未查询，可继续匹配"；批次统计行增加"未查完 {incomplete}"。
- 回归：`test_rental_search_pagination.py`（第二页命中、预算断点续查、请求失败重试位置、查完未找到、未查完不绑定、重复页保护、v2 缓存作废、批次 incomplete 计数与重入队）；`test_matching_speed.py` 重复页缓存零请求稳定复现；前端 rental-dashboard/directory-flow 文案断言。

## 关联入口列表API提速（2026-10-30，替代下文双HTML核验默认路径）

- 默认 ProbeService 在刷新小区资料和租房入口后，调用 `DiscoveryCheckpoint.verified_rental_seed(seed,nid)`，由 `XingfuliDiscovery` 单次请求 `/f100/api/search_api/rent` 的固定同小区第一页。与租金采集共用 `rental_list_api_url`；发现白名单仅允许固定参数和offset=0，无额外、重复或分页参数。
- 此API必须status=0、有效data、items列表及布尔has_more；非空列表每行必须有数字字符串id和与目标nid严格一致的neighborhood_id。空、缺身份、混归属、坏结构不关联。旧入口种子可能不在第一页：绑定种子必须从本次已核验列表选择，不直接绑定入口种子。nid仍是来源ID，seed单独保存。
- 核验不读写成功步骤缓存，每次真实HTTP继续检查预算、取消、共享3秒间隔与冷却；验证码/限流冷却直接结束，不能误报“无入口”或继续下一种子。新鲜资料/当前目录用途、分期、区域和人工决定复查及发布锁不变。
- 人工选择默认3请求（资料+入口+列表核验），唯一强候选冷启动4请求（另加搜索），比上一版各少1请求。兼容注入的旧客户端没有新方法时，Checkpoint沿用旧详情+列表双核验及独立预算；默认网页客户端不走HTML。独立旧auto_discover兼容实现仍保留原接口。
- 前端在运行态展示current_step（资料核对/入口读取/列表归属），终态优先stage；新select/retry清空旧步骤及诊断。GET状态不启动请求。
- 实测上线前基线为4请求/约12秒，8.9秒为限速等待；新链路的3请求由真实适配器测试验证，预计省3～4秒，实际时延须部署后测量，不能把测试次数当线上性能结论。
- `test_xingfuli_source_api.py`覆盖3/4请求、实时列表种子替换、空/混归属/缺归属/坏ID、预算、取消、冷却、未缓存核验与URL白名单；旧probe/matching及租金采集回归保留。

## 完整名称唯一候选自动绑定（2026-10-30，替代下文网页入口的强位置证据门槛）

### 名称包含且近距离的唯一候选（2026-10-30补充）

- ProbeService额外启用`evaluate(..., allow_partial_name=True)`：主名/别名与平台名称归一化后互相包含，双方GCJ02位置可比较且距离不超过100米，无区域冲突且目录名称/别名和平台名称均无分期标记时，也可判为strong。仅地址一致不能替代这个分支的位置要求；缺坐标、不可比或超过100米仍待选。
- 搜索完整且仅一个相关候选的门槛由ProbeService保留；搜索、缓存恢复后的新鲜资料复核和发布锁内当前目录复核均启用同一策略。仍需实时列表归属核验并保护人工决定。
- 参数默认False，旧auto_discover不放宽。`allow_name_only`仍仅允许完整名称缺少可比较位置，不适用于包含名。下文“相似名称只待选”仅适用于不满足本分支的候选。
- 例：目录“中海寰宇天下”与平台“寰宇天下”，搜索完整且唯一、位置相近、无范围冲突时自动关联。已有待选结果须重新探查或更新全部；GET不自动重判或绑定。
- 回归：test_rental_probe覆盖正反包含、显式/自动、竞争/截断、缺坐标/坐标系/超距、两侧分期、区域、跨小区种子、恢复位置变化和落库前位置变化；test_xingfuli_source_api覆盖真实适配器四请求与实时列表核验后目录位置变化拒绑；test_rental_xingfuli_sources保护旧入口。

- ProbeService 的自动决策允许：资料API中的完整名称与目录主名/别名一致、已查询通道搜索完整且仅一个相关候选、无区域/分期冲突。地址写法不同且坐标缺失或坐标系无法比较时，不再仅因“缺少一致地址或位置证据”要求人工选择。
- `evaluate(community,candidate,allow_name_only=True)`仅由ProbeService启用；默认False，独立旧auto_discover仍要求地址或位置一致，不能把它缺少候选完整性保护的路径一起放宽。候选strong表示本策略下可自动确认身份，真实地址/位置evidence仍只按实际比较结果生成。
- 可比较GCJ02坐标超过100米且地址不一致时，不自动绑定；地址文字不同本身不是明确冲突。相似名称、多候选、搜索/资料失败或截断仍待选。唯一性限定于完整查询过的通道，不表示全平台唯一。
- 缓存恢复后的资料刷新、落库前当前目录身份复核均采用同一策略；入口和实时列表归属核验、预算、取消、冷却、发布锁、人工保护继续生效。已有待选结果需重新探查或全量匹配；GET不触发自动绑定。
- 回归：`test_rental_probe.py`覆盖缺坐标/坐标系不可比、显式及批次自动搜索、多候选/截断/远距离/相似名、恢复刷新；`test_xingfuli_source_api.py`覆盖四API请求真实适配器及核验期间目录改名后禁止落库。

## 当前网页入口（2026-10-29）

- `GET/POST/DELETE /rentals/source-matching` 独立查询、启动/继续、取消来源匹配；POST为202，接受`mode=full|incremental`（详见下方提速契约）。SourceMatchingService顺序执行幸福里probe，保存remaining/outcomes和计数到rentals/source_matching_job.json；绝不采集整租样本或发布租金快照。人工跳过、拒绝、已有幸福里来源不自动重做。
- 网页`/rentals/refresh`只采已关联幸福里的合资格小区（采集器的来源只有幸福里一种，`xingfuli_only` 开关已删除），不运行任何来源发现；零关联返回422并提示先匹配。
- 匹配、租金采集、单小区probe共用task_lock与busy检查，不能并发网络执行。取消保留未处理队列；未取消的在途任务可在服务启动时恢复；GET不启动网络。成功搜索与主页步骤持久化，中断的小区复用有效步骤，绑定前仍重新核验入口。
- 房天下退役后，旧的Fang搜索、链接导入、候选确认及review bind写入口保留为无副作用的410壳（不建库、不读旧库、不发请求）；来源待处理清单按幸福里probe状态投影。人工选择主页仍走probe/select，不复用旧Fang候选确认。
- 来源绑定在发布锁下复查资格、取消和人工跳过；自动匹配不绕过人工拒绝，显式单小区探查保留重新处理语义。

## 1. Scope / Trigger
修改 `xingfuli_transport.py`、`xingfuli_discovery.py`、`rental_reference/xingfuli_sources.py`、
`rental_reference/probe.py`、`rental_source_routes.py` 的探查路由，或 `refresh.py` 的幸福里自动发现前必读。

## 2. Signatures
- `XingfuliTransport(timeout, *, directory, fetcher, delay, cancel_event, validate)`：共享的限速/冷却/取消/大小限制/验证页检测；
  `xingfuli_rentals.XingfuliClient` 与 `xingfuli_discovery.XingfuliDiscovery` 都继承它，两者共用 `rentals/xingfuli_request` 锁与
  `xingfuli_request_state.json` 冷却状态。
- `XingfuliDiscovery.search(name, channel) -> {neighborhood_id: {name, seeds}}`；`community_info(nid) -> dict`；`rental_entry(nid) -> dict`；
  `listing_owner(seed) -> str|None`；`listing_owner_from_list(seed, nid) -> bool`。
- `parse_homepage(html, expected_id)` 仅保留作历史解析/对照测试，不进入当前匹配默认路径：小区主页 `window._SSR_DATA` → `data.loadersData["@neighborDetail_<id>"].data`
  的 `neighborhood_info`（名称/地址/GCJ02）与 `rentInNeighbor`（`total` 与 `items[].id`=房源种子）。
- `rental_reference.xingfuli_sources.evaluate(community, candidate) -> {evidence, gaps, conflicts, strong}`；
  `bind_source(registry, community, candidate, *, seed, method, evidence, allow_reprocessed=False)`；
  `auto_discover(registry, client, communities, *, budget, cancel)`，返回
  `{checked, matched, pending, missing, failed, deferred}`（按小区计，不按尝试计）。
- `rental_reference.probe.ProbeService.start/status/select/retry/cancel`；状态存 `community_registry.meta` 的 `rental_probe:{cid}`，
  含 `schema_version` 与单调递增的 `revision`；自动发现的轮转游标存 `rental_xingfuli_auto_cursor`。

## 3. Contracts

### 搜索通道的身份语义不同（最容易搞错的一点）
`GET https://m.xflapp.com/f100/api/search`，`city_id=1853`，channel 来自前端公开脚本：

| house_type | channel_id | 语义 | 条目里的 neighborhood_id |
|---|---|---|---|
| 1 | 94349530162 | 新房 | 楼盘，不是住宅小区 |
| 2 | 94349530167 | 二手房 | **小区级（整小区）** |
| 3 | 94349530177 | 租房 | 可能按分区拆分；条目自带 `id`=房源种子 |
| 4 | 94349530172 | 小区 | 可能只给分区身份；自带地址与坐标 |

- **找编号只搜二手房，再搜小区。** 二手房给整小区身份，小区通道补地址和坐标。租房搜索不参与找编号：它会漏掉小区、返回全市房源，也会把一个小区拆成分区。编号确定后仍用租房入口 API 拉租金。
- 搜索条目本身没有地址坐标（二手房通道），身份必须用小区资料API核验。

### 身份规则
- 自动绑定要求：**精确名称** + （地址一致或已知 GCJ02 点 100 米内）+ 无分期标记 + 无区域冲突。相似度只用于排序。
- 平台名称带括号分期标记（`白金海岸(南区)`）时与目录小区**冲突**，人工也不能强绑。
- 平台地址出现其他行政区（如萧山区）与目录区域冲突，同样不能强绑。
- **不存在名称也会成功**：HTTP 200 + status=0 + items 非空 + 查询词回显，四者都不能证明命中
  （实测二手房通道对不存在名称返回 total=9514）。

### 入口与绑定
- 主页 `rentInNeighbor.items[].id` 是房源**种子**；种子不是小区 ID。
- 绑定前必须核验：种子详情页的 `neighborhood_id` 等于目标小区，且同小区列表归属一致。
  **自动绑定同样必须核验**：搜索条目给出的种子只是线索，未经核验的种子会把别的小区的租金挂到本小区。
- 主页无 `rentInNeighbor` 或 `total=0` 属「主页无有效入口」，**不是**「无房源」，不创建绑定，保留已选主页供重试。
- 主页选择与租金绑定是两个状态：`selected_page` 存在 `rental_probe:{cid}`，只有核验通过才写 `sources`。
- 来源身份 = `source='xingfuli', kind='community', sid=<真实 neighborhood_id>`，种子另存 `seed_listing_id`。
- 平台地址存 `platform_address`，**不占用来源记录的 `address`**：平台写法与目录写法不同，
  放进 `address` 既会触发注册表“同名异址”的自动否决，又可能变成小区自身的地址证据（租金资料不得改变用途与地址）。
- `registry.auto_associate` 的通用相似度分支会把分区变体绑上去，幸福里来源必须带 `auto_association_disabled` 并走本契约的证据判断。
- 人工决定在写入前重查（见 `xingfuli_sources._human_veto`）：拒绝对、准入锁、审核锁、来源已有其他有效关联。
  注册表的“同名异址”自动否决对幸福里不适用（地址不在 `address` 字段），由本契约的地址或位置证据判断。
- 自动发现**不**碰人工处理过租金来源的小区（`rejected` 关联的来源为 `fang`/`xingfuli`，或已有**当前**（幸福里）有效来源）。房天下已退役：历史房天下**关联**不再保护小区（否则 UI 显示未关联、自动匹配却永远跳过，自相矛盾），只有人工**拒绝**记录仍然保护。；高德、透明售房网、法拍来源的解绑/拒绝不属于租金决定，不得排除租金匹配或阻止绑定。统一使用 `providers.rejected_rental_communities(db)`，通过 `rejected.rid = sources.id` 判断来源类型，不能仅按 `rejected.cid` 全局屏蔽小区。人工点“探查”是显式重新处理，
  可以重新关联被解除的来源，但被拒绝的那一对仍然拒绝。房天下退役后，历史房天下的人工拒绝记录仍算人工决定并继续生效（只读保留，不参与任何当前来源选择或统计）。

### 请求面
- 白名单：`m.xflapp.com` 的 `/f100/api/search`（参数限 `city_id/house_type/channel_id/full_text/count/offset/page_type`）、
  `/f100/api/neighborhood/info`（仅neighborhood_id）、`/f100/api/same_neighborhood_rent`（neighborhood_id/city_id=1853/offset=0/count=10）、`/zufang/hz-数字.html`、`/zufang/neighbor-house-list/hz-数字.html`。旧`/xiaoqu/hz-数字.html`只保留只读对照入口。
- **不要引入 m.99hdf.com**：总小区页在 xflapp 上直接可读。
- 搜索与探查共用同一限速/冷却槽（`RentalPublishLock(rentals/xingfuli_request)`），至少 3 秒间隔，一小时冷却。
- 预算按真实 HTTP 计：自动发现每轮 5 次，手动单小区探查最多 12 次；超限记 `deferred`，不记失败。
- 自动发现的预算只够看几个小区，因此按 `rental_xingfuli_auto_cursor` 轮转：没有游标就会每轮重复查同一个小区，
  其余小区永远轮不到。预算耗尽的小区保留位置，下一轮优先。

### 产品面
- 流程只有“点探查 → 选主页”，**不接受用户粘贴链接**，UI 不出现“去外部找链接”的引导。
- 自动发现在 `RentalRefreshService(auto_discover=True)` 时才启用（生产已开启，默认关闭以便离线运行与回退）。
- 待处理清单包含**没有租金来源的小区**（`reason='missing'`），否则管理页无法触达探查。
- 网页“采集任务”弹窗里“匹配租金来源”与“更新租金数据”是同一条租金流程的两步，收进**同一个区块**
  （`.directory-task-group`，标题“租金流程”）而不是平铺成两个互不相干的任务行；两个动作互斥，一个运行时另一个按钮禁用。
- “更新租金数据”行带**“继续采集（N）”**：N 是待采集小区数（尚未采集、失败或未完成），N 为 0 或算不出时按钮禁用；
  数量与实际继续采集的对象来自同一份筛选名单（见 [采集器口径](./xingfuli-rentals.md)），按钮上的数字不许骗人。
  已查完但无房源的小区算完成，不重复采集；继续采集保留已有成功数据。

## 4. Validation / Error Matrix
| 条件 | 结果 |
|---|---|
| 小区已有租金来源 | 拒绝探查/自动发现（ProbeInvalid 422） |
| 候选 revision 过期 | 409，提示刷新重选 |
| 候选带分期或区域冲突 | 422，不可绑定 |
| 未找到任何主页 | `homepage_not_found` + 重试 |
| 主页无租房入口 | `entry_not_found` + 保留已选主页 |
| 上游要求验证/冷却 | `cooling_down` / `upstream_failed` + 重试 |
| 预算耗尽 | `deferred` + 重试 |
| 探查中重复点击 | 返回同一个活动任务；`select`/`retry` 在有任务运行时 409 |
| 取消 | 停止网络，保留已选主页与旧绑定；取消后不再落库绑定 |

## 5. Good / Base / Bad
Good：目录“万科璞悦湾”自动命中平台同名小区，地址一致 → 自动绑定，下一轮采集。
Base：目录“白金海岸花园”对应平台“白金海岸”，名称不完全一致但位置相差约 12 米 → 不自动绑定，
人工选主页后系统核验入口并绑定。
Bad：把搜索返回的推荐房源当成命中；把白金海岸(南区)绑到白金海岸；把 URL 里的种子当小区 ID；
为省一次请求跳过入口归属核验。

## 6. Tests Required
`test_xingfuli_discovery.py`：URL 白名单、主页解析、通道形状、分期标记与行政区读取。
`test_rental_probe.py`：单候选自动绑定、多候选待选、分期/区域冲突拒绝、无主页与无入口区分、
归属不符不建绑定、过期 revision、运行中拒绝第二个任务、冷却状态、解绑后可重新探查、API 状态码。
`test_rental_xingfuli_sources.py`：强证据自动绑、位置证据（平台地址写法不同）仍可绑、
种子归属不符不绑、负例不绑、预算与轮转、刷新流程接线。
沿用 `test_xingfuli_rentals.py`、`test_rental_providers.py`、`test_rental_association_flow.py`、
`test_rental_refresh.py`；前端 `rental-probe.test.cjs` 与既有 rental 套件。

## 7. Wrong vs Correct
Wrong：`if search_response['status'] == 0: bind(search_response['items'][0])`。
Correct：搜索只用来点名要读哪个主页，身份、地址、坐标、入口全部来自主页与房源页。
Wrong：`source_id = url.split('hz-')[1]`。Correct：`source_id` 是 neighborhood_id，种子单独存 `seed_listing_id`。
Wrong：搜索条目带一个种子就直接绑定。Correct：种子必须经详情页与同小区列表核验后才可绑定。
Wrong：把平台地址写进来源的 `address`。Correct：写 `platform_address`，租金资料不得变成小区地址证据。

## 来源匹配提速契约（2026-10-29）

### Scope / Trigger
修改`matching.py`、`probe.py`、`discovery_checkpoint.py`、发现客户端或来源匹配按钮时适用。保留共享3秒限速、冷却、任务锁与发布锁。

### Signatures
- `SourceMatchingService.start(mode=None, *, _startup=False)`；POST请求`{"mode":"full"}`或`{"mode":"incremental"}`，非法模式422，互斥409。省略请求体/模式兼容原先自动续跑行为。
- GET增加`incremental_count`、`mode`、`current_community_name`、`current_step`及`diagnostics`；GET仅查本地状态，不启动网络。
- `DiscoveryCheckpoint`以`community_registry.meta`的`rental_discovery_steps:{cid}`保存版本、身份指纹及结构化成功步骤；不保存HTML、Cookie或核验授权，不建立第二个关联库。

### Contracts
- full清除本轮目标的派生断点，重查所有合资格且缺来源小区，包括待选择/未找到/失败；incremental处理remaining、新增未查和失败，跳过已完成待选/未找到。history保留以往完成结果，避免一次空增量丢掉历史。
- 人工跳过/拒绝及现有来源始终保护。恢复在途服务只恢复保存的remaining，不追加新小区；用户点继续才追加新增/失败项。
- 名称按normalized去重，主名加最多一个别名；完整检查当前通道所有相关候选后，只有一个候选且strong才提前结束。主页读取失败、竞争候选、预算/候选上限截断、搜索满20条或total超过返回数，均不得自动绑定。
- 只能证明已查询通道内唯一，不能证明全平台唯一。`HOUSING_XINGFULI_EARLY_STOP=0`关闭提前结束；仍保留不完整证据不可自动绑定的安全修复。
- 每个成功搜索/主页步骤先落SQLite，再进入下一步。有效空搜索也保存24小时；失败/验证页/冷却不保存。身份指纹包括名称/别名/地址/区域/坐标；身份、版本变化或步骤过期/损坏后重查。缓存按小区隔离，身份判定每次重算。搜索页步骤（含 `complete=False` 的满页）按 offset 逐页缓存并复用，作为翻页进度；真实推进由下一 offset 的请求给出（2026-10-30 分页续查，替代“不完整搜索步不参与缓存复用”的旧规则）。
- `HOUSING_XINGFULI_DISCOVERY_CACHE=0`关闭缓存读写。缓存不计HTTP预算；每个真实请求（包括列表核验）之前检查取消与预算；真实传输继续检查冷却/限速。
- 恢复/选择时刷新主页租房入口，然后重新执行详情和列表两次归属核验。新鲜主页与绑定时的当前目录信息重新评估：搜索自动决策须strong；人工选择允许证据缺口但不得有冲突。不要用`automatic=False`推断“用户已经选过”：显式单小区搜索也属于自动决策。
- `diagnostics`统计本次启动的requests、cache_hits、wait_seconds、http_seconds、elapsed_seconds；probe另记early_stop。每个HTTP步骤更新，批次汇总当前及已完成小区。新点击启动时请求诊断重置，恢复保留业务结果计数。

### Validation & Error Matrix
|情况|行为|
|---|---|
|未知mode|422，不启动任务|
|增量0项|按钮禁用；API允许空任务，不发HTTP|
|成功空搜索|缓存24小时；继续不反复查已完成未找到项|
|主页/搜索读取失败或截断|不自动绑；有候选留待选，无候选记失败，可增量重试（截断搜索步不被缓存复用，重试真实发请求）|
|预算耗尽|deferred，不越预算核验列表|
|取消/进程退出|保留已成功步骤；恢复重做未成功步骤及入口核验|
|坏缓存/过期/身份变化|重查，不伪造成功空结果|
|权威数据库读取失败|失败关闭，不继续绑定|

### Good / Base / Bad
Good：首通道完整、唯一强候选，1搜索+1主页+2核验，共4请求。Base：证据不足继续通道/别名或人工选择。Bad：第一个strong出现就绑定、忽略读取失败的竞争候选、复用旧详情归属直接绑定。

### Tests Required
`test_matching_speed.py`覆盖6→4请求、唯一/竞争/截断、缓存有效空/过期/损坏/输入变化、失败不缓存、强制进程退出、恢复刷新入口/双核验、预算、模式及API、启动恢复不扩队、累计请求与功能关闭；原probe/split/discovery/source套件继续执行。前端directory-flow验证两个mode的点击、空增量/运行/租金更新互斥，position-status断言限定高德任务行，不能误判租金说明。

拒绝来源隔离回归：`test_matching_speed.py` 验证高德解绑后 full/incremental 均重新入队且成功绑定，原高德拒绝记录仍保留；解绑后仍不入队且绑定被拒绝的是租金来源（幸福里；历史房天下拒绝记录作为人工决定继续保留）。`test_rental_xingfuli_sources.py` 验证自动发现也能为有高德解绑历史的小区绑定来源。

### Wrong vs Correct
```python
# Wrong: cached strong identity means entry is safe to bind.
bind_source(registry, old_community, cached_candidate, seed=old_seed)
# Correct: refresh homepage entry, re-evaluate current identity, then check both owners.
info = client.community_info(candidate['neighborhood_id'], fresh=True)
entry = client.rental_entry(candidate['neighborhood_id'])
# Recompute evaluate(...), verify detail + same-neighborhood list, then recheck under publish lock.
```


## 来源匹配资料 API 与按需入口（2026-10-29，替代上述主页读取实现）

- `XingfuliDiscovery.community_info(nid)`：单次GET `/f100/api/neighborhood/info?neighborhood_id=...`，验证status=0、目标ID和杭州city_id=1853、名称/地址字段、有限GCJ02坐标。`district_name`作为额外区域证据，和地址中的区域分别检查，任一冲突均禁止自动/人工绑定。
- `XingfuliDiscovery.rental_entry(nid)`：单次GET `/f100/api/same_neighborhood_rent?neighborhood_id=...&city_id=1853&offset=0&count=10`，验证items/total/has_more。只提取去重的数字种子；条目无neighborhood_id不等于归属已证明，若字段存在且冲突则拒绝。
- 搜索候选只查资料，`rent_total=null,seeds=[]`表示入口尚未查询，不是零房源。有竞争、不完整或冲突时不预取入口。唯一完整强候选或人工选择后才获取入口；真实成功空入口记entry_not_found并保留选择，失败记upstream_failed，验证/限流持久化冷却并映射cooling_down。
- 绑定前保留详情与同小区列表双核验。搜索条目种子不能替代新鲜入口。来源绑定/拒绝、候选revision、前端业务stage、full/incremental和互斥语义不变，资料和入口进度分别沿用homepage/resolving_entry显示。
- `DiscoveryCheckpoint.VERSION=2`，缓存键按search/community_info/rental_entry分开；旧版homepage缓存失效，不重写来源或人工决定。成功步骤逐个持久化，失败不缓存。选择/恢复必须fresh=True刷新资料，按当前身份重新evaluate；入口每次解析绑定都刷新，历史入口不是绑定授权。每个API请求单独检查预算/取消并计诊断，不允许组合两请求只检查一次。
- 当前3秒共享间隔来自列表抽样任务；本任务不再修改限速、冷却或浏览器容器。租金采集仍按独立列表API抽样契约。
- 性能边界：唯一强候选冷启动由原4次变成5次（搜索+资料+入口+详情核验+列表核验）；多候选待选不取入口。不得把接口响应更轻等同于总耗时必然更快。真实小批对照记录API/HTML请求数、等待和HTTP耗时，不能以测试绑定成功声称全量性能达标。
- 必要回归：`test_xingfuli_source_api.py`覆盖真实适配器五请求/无主页HTML、待选不取入口/选择后只取目标、逐请求预算2/3/4边界、空入口与API失败区分、跨小区种子拒绑、新鲜区域冲突、旧缓存迁移/损坏/过期、取消/验证冷却和严格URL参数；既有probe/matching/split/source回归继续执行。

## 名称中点兼容（2026-10-30）
- 幸福里专用 `rental_name_key` 在既有NFKC/去空白/大小写归一化后忽略 `·•・‧∙⋅･`；候选相关性、搜索名去重和最终身份判断共用该函数。不修改原名称、目录全局 normalized 或持久化身份。
- `绿城卓越·傲旋城` 与 `绿城卓越傲旋城` 按完整名称一致判断；数字、括号及分期信息保留。原有完整搜索唯一候选、区域/位置规则、入口归属核验、人工决定保护不变。
- `test_rental_probe.py` 覆盖七种中点、手动/自动搜索均能绑定、原名保留，以及不同分期不能绑定。

## 同小区多页房源的搜索推进（2026-10-30）
- 二手房搜索分页的单位是原始房源卡片，不是聚合后的小区ID。`search_page_fingerprint` 以排序后的原始卡片ID（无ID时为完整条目JSON）计算，不能因连续两页属于同一小区就停止。真正重复的原始页仍禁止自动绑定，并显示重复房源原因。
- 末页 total 判断使用 `offset + len(items)`，不把全局total与当前页长度单独比较。满页继续查下一页，保留预算、完整唯一候选与归属核验门槛。
- DiscoveryCheckpoint版本升级为4，保存每页fingerprint；恢复时必须还原该字段，旧版本检查点失效后重新搜索。兼容旧测试适配器无原始页签名时保留原保守判断。
- 回归覆盖同一小区连续不同房源页及断点恢复、末页total=35/offset=20/15条、真正重复页即便误报完成也不自动关联。

## 小区类型注释兼容（2026-10-30）
- `without_community_type_label` 仅忽略完整的 `(小区)` / `（小区）` 类型注释（允许括号内空白），供 `rental_name_key` 和 `phase_of` 共用。贺田尚城与贺田尚城(小区)按同名判断，展示仍保留平台原名。
- 不泛化删除括号；一期、南区、公寓及未知范围限定继续校验，`(小区)(一期)`仍识别一期。原完整唯一候选、地区位置、人工决定和房源归属校验不变。
- 旧待选候选可能保留误报conflicts，部署后重新探查刷新证据；后端人工select也会重新计算，不能因历史误报而拒绝合法类型注释。
- 测试覆盖半/全角括号、空白、自动匹配、旧候选人工选择、类型注释与真实分期并存。

## 失效主页恢复与候选证据（2026-10-30）
- 新一轮start必须清掉selected_page；身份复核发现冲突或不再满足自动身份条件时，清掉旧选择，返回带evidence/evidence_gaps/conflicts/strong的最新候选及具体原因。
- needs_homepage_selection状态的retry必须重新search，即使旧记录残留selected_page；入口失败/冷却/中断等保留有效选择的状态继续原入口核验逻辑。
- 前端遇到历史缺失证据数组的候选，显示重新探查提示并禁用选择，不能因读取conflicts.length崩溃或默认放行。实际区域冲突仍不可绑定。
- 回归覆盖错误桐庐主页复核、旧待选记录重试搜到正确候选、新搜索不残留旧选择、历史残缺候选安全展示。

## 已关联来源提示（2026-10-30）
- `_human_veto` 拒绝占用来源时，从来源的当前 `community_id` 查询目录名称，并返回“该幸福里来源已关联：名称（小区ID：ID），请先核对”；名称缺失仍显示已有ID。
- 仅补充诊断，不解除、迁移或共享来源；原关联唯一性及人工决定保护不变。`test_rental_source_owner_message.py`验证占用方信息和拒绝后关联不变。

## 空租房结果提示与分类（2026-10-30）
- 探查入口返回 seeds=[] 且 rent_total=0 时记录新状态 `no_rental_listings`，提示“暂无在租房源，暂时无法采集租金；可稍后重新查询，无需更换主页”。不创建来源，允许稍后重新查询。
- 来源清单将该状态投影为 `no_listings`（暂无在租），不归 search_failed；批量来源匹配仍计入 missing，failed不增加，已查完空结果不由继续匹配反复查询。
- 有房源数量但缺seed仍为 entry_not_found，明确“平台显示有租房房源，但未返回可核验的房源入口”；房源归属未通过提示核验未通过。上游请求异常保留 upstream_failed，不冒充正常空结果。
- 前端状态、重试入口及列表类别同步新增；`test_rental_empty_status.py`覆盖清单和批次计数，既有错误归属与重试测试保持有效。

## 人工选择整小区下分园（2026-10-30）
- 用户明确允许目录整小区关联幸福里分园。`evaluate(...,allow_subdivision=True)`仅供人工选择、人工入口恢复及发布复查；自动搜索及自动绑定保持原分期门槛。
- 仅当目录主名没有明确分期、去掉候选分园括号后的主体名称与目录未分期名称/别名匹配时，人工判断可接受该分园；地区冲突、不同主体、目录已有明确分期而候选不同仍拒绝。保留来源唯一性、人工决定及租房列表归属检查。
- GET probe在待选状态重新计算每个候选的`manual_selectable:boolean`和`manual_scope:string`，不修改存储或自动strong。旧待选记录部署后也可获得人工选择权限。POST select不信任这些客户端字段，重新计算；新鲜主页及落库前复查同样规则。
- 前端仍要求完整证据数组；人工可选分园按钮显示“选择这个分园”，并提示“租金样本仅来自该分园”。来源审计证据保留人工选择分园及范围说明，不宣称分园样本覆盖整小区。
- 测试覆盖留园/观园不自动绑但人工可选、手动落库method及范围证据、跨区/主体/明确分期冲突不可选、候选卡片按钮权限及提示。

## 待选择四列摘要（2026-10-30）
### Scope
只调整租金来源“待选择”为小区/候选情况/待确认原因/操作四列；核对候选打开原弹框，无最近处理列。未查询Tab改名“未完成”，其余Tab保留原列表。
### Signatures
GET `/rentals/association-tasks` 待选择条目增加 `address,candidate_count,selectable_count,selection_reason`，`candidates`返回白名单摘要 `{id,name,manual_selectable,manual_scope}`；其他类别的candidates仍为空。
### Contracts
`selection_summary`从保存的probe候选和当前目录身份计算人工可选权限，不请求上游、不更新探查状态。候选列展示前两个名称及完整总数/可选数量，不展示相似度。先给出全部不可选的具体冲突，再保留明确搜索/身份变更原因，之后才使用分园或多候选提示。
### Validation / Errors
旧接口无新增字段时显示已有候选信息或“候选资料待刷新”，不得虚构可选数量；读取失败沿用原API错误。无候选依然可打开弹框重新探查。
### Cases
两个分园显示数量2及名称、分园选择提示；全部跨区显示可选0及实际区域冲突；候选超过2个截断名称但保留总数。表格操作只按community_id打开弹框，不执行关联。
### Tests
`test_rental_selection_summary.py`验证当前权限、总数、地址、具体原因及GET不改probe状态；`rental-selection-table.test.cjs`验证四列、名称截断、原ID回调、缺失字段、零可选和HTML转义。
### Wrong vs Correct
Wrong：给每行单独请求probe，或展示固定空candidates。Correct：单次清单请求投影已存证据，弹框再读取详情；来源确认继续走原revision和归属核验。

## 已采集计数（2026-11-04）
### Scope
租金来源待处理清单只含待处理小区，已关联幸福里来源的小区被排除，此前页面无任何位置显示已采集总数。
### Signatures
GET `/rentals/association-tasks` 返回体增加顶层 `associated_count:int` = `len(active_sources(registry))`；清单条目结构不变。
### Contracts
"已采集"口径是当前已关联幸福里租金来源（`active_sources`，含刚绑定、等待下一轮采集的小区），不是"本轮成功采集"；人工"已跳过"（decision=skipped）不计入。前端渲染为 `.directory-static-count` 静态标签，不参与筛选——已关联小区不在清单内，无可筛列表。
### Validation / Errors
接口失败沿用原503语义；前端 `associated_count` 缺失按0显示，不虚构数字。
### Cases
已关联1个、待处理2个时：items只含待处理2个，associated_count=1，标签显示"已采集 1"；目录合格小区总数=待处理计数之和+已采集数。
### Tests
`test_review_api_reports_associated_count`（test_rental_association_flow.py）断言绑定1个来源后 items 只剩其余小区且 associated_count==1。
### Wrong vs Correct
Wrong：把"已采集"做成disabled筛选按钮（假按钮），或把人工跳过计入已采集。Correct：静态只读标签加悬浮说明写明口径。

## 萧山接壤街道的租金来源资格与区域冲突（2026-12-29）

### Scope
滨江规则不变。萧山只有盈丰、北干、城厢、闻堰四个街道能发现、绑定、采集幸福里租金：以 GCJ-02 坐标落在围栏内为准（目录视图的 `coverage_street`），透明售房网板块名、平台地址文字都不算归属证据。
### Signatures
- `association.rental_area(community) -> bool`：滨江恒 True；萧山要求 `coverage_street` 非空。
- `association.eligible_communities(registry)`：两种模式都返回目录视图（带 `coverage_street`），第二个返回值是视图条数。
- `association.check_rental_binding(registry, db, community)`：在关联事务内重算萧山小区的当前准入，失败抛 `ValueError`。
- `providers.rental_region_conflicts(community, source) -> list[str]`：唯一的区域否决实现，候选评估（`evaluate`）、绑定（`bind_source`）、台账关联（`_associate`）和历史关联复核共用。
- `providers.active_sources(registry, *, include_conflicts=False)`：默认剔除区域冲突或已不再合格的萧山绑定；`include_conflicts=True` 只供来源管理页展示与解除。
- `xingfuli_discovery.address_district`：只识别杭州真实行政区名（滨江/萧山/上城/拱墅/西湖/钱塘/余杭/临平/富阳/临安 + "区"）。
- `core.coverage.XIAOSHAN_STREET_PATTERN`：匹配地址里的"北干街道""瓜沥镇"，返回裸街道名；必须覆盖萧山**全部**街道和镇，法拍与租金共用。
### Contracts
一条萧山来源与目录小区冲突，任一成立即否决：
1. 平台地址的行政区 ≠ 目录行政区；
2. 平台区域字段 ≠ 目录行政区；
3. 平台带 GCJ-02 坐标时，坐标所在街道 ≠ 目录 `coverage_street`，或坐标不在四街道内；
4. 地址里出现的街道/镇名不通过 `core.coverage.street_address_matches` 校验（非目标街道算冲突；仅当平台 GCJ-02 坐标实证落在盈丰且目录街道为盈丰时，地址写「宁围街道」视为历史拆分兼容）；
5. 既无坐标，也无平台区域或地址行政区可核对。

- 名称一致不能覆盖区域冲突；`xingfuli_pilots` 的试点按 district 匹配目录小区。绑定记录写入不带"区"的 `district`。
- 被否决的既有绑定**保留在台账**：来源管理页仍显示"已关联"，但不进入刷新范围、租售比历史和全览统计；改绑前必须先解除原关联（台账的"一小区一幸福里来源"约束仍生效）。
- `load_yield_history` 对萧山只采用与当前有效来源一致的 run 样本；没有有效来源直接返回 `available: False`。
### Validation / Errors
| 条件 | 结果 |
|---|---|
| 萧山小区未定位或坐标在四街道外 | 不在待处理清单；`check_rental_binding` 抛"请先核实小区位置是否位于萧山接壤街道" |
| 候选触发任一冲突 | `evaluate` 返回 conflicts，`selectable=False`、`strong=False`；`bind_source`/`_associate` 抛第一条冲突 |
| 既有绑定后来出现冲突 | 不出现在 `active_sources(registry)`，出现在 `active_sources(registry, include_conflicts=True)` |
| 同一小区已有幸福里来源再绑 | "该小区已有幸福里关联，请先解除原关联" |
| 同名小区分属两区 | 滨江的小区不能匹配萧山的试点或候选 |
### Cases
- Good：目录小区在北干，平台坐标在北干、地址"萧山区北干街道…" → 无冲突。
- Base：平台无坐标，区域"萧山区"、地址"萧山区金城路1号"，目录在北干 → 仅凭区域证据放行。
- Bad：目录在北干，地址写"萧山区宁围街道…"（坐标仍在北干），或目录在盈丰、无坐标但地址写"萧山区宁围街道…" → 冲突，名称一致也不可选。
### Tests
`tests/test_xiaoshan_rental.py`：未定位时资格为空；定位后发现→绑定→刷新全链路且 `load_verified_mappings` 只含有效来源；小区重新定位到四街道外后映射清空而 `include_conflicts=True` 仍可见；六种区域变化（坐标出界、宁围街道地址、滨江区、带"市"前缀的滨江地址、无坐标、无任何证据）均不可选且关联抛错；试点必须匹配已知行政区。
### Wrong vs Correct
Wrong：`from src.core.coverage import XIAOSHAN_STREET_PATTERN` 这类跨模块常量只写导入不写定义，或各模块各抄一份街道清单。Correct：街道匹配模式只定义在 `core/coverage.py`，由围栏字典和一份非接壤街道名单生成；改接壤范围时两处自动同步。
Wrong：区域否决只在候选评估时做，历史绑定不再复核。Correct：候选、绑定、台账关联、`active_sources` 四处调用同一个 `rental_region_conflicts`。
