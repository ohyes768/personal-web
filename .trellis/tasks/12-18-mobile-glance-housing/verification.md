# 验收记录 · 购房概览（12-18-mobile-glance-housing）

本机验证（2026-12-18，执行小伙子，工作区 F:\personal-projects\personal-web，基于 2ccef3b8 未提交改动）。
方法：本地 Node 模拟服务器挂真实 `nginx/html/m/index.html`，Playwright Chromium 390px 视口，
网络响应由 fixture 控制（fixtureA/B 汇总相同明细不同、fixtureC 边界、fixtureEmpty 全空），
服务端对 `/api/map/second-hand-overview` 计数验证请求次数。

## 已验证（全部 PASS）

- AC1：360/390/412px 无横向滚动；三页签齐全；初次打开宽基；`m_view=housing` 恢复购房页。
- AC2：宽基页 0 次购房请求；进入购房 1 次；成功态快速来回切换仍 1 次；恢复购房页 1 次；
  宽基卡与雪球子页切换后仍可用。失败（error）态重进页签不自动重发，仅手动重试触发。
- AC3：268 套 / 12 月 16 日采集 / +4.7% 方向正确；真实 0 套保留显示；0 变化显示「持平」；
  快照超 30 天标「历史快照 · 11 月 5 日采集」。
- AC4：主价 43,280 与「成交月份 2026-11」「统计 86 个有价小区 · 小区等权」同月同源；
  街道价取同月点；滨盛缺价显示「—」；上月价 42,150 不被借用。
- AC5：缺签约仍可读价格、缺价格仍可读签约；401 →「登录失败」提示；超时 →「读取超时」；
  整组空 →「暂无滨江二手房概览数据」；失败显示重试按钮，恢复后重试/重进成功；
  401 期间不重复发请求。
- AC8：fixtureA 与 fixtureB（rows 内小区名、历史价格、租售比全部不同）渲染输出逐字一致；
  唯一测试小区名/明细字段 token 在速览 DOM、页面节点 innerHTML、localStorage、
  sessionStorage、console 均未命中；持久化仅 `m_view`/`m_sb_sub`；网络响应本身含明细（符合预期）。
- AC7（页面部分）：卡片为真实 `<a href="/map/">` 链接（跳转目标本机无地图应用，仅验证链接属性）。

## 审查修复（两个只读审查子代理后合入并回归通过）

- nginx（规格审查发现）：`$housing_glance_realm` 原按 `$uri` 匹配，但精确 location 内
  rewrite 会把 `$uri` 改写为 `/api/...`，而 auth_basic 属 access 阶段（晚于 rewrite），
  免密将永不生效。已改按 `$request_uri` 匹配并以 `(\?|$)` 兼容查询串；web.conf 注释与
  implement.md 结论同步更正。
- 前端（质量审查发现）：新增 `.close.na` 弱化样式（缺失「—」不再 21px 加粗）；
  `fmtCaptured` 日期粒度统一钉 `+08:00` 时区；失败态由 `idle` 改 `error` 且仅手动重试
  强制重发（`loadHousing(force)`），重进页签不叠发请求。修复后主场景 26 项 + 边界 17 项
  全部重跑 PASS（含新增断言「失败后重进不自动重发」）。

## 交付前样式修复（规划 bot 截图复核发现）

- 缺陷：`.card` 样式原选择器为 `div.card`，购房卡是整卡链接 `<a id="house-card">`，
  全部落到浏览器默认链接样式（蓝色下划线、无白底/内边距/圆角）。
- 修复：选择器改为 `.card`（div 与 a 共用同一观感），并加
  `a.card:focus-visible { outline: 2px solid #4a7dbd; outline-offset: 2px }` 保证键盘焦点可见；
  整卡可点击与「打开购房地图 ›」入口不变。
- 回归（verify-style.js 13 项 + 主场景 26 项 + 边界 17 项全部 PASS）：
  计算样式 text-decoration none，背景 rgb(255,255,255)、圆角 12px、内边距 12px 14px、
  边框与文字色均与 div 卡一致；Tab 键焦点落在卡上 outline solid 2px；401 缺数据态同样无下划线、
  重试按钮可见；360/390/412px 无横向滚动；原模拟场景（懒加载去重、AC3/4/5、AC8 明细隔离）无回归。

## 部署与 AC6 鉴权实测（2026-12-18，NAS 本机 lead）

- 已执行 `./scripts/deploy-nas.sh nginx`：`nginx -t` 通过后 docker compose restart nginx，reload 成功。
- AC6 鉴权矩阵（`https://127.0.0.1:9443`，mobile-phone1 证书）：
  | 场景 | 结果 | 期望 |
  |---|---|---|
  | 无证书无凭据 GET | 401 | 401 ✓ |
  | 有效证书 GET | 200 | 200 ✓ |
  | 有效证书 GET 带 query | 200 | 200 ✓（`$request_uri` 正则生效）|
  | 尾斜杠 `/second-hand-overview/`（证书）| 401 | 401 ✓ 走原 location |
  | 证书 POST | 401 | 401 ✓ 非 GET 回落 |
  | 其他 `/api/map/` 路径（证书 GET `/api/map/communities`）| 401 | 401 ✓ 未扩大免密 |
  | 错误 Basic 密码 | 401 | 401 ✓ |
- 相邻回归：`/m/` 无证书 401、证书 GET 200；原 `weekly` 免密仍 200；`sharpe-board` POST 仍 401。
- 概览接口证书 GET 返回 `success=true`，含 `latest_signings/region_trend/streets` 等汇总字段。
- **未验**：「正确 Basic 可读」——明文密码不在 NAS，`web.htpasswd` 文件本身未改动、错误密码正确 401，
  实际凭据可读性留待下次用真实密码/真机时顺手确认（风险极低：该路径回落逻辑与原有规则一致）。
- AC8 日志部分：nginx access log 无概览接口以外的明细落点；概览请求日志仅含路径与状态码。

## 待验项（保持未勾选）

- AC6 残项：正确 Basic 凭据可读（见上）。
  有效证书免密读概览；无证书无密码 401；正确 Basic 可读；非 GET、其他 `/api/map/`
  路径、尾斜杠 `/api/map/second-hand-overview/`、宽基与基金免密无回归。
- AC7（设备部分）：小米 Chrome 独立模式真机验证返回速览、登录提示与截图。
- AC8（明细部分）：已由本机 fixtureA/B 验证；部署环境日志抽查无明细落点。
- implement.md「小米 Chrome 与电脑」场景的视口/耗时记录与脱敏截图。

## 测试产物

修复后截图已归档本任务目录（可读路径 F:\personal-projects\personal-web\.trellis\tasks\12-18-mobile-glance-housing\）：
shot-final.png（正常 412px）、shot-edge.png（边界：0 套/历史快照/缺价）、
shot-style-360.png / shot-style-390.png / shot-style-412.png（三宽度）、
shot-style-401.png（401 重试态）。模拟服务器与脚本在 %TEMP%\house-glance-test\，
验证产物不入提交。
