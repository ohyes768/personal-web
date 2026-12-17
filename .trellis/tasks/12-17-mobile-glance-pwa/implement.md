# 实施与验收 · 已授权开工

主人已确认首版范围。先从阶段 1 开始。提交和推送另行确认。各阶段的独占写入范围和依赖如下。

| 阶段 | 独占写入范围 | 依赖与并行 |
|---|---|---|
| 1 基线 | 只读 | 最先核对本地代码和任务，NAS 现状在上线前补齐 |
| 2 静态页与登录回退点 | `nginx/html/m/index.html`、`nginx/html/m/manifest.json`、`nginx/html/m/icons/`、`nginx/web.conf` 的速览路由 | 依赖 1 的本地核对。静态页、安装资源、路由可分开并行，与 3 互不写入 |
| 3 证书 | 仓库外的 NAS 私有区、nginx 的 ssl 目录和指定手机 | 核实 1 的挂载后进行，可与 2 并行。先在隔离环境用测试证书验证 |
| 4 鉴权 | `nginx/web.conf` 的鉴权配置 | 2 完成路由后接手该文件，候选配置可与 3 并行，生效依赖 2、3 和 NAS 基线 |
| 5 验收 | 仅测试记录 | 依赖 4，电脑与手机可并行 |
| 6 换 CA 演练与回退 | 隔离环境的证书和信任文件，实际丢机时才替换线上信任 | 复用 3、4 的步骤，先验证旧证书可用。不得与同环境的 4、5 并行 |

## 1. 建立基线

- [ ] 核对 [需求](prd.md) 与 [设计矩阵](design.md)。保存现用配置和权限，记录 NAS 实际容器名、挂载、配置指纹与现有地址判断。用外网和局域网分别记录原有站点、API、同端口 clip 和电脑提示行为。检查 `nginx -V`、生效配置中的 geo/map、TLS、来源 IP 和会话恢复配置。敏感内容仅本地核对。（本地部分已核对，NAS 部分待阶段3/4 上机）
- [x] 核对 `backend/index-trends/src/api/routes.py` 与实际响应。确认趋势详情页所用脚本和请求都落在计划范围，若访问额外路径先查明用途，不扩大整站权限。

## 2. 静态页与受保护安装资源

- [x] 按设计实现 `nginx/html/m/index.html`，整卡跳转、一次请求、通道提示和分项降级；创建 `manifest.json` 与图标。清单链接使用 `crossorigin="use-credentials"`。
- [ ] 在同源测试环境覆盖 AC1–AC3、AC7，测 -1、0、25、75、100、101 和缺值。使用 DevTools 覆盖网络响应测试过期、错误、缺项。不得用本地 file URL 代替真实同源验收。
- [x] 先在候选配置加入 `/m` 和 `/m/`，验证 Basic 方式可独立工作，保存该版本作为关闭 mTLS 时的回退点。（候选文件 `nginx/web.conf.candidate-step1-static-m`，未改动现用 web.conf，未生效；Basic 方式需 NAS 验证）

## 3. 签发、导入与保管

- [ ] 在 NAS 管理员私有区新建手机专用 CA，加密保护私钥。为手机生成独立密钥，直接签发仅用于客户端认证的证书（CA:FALSE、clientAuth），验证证书链和用途。nginx 只需读取手机 CA 公证书。
- [ ] 导出带强口令的 p12，通过受控方式传输，口令另行传递。小米进入「设置 → 密码与安全 → 系统安全 → 加密与凭据 → 从存储设备安装」，按系统版本选择 VPN 和应用的用户证书。不要将 CA 装成系统网站信任根。
- [ ] 导入验证后清理中转文件、手机上的 p12 和临时可导出私钥。凭据不入库、不写入聊天或日志。

## 4. 鉴权与生效

- [ ] 按设计加入 http 级 map/geo 和 web server 的可选 mTLS。只重写指数 API 这一组 IP 与密码组合，逐项对照其他 location。不得关闭清单或图标鉴权。
- [ ] NAS 默认容器为 nginx。先比对宿主候选 `nginx/web.conf` 与容器 `/etc/nginx/conf.d/web.conf` 的内容指纹。确认一致后运行 `docker exec nginx nginx -t`，通过后才执行 `docker exec nginx nginx -s reload`。记录重载结果和实际路由验证。失败立即停止，恢复已验证版本。
- [ ] 注意 `scripts/deploy-nas.sh:190–204` 的 nginx 分支实际执行 compose restart。单文件 bind mount 可能仍指向旧文件。若指纹不同，不把旧配置的测试算作通过。先在相同镜像与挂载条件下只读挂入候选文件做 `nginx -t`，优先让现有容器读到一致文件再测试、重载。若必须重挂载，先说明短暂中断并确认维护窗口，按仓库方式重启后再核对指纹及 `nginx -t`，验证实际请求。

## 5. 外网与真机检查

逐项记录预期、实测与脱敏证据。使用全新连接并隔离 Basic 缓存。外网匿名示例为 `curl -sS -D - -o /dev/null https://web.duomi77.cn:9443/m/`。密码组加 `--user 用户名` 交互输入；证书组仅用受控测试凭据 `--cert-type P12 --cert 测试文件路径`，不能同时传密码。保持服务端 TLS 验证开启。

| 场景 | 期望 |
|---|---|
| 外网无证书无密码 | `/m` 301，目标 `/m/`、清单、每个图标、趋势页、带 model 的状态 API 均 401 且有 Basic personal 挑战 |
| 电脑无证书 | 正确密码访问上列受保护资源 200，错误密码 401。核实清单 JSON、图标 PNG、状态 JSON 内容。无新增选证干扰 |
| 外网仅有效证书 | 同一组读请求均 200，不能仅页面成功而状态接口 403。已登录时缺失图标 404。非目标后台和指数写操作仍按旧规则，使用隔离环境验证写权限，不触发生产刷新 |
| LAN 与回环 | 原指数 API 脚本仍免密，速览页面没有新增 IP 例外。按设计表回归 aweme、pending、kids、原 off 路径、service-manager 和 clip |
| 错误证书 | 过期或非受信的证书不能免密。区分主动送证被拒和未送证时的 Basic 挑战 |
| 小米移动网络 | 执行 AC6，记录首次系统授权与日常重开差异。查 Chrome 的清单、图标、独立安装、桌面冷启动、读数和跳转。反复选证、安装器 401 或只有快捷方式时保留证据，停止验收，不开放资源 |

## 6. 丢机换 CA 与回退

1. **换 CA**。丢机时若暂时无法切换，先恢复阶段 2 的密码登录版本。按阶段 3 新建独立 CA，为仍受信的设备重新签发并导入新证书。仅用新 CA 公证书替换 `/etc/nginx/ssl/mobile-ca.crt`，不保留旧 CA 信任，不改站点 HTTPS 证书。按阶段 4 核对文件、`nginx -t` 通过后重载，检查旧连接和恢复的 TLS 会话是否仍能免密。
2. **演练 AC8**。在隔离环境先证明旧证书可用，再换 CA。排除已缓存密码，验证旧证书无法免密、新证书能打开速览和趋势页并读数、电脑无证书仍能用密码登录。记录三组结果，不为演练替换生产 CA。
3. **回退**。切换失败时保持密码登录和原有内网例外，不恢复已失信的 CA。整项撤回时先恢复原站配置，测试并重载，验证原站后再撤下本次新增的静态文件。

## 实现记录（本地，2026-12-17）

### 阶段1 基线核对（只读）

- `/status` 响应结构核对（`backend/index-trends/src/api/routes.py:158–169` 注入 valuation；`services/trend_service.py:837–910` current_status）：含 `available/reason/model_kind/price_as_of/close/position_pct/region/data_status{state,reason}/snapshot_id`；`position_pct` 不裁剪（`core/models.py:162–181`，<0 → below_channel、≥75 且 ≤100 → upper、>100 → above_channel）；估值字段 `valuation.metrics.pb_mcw.percentile_pct` 与 `pe_ttm_mcw.percentile_pct`、`valuation.state/as_of`（顶层平铺为 pb 主口径）。估值服务未初始化时各 metric `state=disabled`，缺失值均为 null 不填零，与页面降级逻辑一致。
- design.md 基线行号与当前 `nginx/web.conf` 全部一致：server auth_basic L82、`/api/aweme/` L187、`= /api/process/pending` L201、kids L384/L400、`/index-trends/` L535、`/api/index-trends/health` L545、`/api/index-trends/` L554–565、clip server L746。
- `/index-trends/` 详情页（静态导出 index.html + chunks）引用全部为 `/index-trends/_next/static/*`；数据请求统一走 `lib/api.ts:16` `BASE=/api/index-trends/`（GET 读接口 + POST `/refresh`）。GET 读接口与静态资源均落在计划放开范围；POST refresh 属写操作，候选配置下外网仍需密码（$index_realm 对非 GET/HEAD 保持 personal），无需扩大权限。未发现计划外访问路径。

### 阶段2 静态页与安装资源

- 新增 `nginx/html/m/index.html`：竖屏优先单卡（max-width 412px，无横向滚动布局）；整卡 `<a href="/index-trends/">`；每次打开仅一次 `fetch('/api/index-trends/indices/000300/status?model=trailing_10y_weekly', {cache:'no-store', signal:AbortSignal.timeout(8000)})`；区域五区映射与提示文案严格按 design.md 表格（below_channel/lower → 偏低可关注、middle → 中性、upper/above_channel → 偏高谨慎）；`position_pct` 保留原始范围显示；`available=false`/`data_status.state!=ok`/区域未知/请求失败/401/超时各自显示可读原因（登录失败与无数据分开），stale 时仍显示读数但不给通道判断；估值 stale/empty/error/disabled 与单项缺失分项标注，缺失值不填零；无 Service Worker。
- 新增 `nginx/html/m/manifest.json`：name/short_name「今日速览」、theme_color/background_color、start_url 与 scope 均 `/m/`、display standalone；icons 引用 `/m/icons/icon-192.png`（192 any）、`icon-512.png`（512 any）、`icon-512-maskable.png`（512 maskable）。页面 `<link rel="manifest" href="/m/manifest.json" crossorigin="use-credentials">`。
- 图标：Pillow 脚本（临时文件在仓库外 %TEMP% 生成后清理）绘制暖纸底 + 暖橘趋势线 + 通道线简洁图标，实测 192×192 / 512×512 PNG 三枚，无中间产物入库。
- 自查：manifest.json `json.load` 通过；index.html 标签配对解析无残留；页面脚本 `node --check` 通过。本机无 nginx，`nginx -t` 未跑（标注）。

### 阶段4 候选配置（留档，未改现用 web.conf）

- `nginx/web.conf.candidate-step1-static-m`：现用 web.conf + `location = /m`（301 → /m/）与 `location /m/`（root /var/www/personal 下 m 目录、index index.html、no-cache、try_files 无 SPA 兜底、缺失图标 404、继承 Basic personal）。作为关闭 mTLS 的回退点。
- `nginx/web.conf.candidate-mtls`：在上述基础上——http 级新增 design.md 的 `map $ssl_client_verify $mobile_realm`、`map "$request_method:$uri" $web_realm`、`geo $index_trusted_lan`（192.168.31.0/24 + 127.0.0.1）、`map "$index_trusted_lan:$request_method" $index_realm`；web server 增加 `ssl_client_certificate /etc/nginx/ssl/mobile-ca.crt` + `ssl_verify_client optional`，`auth_basic` 改 `$web_realm`；`/api/index-trends/` 块以 `auth_basic $index_realm` 替代整组 satisfy any/allow/deny all/固定 realm，保留 htpasswd、rewrite、代理头。`/api/index-trends/health`、`/api/aweme/`、`= /api/process/pending`、kids 各块、既有 off 路径、clip.duomi77.cn server 逐项未改。
- 两份候选均未生效；上 NAS 后须先比对容器内 `/etc/nginx/conf.d/web.conf` 指纹，`nginx -t` 通过才 reload。

### 待验证清单（无法本地完成）

- 同源真实环境 AC1–AC3、AC7（-1/0/25/75/100/101 与缺值的边界表现、DevTools 覆盖网络响应）。
- AC4–AC6、AC8 全部（NAS 部署、Basic/证书矩阵、小米真机、换 CA 演练）。
- `nginx -t` 与候选配置实际生效（本机无 nginx）。Basic 回退版本在 NAS 的独立验证。
