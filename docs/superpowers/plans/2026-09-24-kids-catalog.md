# 儿童音频目录脚本实施计划

目标：免费采集蜻蜓 FM、喜马拉雅公开目录和节目链接，可在 NAS 一次性容器中运行。不下载音频、不登录、不接付费 API。

已确认范围：用户已同意前述少量低频目录方案并要求直接开发。独立工具放在 scripts/kids-catalog，不接入网站前后端和 nginx，不创建或切换现有 Trellis 任务，不提交 Git。

架构：Python CLI → 受限抓取器 → 平台 HTML 解析 → SQLite → CSV。默认 HTTP；可选 Playwright 渲染喜马拉雅。数据卷保存数据库、冷却状态、最近请求时间。NAS 任务计划调用 docker compose run --rm。

验收：
- 明确白名单 HTTPS 专辑、分类链接，拒绝其他 URL；不递归扩散。
- 单站串行、至少 10 秒间隔、默认每次 30 次请求（含 robots、重定向），默认页面 7 天缓存。
- 检查 robots（支持通配符）；403/429/验证码持久暂停，手动解除；429 至少等待 Retry-After。robots 无法确认时不抓。
- Chromium 同样阻止非目录 API、音视频、图片等；加载目录所需脚本可加载，子请求不伪称计入页面预算。
- 解析失败不能抹除旧数据；部分目录显式标记；按平台/ID 去重；导出防 CSV 公式注入。
- 数据目录互斥锁，防 NAS 重叠任务；Linux/Windows 均可运行；不需要常驻调度服务。

步骤：
1. tests/test_catalog.py：先写 URL、目录归属、部分目录、持久化幂等、robots、限流/暂停、锁和失败保留测试，运行 pytest 确认缺失实现。
2. catalog/parsers.py：规范化 URL、专辑/单集提取、分类候选。只保存明确可见字段；不把推荐列表当专辑目录。
3. catalog/storage.py、fetch.py：SQLite 状态与 CSV，请求间隔、预算、robots、持久暂停、可选 browser。
4. catalog/cli.py：crawl/export/resume，JSON 配置；一次性退出，失败退出码非零；无隐式账号功能。
5. Dockerfile、Dockerfile.browser、compose.yml、README.md：数据挂载、NAS 定时命令、权限、停止条件与已知限制。
6. pytest（项目内 basetemp）、ruff、compileall、真实蜻蜓少量采集；喜马拉雅尝试渲染并如实记录限制；Docker 可用时验证 compose/build。

调研依据：2026-09-24 本机 HTTP 验证蜻蜓 /vchannels/499868/ 返回 10 条目录；喜马拉雅 www 和 m /album/49412811 均只有加载占位。两家 robots 可访问，蜻蜓禁止带 query 的路径，喜马拉雅禁止 /revision/play/ 等。使用公开页面，不调用开放平台和未公开签名接口。

## 实施与验证结果

- 完成独立 CLI、HTTP/可选 Chromium、SQLite/CSV、互斥锁、限流、robots、持久暂停和两份 Dockerfile。
- 19 项本地测试通过，Ruff/compileall/Compose 静态检查通过。
- 最终默认配置真实运行 exit 0：蜻蜓儿歌分类 30 个候选，样例专辑 10/10 条。输出在忽略的 data/verified 下。
- 喜马拉雅两个样例渲染后列表均为空；保留失败状态，未打通线上采集。没有尝试绕过站点校验。后续如接账号需另作验证。
- 本机 Docker daemon 不可用，未构建镜像、未实际部署 NAS。脚本不依赖网站现有服务。
- 没有执行 git commit、任务归档或带自动提交的 journal 操作。

## 后续要求：本地下载记录与去重

用户要求维护已下载并去重。实现独立 downloads 表（平台+单集 ID）、register-download CLI、data/audio 相对路径和 SHA-256。重新抓目录保留登记；export 校验文件并生成下载状态、待下载与重复登记 CSV；无下载网络请求，无自动删文件。测试覆盖重复登记、重启、同名不同 ID、跨平台相同字节、丢失/修改文件及非法文件。
