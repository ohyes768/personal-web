# 停车同步服务设计

## 架构

在 `backend/family-parking/` 新建独立的 FastAPI 服务。复用仓库中 Python 服务的 Docker Compose 和 nginx 部署方式，由 nginx 将 `/api/parking/v1/` 原样转给服务，容器通过独立持久卷保存 SQLite。首版 Android App 通过这套 HTTPS API 连接 NAS。选择现有栈可以减少 NAS 上新增的运维组件。

## 数据和接口

| 数据 | 字段 |
| --- | --- |
| `vehicles` | `vehicle_id` UUID 主键，`display_name`，`created_at` UTC |
| `latest_parking` | `vehicle_id` 主键且外键，`report_id` UUID，`latitude`，`longitude`，`captured_at` UTC，`received_at` UTC，可选 `note` |

| 方法和路径 | 结果 |
| --- | --- |
| `GET /api/parking/v1/vehicles` | `200`。返回 `vehicles` 数组，包含每辆车的 ID、名称和 `latest_parking`。首次上报前，该字段为 `null`。按登记时间与 ID 排序。 |
| `GET /api/parking/v1/vehicles/{vehicle_id}` | `200` 返回同形状的单车对象，车辆不存在返回 `404`。 |
| `PUT /api/parking/v1/vehicles/{vehicle_id}/latest-parking` | 接收 `report_id`、`latitude`、`longitude`、`captured_at`、可选 `note`。返回 `200`、`outcome` 和当前 `latest_parking`。未知车辆返回 `404`，无效输入返回 `422`。 |
| `GET /healthz` | 容器网络内检查应用和数据库可读性，分别返回 `200` 或 `503`。 |

坐标契约定为 WGS84，应用选择地图 SDK 时在移动端明确坐标转换边界。纬度范围为 `[-90, 90]`，经度范围为 `[-180, 180]`，仅接受有限数值。上报时间用带时区的 RFC 3339 字符串，服务端统一转换为 UTC 比较。拒绝超过服务端当前时间 5 分钟的记录，避免明显异常的未来时间长期占据最新位置。备注可省略，最多 200 个字符，且与位置记录具有相同可见范围。读取位置的响应使用 `Cache-Control: no-store`。

## 扫码和车辆管理

NAS 通过 `python -m parking.manage add --name "家用车" --qr /output/car.png` 生成 UUID、登记车辆并写出 PNG。通过 `python -m parking.manage qr --vehicle-id <UUID> --out /output/car.png` 可为已登记车辆补打。二维码内容为 `family-parking:v1:<UUID>`，App 校验格式后用已配置的 HTTPS 服务读取车辆。App 随包配置 NAS 服务地址，二维码跨贴纸重印保持相同内容。使用车辆昵称可减少公开接口返回的个人信息。

## 补传和并发

1. App 取得定位时生成 `report_id` 和 `captured_at`，连同车辆 ID 持久化。自动补传使用同一数据，前台联网时和联网启动时触发。
2. SQLite 在同一写事务内校验车辆并比较时间。新车首条或严格更新的采集时间返回 `applied`。当前记录的同 ID 同内容重试返回 `duplicate`。其他较早或同时间的记录返回 `stale`，同一采集时刻先被服务端接受的记录优先。当前 ID 被复用但内容改变时返回 `409`。同一车辆始终只有一条最新记录。
3. App 收到服务器的当前记录后更新显示。三种 `200` 结果都清除对应待同步项。网络中断或 `5xx` 保留待同步等待重试，永久性 `4xx` 展示失败原因。采集时钟偏移会影响排序，超过容许范围时提示校准时间。

## 部署边界

车辆读取与上报由公网 HTTPS 路由提供，任何能连接该地址的客户端都可以调用。车辆登记命令与数据卷只在 NAS 上操作。先用测试车辆从手机流量验证 TLS、路由和读写，再登记实际车辆。容器不单独映射宿主机端口，位置与备注留在 SQLite，HTTP 访问日志只需保留路径与状态。回滚时撤掉 nginx 路由并停止容器，SQLite 持久卷保留用于恢复。

## 泊记 Go 重构（规划）

保持 HTTP 和 SQLite 兼容，沿用现有 nginx 路由。服务替换回退时恢复 Python 容器及其健康检查，保留路由和当前数据卷。 详见 [Go 重构计划](go-plan.md)。
