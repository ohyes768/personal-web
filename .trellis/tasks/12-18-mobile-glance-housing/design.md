# 设计 · 一个入口，一张滨江二手房卡

基于 personal-web `2ccef3b8` 的本地源码。入口沿用 `nginx/html/m/index.html` 的分段导航。默认不加载地图应用，不引入地图 SDK。以下数字仅为排版示例。

```text
  宽基趋势     雪球三分法    [购房]

  滨江二手房             透明售房网
  近 30 日签约               268 套
  12 月 16 日采集  ·  较上月窗口 +4.7%

  11 月样本均价        43,280 元/㎡
  统计 86 个有价小区 · 小区等权

  西兴  46,200        长河  43,500
  浦沿  37,600        滨盛       —
  单位 元/㎡           打开购房地图 ›
```

真实展示保留年份，使用可换行的文字和两列布局。卡片以一个真实链接进入 `/map/`，重试按钮放在链接外。网页 `apps/housing-map/src/app/page.tsx` 默认地图，可恢复上次页签，已支持的小区详情参数不能直达全览。首版不虚构 `?tab=market` 或改写地图的会话存储。用户可在地图内选「滨江二手房全览」，完整版可能要求密码。

## 读数契约

沿用 `apps/housing-map/src/components/community/SecondHandOverview.tsx` 的请求 `GET /api/map/second-hand-overview`。nginx 将其转给后端 `/api/second-hand-overview`。核对 `backend/housing-map/src/api/routes.py` 和 `src/services/second_hand_overview.py`。仅处理 `success === true` 且 data 为对象的结果。

| 卡片内容 | data 字段 | 显示规则 |
|---|---|---|
| 近 30 日签约 | `latest_signings.total`、`captured_date`、`month` | 每小区每个采集月取最后一次窗口值再合计。采集日取最近日期，只有月时标「采集月」。0 是有效观察。不能用街道套数求和替代。 |
| 较上月窗口 | `latest_signings.mom_percent` | 接口已给百分数，带正负号，保留一位小数。0 显示持平，空值省略。 |
| 区域样本均价 | `month` 及 `region_trend` 中同月点的 `avg_price`、`community_count` | 取服务端共同统计月，按有价小区等权。不得直接取趋势数组尾值，不能把不同样本月份的差值当作同小区涨跌。 |
| 街道样本均价 | `streets[].name`、`month`、`current.avg_price` | 按西兴、长河、浦沿、滨盛的固定顺序按名匹配，月与 data.month 相同且值有效才展示。街道和看板「板块」口径不同。 |

价格只接受有限正数，千分位、四舍五入到元。无有效统计月时不从历史趋势补价，保留签约栏。单项异常仅降级该项。签约快照距上海当前日超过 30 天时标为历史快照并保留原日期。数据源只覆盖收录的滨江二手房小区，样本会变，首版不提供价格环比。

## 加载与权限

- 把现有 `switchView` 的二选一改为显式的 index、sb、housing。仅进入 sb 时触发 `switchSb`。保留 `m_view` 和 `m_sb_sub`，未知值回到 index。恢复购房页也走同一个加载入口。
- 使用现有 `fetchJson` 的 no-store、超时和认证错误映射。一次页面会话按需加载，共用进行中的请求，失败可手动重试。仅保留当次概览内存数据，不把完整返回值写入本地存储或日志。
- 已确认复用完整响应。持证设备可从网络响应读取 `rows` 中的小区名称、历史价格与租售比。显示范围由前端控制，接口仍返回明细。本轮不增加后端摘要接口。
- 解析后只提取 `latest_signings` 的汇总字段、`month`、`region_trend` 中匹配月份的均价与样本数、`streets` 的同月街道名与均价。页面状态和请求复用只保留提取后的汇总。忽略 `rows` 和 `street_trends`，不得从明细重算、补缺，或把明细写入隐藏节点、本地存储、缓存及错误日志。
- `nginx/web.conf` 的 `/api/map/` 有路径改写。建议为概览设置精确 location，直接代理到原 upstream 的 `/api/second-hand-overview`，沿用 Host 与真实 IP 传递。用现有 `$mobile_realm` 仅在此精确路径、GET 且客户端校验成功时免 Basic，其余默认 personal，保留密码文件。避免依据发生改写后的 URI 错配，不扩大到 `/map/`、其他接口、HEAD、写入或刷新。
- 页面数据用文本节点渲染。保留原查询参数及代理行为，不引入新证书、匿名例外或额外线上服务。
