# 停车同步服务开发计划

**目标**　交付 NAS 上可运行的停车位置 API、车辆管理命令和 Android 联调契约。

**架构**　独立 FastAPI 容器经现有 nginx 提供 HTTPS，SQLite 持久化车辆和每车最新位置。App 负责前台采集、离线队列、选车和微信分享。

## 1. 建立服务和数据库

- [x] 在 `backend/family-parking/` 创建 Python 服务和镜像配置。从 `PARKING_DATA_DIR` 读取数据目录，容器内使用 `/data`。
- [x] 在 `parking/store.py` 初始化 `vehicles` 和 `latest_parking`，启用外键与 SQLite 忙等待。车辆校验、记录比较和写入共用 `BEGIN IMMEDIATE` 事务，UTC 采集时间按整数微秒存储。
- [x] 在 `tests/test_parking.py` 覆盖重启读取、两车隔离、重复上报、旧记录补传、相同采集时间、并发写入和报告 ID 内容冲突。

## 2. 提供 API 与车辆管理命令

- [x] 在 `parking/app.py` 实现健康检查、车辆列表、单车读取和上报。含位置的响应添加 `Cache-Control: no-store`。
- [x] 在 `parking/manage.py` 实现 `add` 和 `qr`，生成可重印的车辆二维码。登记后写图失败时输出车辆 ID，供管理员补打。
- [x] 在 `tests/test_parking.py` 验证无凭据读写、空记录、未知车辆、非法坐标和时间，以及各类上报结果。用固定时钟测试未来时间阈值。
- [x] 在 `tests/test_manage.py` 验证登记、重印和写图失败后的恢复。用实际生成的 PNG 验证扫码载荷。
- [x] 运行存储、API 与管理测试，16 项全部通过。安装和管理命令已记录于 `backend/family-parking/README.md`。

## 3. 接入 NAS 并验证外网

- [x] 为 `docker-compose.nas.yml` 增加停车容器、健康检查和持久卷，为 `nginx/web.conf` 增加停车 API 路由。Compose 和 nginx 配置检查通过，容器镜像已在 NAS 隔离环境验证。
- [ ] 在 NAS 执行 `docker compose -f docker-compose.nas.yml config --quiet` 和现有 nginx 容器的配置检查。启动停车服务，确认健康后按仓库流程重载 nginx。
- [ ] 使用管理命令创建两辆测试车并打印二维码。通过手机流量请求实际的 HTTPS 车辆列表，预期返回 `200` 和两辆车。上一条测试位置后从另一台手机读取，确认对应车辆更新。重启服务，再查一次确认数据卷持久化。
- [ ] 用 SQLite 备份接口备份数据库，并在独立目录验证可恢复。部署回滚时，撤掉新增路由、重载 nginx、停止停车容器并保留数据卷。

## 4. Android 联调验收

Android 端的开发顺序和专项验收见 [Android 开发计划](android-plan.md)。

- [ ] 用两台 Android 手机验证公网读取、扫码选车、切换车辆和恢复上次选择。用已知地面位置检查 WGS84 字段与地图标记是否一致。
- [ ] 两台设备分别提交旧、新位置。让旧记录离线留存并重启 App，再联网补传。预期 API 返回 `stale`，待同步提示消失，地图显示新位置。再模拟提交成功但响应丢失，验证重传同一报告不会产生重复更新。
- [ ] 实测手机上生成地图截图和分享到微信。执行 [需求页](prd.md) 的 R1–R5 验收表，记录设备、网络、结果和未通过的项。

## 泊记 Go 重构（已完成切换）

2026-12-14 生产容器已切到 Go 实现（`backend/family-parking/go` + `Dockerfile.go`），Python 实现保留为回退基线。执行记录与实测见 [Go 重构计划](go-plan.md)。

- [x] 跨语言契约对拍、Linux `go test -race`、同机三轮跑分达标（Go ≤15 MiB 且较 Python 降 ≥50%）。
- [x] 切换生产：快照 → 停 Python → Go 挂原卷 → healthy → 数据一致 → App 公网契约验证。
- [x] 隔离卷演练：备份恢复、回退 Python、空卷 guard、坏库 healthcheck、二维码补打。
- [x] Android 侧新增 `GoServerContractTest`（App 的 Retrofit+Gson 栈直连真实 Go），applied/duplicate/409/stale/422/404 全通过；默认 opt-in 跳过，CI 单测 17 项无回归。
- [x] 真实手机 App 上报收尾：2026-12-14 13:49 App 实测上报已落库（Go 接收、SQLite 完整性与外键校验通过、内存约 5 MiB、0 报错）；已取消 24h 观察并清理 NAS 旧 Python 备份镜像（159MB），Go 镜像 11.4MB 独立运行。
