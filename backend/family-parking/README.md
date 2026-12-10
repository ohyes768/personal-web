# 家庭停车位置服务

服务保存已登记车辆和每辆车的最新停车记录。Android 和 iOS 共用 HTTPS API，按定位采集时间处理补传。停车 API 对能访问该地址的客户端开放读写，车辆登记通过 NAS 命令完成。

## 本地运行

从本目录执行以下命令。未配置 `PARKING_DATA_DIR` 时，SQLite 放在当前目录的 `data/`。

```sh
python -m pip install -e ".[test]"
python -m pytest -q
python -m uvicorn parking.app:create_app --factory --port 8113
```

本地接口说明位于 `http://127.0.0.1:8113/docs`。API 路径以 `/api/parking/v1/` 开头。

## NAS 部署和车辆登记

在仓库根目录加载 NAS 现有的 Compose 环境配置，然后运行：

```sh
docker compose -f docker-compose.nas.yml config --quiet
docker compose -f docker-compose.nas.yml up -d --build --wait family-parking-backend
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  python -m parking.manage add --name "家用车" --qr /output/family-car.png
docker compose -f docker-compose.nas.yml cp \
  family-parking-backend:/output/family-car.png ./family-car.png
```

登记命令输出车辆 UUID。若登记后图片写入失败，保留输出的 UUID，用 `python -m parking.manage qr --vehicle-id <UUID> --out /output/family-car.png` 在容器内补打。二维码内容为 `family-parking:v1:<UUID>`。

运行 `./scripts/deploy-nas.sh nginx --no-pull`。仓库的部署脚本验证 nginx 配置并重启容器以重新挂载配置文件。用手机流量访问实际 HTTPS 入口的 `/api/parking/v1/vehicles`，确认状态为 200。先用测试车验证提交、跨手机读取和旧记录补传。

## 接口

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/api/parking/v1/vehicles` | 车辆数组。未上报的位置为 `null`。 |
| GET | `/api/parking/v1/vehicles/{vehicle_id}` | 单车及其最新位置。 |
| PUT | `/api/parking/v1/vehicles/{vehicle_id}/latest-parking` | 上报结果和当前最新位置。 |

上报请求包含 UUID `report_id`、WGS84 的 `latitude` 和 `longitude`、带时区的 RFC 3339 `captured_at` 及可选 `note`。重试发送同一请求体。成功响应的 `outcome` 为 `applied`、`duplicate` 或 `stale`，并返回最新记录 `latest_parking`。未知车辆返回 `404`，同一当前报告 ID 的内容冲突返回 `409`，无效输入返回 `422`。

## 备份和回滚

数据卷 `family-parking-data` 保存 SQLite。用 SQLite 备份 API 生成一致快照，再将快照复制出容器：

```sh
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  python -c 'import sqlite3; source = sqlite3.connect("/data/parking.sqlite3"); target = sqlite3.connect("/output/parking-backup.sqlite3"); source.backup(target); target.close(); source.close()'
docker compose -f docker-compose.nas.yml cp \
  family-parking-backend:/output/parking-backup.sqlite3 ./parking-backup.sqlite3
```

回滚时恢复 nginx 配置，重新运行 nginx 部署脚本，然后停止停车服务。保留 `family-parking-data` 数据卷。
