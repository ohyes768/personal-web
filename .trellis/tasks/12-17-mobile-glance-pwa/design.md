# 设计 · 让手机凭证书打开速览

## 卡片与安装

- 在 `nginx/html/m/index.html` 实现静态页。参考 `nginx/html/index.html` 的 viewport、`fetch`、`cache: 'no-store'` 与 `AbortSignal.timeout`。从 `/api/index-trends/indices/000300/status?model=trailing_10y_weekly` 读取一次。`backend/index-trends/src/api/routes.py:158–193` 表明模型必填、已嵌入 valuation，策略仅支持科创50。
- `price_as_of` 为行情日，`valuation.as_of` 为估值日。读取 `valuation.metrics.pb_mcw.percentile_pct` 和 `valuation.metrics.pe_ttm_mcw.percentile_pct`（近 10 年 y10）；顶层估值分位为 PE，不能代替 PB。单项缺失分开标注。`valuation.state` 为 stale 时标注过期，empty/error/disabled 时标注不可用。
- 保留 `position_pct` 原始范围。以 `region` 为准，按 `core/models.py:143–181` 测试边界。`available=false`、`data_status.state != ok`、缺失或无效行情不输出提示，优先展示可读的异常原因。登录失败与无数据分开显示。

| region | 对照范围 | 区域 | 通道提示 |
|---|---|---|---|
| below_channel | p < 0 | 通道下方 | 偏低，可关注 |
| lower | 0 ≤ p < 25 | 低位 | 偏低，可关注 |
| middle | 25 ≤ p < 75 | 中部 | 中性 |
| upper | 75 ≤ p ≤ 100 | 高位 | 偏高，谨慎 |
| above_channel | p > 100 | 通道上方 | 偏高，谨慎 |

页面引用 `<link rel="manifest" href="/m/manifest.json" crossorigin="use-credentials">`。[MDN 清单说明](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest#deploying_a_manifest)要求同源受保护清单也指定凭据模式。TLS 选证由系统和浏览器处理，该属性不能保证安装器取图标或冷启动时自动选证。需分别实测。

`manifest.json` 提供 name、short_name、theme_color、background_color，start_url 与 scope 都为 `/m/`，display 为 standalone。使用同源 `/m/icons/` 下 192×192 和 512×512 PNG（purpose 为 any，可另设 maskable）。首版无 Service Worker。安装失败先查证书、凭据、响应类型和浏览器诊断，不以空 fetch 或匿名资源作为补救。

## nginx 决策与影响范围

基线是 `nginx/web.conf` 的 `localhost web.duomi77.cn:9443` 服务，另有同端口 `clip.duomi77.cn`。只在前一 server 配置 `ssl_client_certificate /etc/nginx/ssl/mobile-ca.crt`、`ssl_verify_client optional`，保留原服务端证书、私钥和 `auth_basic_user_file /etc/nginx/ssl/web.htpasswd`。使用专用 CA，不能信任通用根证书作为手机身份。可选验证发生在 TLS 握手阶段，无法按 URL 限制选证提示。电脑也要回归。

**范围选择。** 直接把全站 realm 切成 off 会使这张手机证书也能访问其他后台。首版在 server 使用变量并限定路径、方法。无证书仍走原规则。无效证书可能在进入 Basic 前被拒绝（nginx 内部 495），不要把无效证书当成无证书，不能承诺失败后自动弹密码。[nginx 客户端验证](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_verify_client)

在已有 map 旁的 http 上下文定义以下逻辑，供实施时核对。仅依据 nginx 校验证据和真实来源地址，不信任用户传入的证书状态或转发头。

```nginx
map $ssl_client_verify $mobile_realm {
    default personal;
    SUCCESS off;
}
map "$request_method:$uri" $web_realm {
    default personal;
    ~^(GET|HEAD):/(m|index-trends)/ $mobile_realm;
}
geo $index_trusted_lan {
    default 0;
    192.168.31.0/24 1;
    127.0.0.1/32 1;
}
map "$index_trusted_lan:$request_method" $index_realm {
    default personal;
    ~^1: off;
    ~^0:(GET|HEAD)$ $mobile_realm;
}
```

**逐项处理**（行号为规划时基线）

| 位置 | 处理与验证 |
|---|---|
| server L82，`/index-trends/` L535，新 `/m/` | 将 server 的固定 realm 改成 `auth_basic $web_realm`。只有两组页面及其静态资源的 GET/HEAD 可用有效证书免密码。其余继承路径如首页、`/dist/`、`/services/` 保持原密码与应用自身登录。 |
| `/m` 与 `/m/` | 精确匹配前者 301 到后者。后者使用 `root /var/www/personal`、`index index.html` 与 no-cache，目录直接映射到 m。无 SPA 兜底，已认证请求缺失图标应 404，不能返回 HTML。清单和图标均继承鉴权。 |
| `/api/index-trends/` L554–565 | 仅在此块用 `auth_basic $index_realm` **替代整组** satisfy any、allow、deny all、固定 realm。保留 htpasswd、rewrite 和代理头。原内网和回环照旧；外网读接口可凭证书或密码。写入如 `POST /api/index-trends/refresh` 仍需外网密码。精确 `/api/index-trends/health` L545 仍继承原密码规则。 |
| `/api/aweme/` L187、`= /api/process/pending` L201 | 两处显式 personal 和各自 IP 规则保留，手机证书不放宽外网访问。 |
| kids 的 collections、by-number L384、400 | 保留 satisfy any、白名单及 GET/HEAD 限制。继承变量在此仍为 personal。 |
| 已有 off | 保留 douyin/rss.xml、rss 及 relay、macro 两个 upload 和 analysis/snapshot、taskweb worker、parking/v1、review/ingest 的全部原有例外和上游校验。不得新增匿名路径。 |
| `clip.duomi77.cn` L746 | 不改此 server，回归其独立认证与 TLS。 |

**指数 API 为什么单列。** 原 [satisfy any](https://nginx.org/en/docs/http/ngx_http_core_module.html#satisfy) 要求至少一个模块明确放行。外网 IP 命中 deny all 时，仅把 [auth_basic](https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html#auth_basic) 设为 off 会跳过校验，可能仍返回 403。用 [geo](https://nginx.org/en/docs/http/ngx_http_geo_module.html#geo) 按原来源地址计算同一份白名单，再统一选择 realm。实施前核对真实客户端地址和模块支持，尤其排查外网经代理后是否误判为内网。不能直接删除 IP 规则而遗漏替代逻辑。

## 证书边界

NAS 上先核实 `~/nginx/ssl` 与容器 `/etc/nginx/ssl` 的实际挂载。当前受信的 CA 公证书放在 web.htpasswd 旁。CA 加密私钥和临时 p12 只存 NAS 管理员私有区，优先用 ssl 下未挂载的隔离子目录。若整个 ssl 目录都挂入容器，私有区放在挂载树外，避免 nginx 能读取签发私钥。手机仅接收为本机签发的加密 p12。证书、密钥和口令均不入库，不进站点、聊天或日志。丢机只换 CA，重新签发并替换 nginx 信任文件，所有依赖旧 CA 的设备均需重新导入新证书。换 CA 与回退按 [实施步骤](implement.md) 执行。
