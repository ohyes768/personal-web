# Kids Catalog CLI / NAS 契约

## 1. Scope / Trigger

维护 `scripts/kids-catalog/` 时适用。独立批处理，不是新增网站服务，因此不添加 nginx、端口和主 compose 常驻服务。

## 2. Signatures

`python -m catalog.cli [--data-dir PATH] crawl --config FILE [--force]`；同级子命令 `export`、`resume HOST`。
SQLite 主键：albums(platform,id)，tracks(platform,album_id,id)，candidates(source_url,url)。状态存入 pages/hosts；observations 是成功数量快照。

`register-download PLATFORM TRACK_ID FILE` 登记已有文件；downloads 主键为 (platform,id)，与专辑独立。文件位于 data/audio/，存相对路径、SHA-256、size_bytes、status、registered_at、verified_at。
export 离线重算哈希；tracks.csv 联结下载状态，pending_tracks.csv 按平台/单集去重且排除 present，duplicate_downloads.csv 仅报告相同哈希的有效登记。missing/changed/unreadable 保留记录并进入 pending。不得按标题合并，不自动删除重复音频，不把未登记文件认作已下载。

## 3. Contracts

- `compose.yml` 挂载 `./data:/data` 和只读 `./config.json:/config/config.json`；UID/GID 通过 CATALOG_UID/CATALOG_GID 设置，默认 1000。
- 一次运行后退出；调度交给 NAS。`run_lock` 用 OS 锁，异常退出后自动释放。数据目录必须是本机文件系统。
- HTTP 页面/robots/重定向计入全局 30 次预算，站点请求间隔至少 10 秒、默认 15 秒并持久化。浏览器另有最多 100 个子资源的拦截预算。
- robots 读取失败不继续；支持 wildcard/$。429 冷却不能被上层错误包装清零；人工 resume 仍须遵守 Retry-After。
- 只解析公开目录。蜻蜓分类页实际为 `window.__initStores.AttributeStore.FilterList`，使用 JSONDecoder.raw_decode，不 eval、不递归抓所有 ID。
- 空/部分目录不能删除旧曲目。CSV 中显示数量完整性，公式前缀转义，原文保存在 DB。
- HTTP 成功不代表业务成功：喜马拉雅浏览器样例显示声音 0，不能写成“已抓全”或认为已经打通。

## 4. Validation & Error Matrix

0=成功/缓存跳过，1=配置/锁/文件系统错误，2=某来源失败（其他成功结果保留）。401/403/429/验证页暂停站点且持久化；普通解析错误记录但不删除旧数据。robots 禁止不更换域名重试。

## 5. Good / Base / Bad

Good：每月低频刷新显式入口，导出候选供人工选择。
Base：HTTP 蜻蜓专辑，一页 10 条。
Bad：把分类综合排序当官方热榜；把部分目录未见曲目删除；遇到空目录批量换代理重试。

## 6. Tests Required

`python -m pytest tests -q`、`python -m ruff check catalog tests`、`docker compose config --quiet`。
断言跨专辑链接不混入；重复采集幂等；失败保留旧曲目；robots wildcard；429 在重启后仍暂停及冷却；锁排他；CSV 防公式注入。
下载断言：重复登记/重新采集/重启不丢状态；跨平台同字节识别相同哈希；丢失或修改文件回到 pending；空/分片/越界文件拒绝登记；跨专辑同 ID 仅一个 pending。
Windows 临时目录遵守 testing-environment.md。Windows 字节锁为强制锁，初始化时用 fstat 判断大小，不能读取已锁字节。

## 7. Wrong vs Correct

Wrong：捕获 robots 请求 429 后 `pause(host, 'robots failed', 0)`，覆盖 Retry-After。
Correct：若 host 已暂停，原样抛出，保留原始冷却截止时间。
