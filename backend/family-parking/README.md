# 家庭停车位置服务

服务保存已登记车辆和每辆车的最新停车记录。Android 和 iOS 共用 HTTPS API，按定位采集时间处理补传。停车 API 对能访问该地址的客户端开放读写，车辆登记通过 NAS 命令完成。

本目录同时保留 Python 实现（生产基线，用于回退与跨语言契约对比）和 Go 实现（`go/` + `Dockerfile.go`）。**2026-12-14 起生产容器 `family-parking-backend` 运行 Go 镜像**，挂载原 `family-parking-data` 卷；两者共用同一 SQLite 表结构，可互相读取对方的写入。

## 本地运行与测试

未配置 `PARKING_DATA_DIR` 时，SQLite 放在当前目录的 `data/parking.sqlite3`。

### Go 实现（当前生产版本）

```sh
cd go
go vet ./...
go test ./...
# Linux / 支持 CGO 环境执行竞态检测：
go test -race ./...
# 本地启动服务（默认监听 :8113）
go run ./cmd/parking serve --addr 127.0.0.1:8113 --data-dir ../data
```

单个二进制 `/parking` 提供五个子命令：

- `parking serve [--addr :8113] [--data-dir /data] [--require-existing-db]`
- `parking healthcheck [--url http://127.0.0.1:8113/healthz] [--timeout 3s]`
- `parking add --name "<名称>" --qr /output/<文件名>.png [--data-dir /data]`
- `parking qr --vehicle-id <UUID> --out /output/<文件名>.png [--data-dir /data]`
- `parking backup --out /output/parking-backup.sqlite3 [--data-dir /data]`

线上挂载已有生产卷时，可配置 `PARKING_REQUIRE_EXISTING_DB=1`（或 `--require-existing-db`），避免卷路径挂载错误时误初始化空库。

#### Android 客户端对 Go 的契约测试（opt-in）

`apps/family-parking-android/app/src/test/.../GoServerContractTest.kt` 用 App 完全相同的 Retrofit + Gson 栈对一个真实的 Go 实例跑 applied / duplicate / 409 / stale / 422 / 404，证明 `ParkingUploadWorker` 的决策表对 Go 的每种返回都成立。默认跳过；对本机一次性实例启用：

```sh
cd backend/family-parking/go && go build -o /tmp/parking ./cmd/parking
/tmp/parking add --name gson-probe --qr /tmp/q.png --data-dir /tmp/fp-probe
/tmp/parking serve --addr 127.0.0.1:18113 --data-dir /tmp/fp-probe &
cd apps/family-parking-android
PARKING_GO_LIVE_URL=http://127.0.0.1:18113 PARKING_GO_LIVE_VEHICLE=<uuid> ./gradlew :app:testDebugUnitTest
```

**不要把它指向生产地址**，测试会写入位置。

### Python 实现（回退基线）与跨语言契约对比

```sh
python -m pip install -e ".[test]"
python -m pytest -q
python -m uvicorn parking.app:create_app --factory --port 8113
```

`tests/test_contract_parity.py` 使用虚构车辆、固定时钟和临时库对 Python 与 Go 两套 HTTP 服务做同用例比对。

## NAS 车辆登记、二维码与健康检查

### Go 镜像（`Dockerfile.go`，当前生产版本；运行用户 `10001:10001`，不依赖 Python）

`docker-compose.nas.yml` 中停车服务使用 `dockerfile: Dockerfile.go`、`image: personal-web-family-parking-backend:go`，并设置 `PARKING_REQUIRE_EXISTING_DB=1`（生产卷已有数据，`/data` 为空时拒绝启动，避免挂错路径误建空库）。

```sh
# 构建并切换（仅重建停车容器，其他服务不受影响）
docker compose -f docker-compose.nas.yml build family-parking-backend
docker compose -f docker-compose.nas.yml up -d --no-build family-parking-backend

# 登记车辆并输出二维码
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  /parking add --name "家用车" --qr /output/family-car.png
docker compose -f docker-compose.nas.yml cp \
  family-parking-backend:/output/family-car.png ./family-car.png

# 若登记成功后写 PNG 失败，用输出的 vehicle_id 补打二维码（与首次生成字节一致）
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  /parking qr --vehicle-id <UUID> --out /output/family-car.png

# 容器健康检查（Compose healthcheck 直接调用，实际查询两张表）
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  /parking healthcheck
```

二维码内容固定为 `family-parking:v1:<UUID>`，PNG 为 512×512。

### Python 镜像（回退版本）

切换前的 Python 镜像已打标签保留在本机：`personal-web-family-parking-backend:python-b7809e9b`。回退步骤见文末「回退到 Python 旧镜像」。

```sh
# 如需重新构建 Python 镜像
docker compose -f docker-compose.nas.yml build family-parking-backend
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  python -m parking.manage add --name "家用车" --qr /output/family-car.png
```

nginx 配置更新通过 `./scripts/deploy-nas.sh nginx --no-pull` 执行。

## 隔离性能对比与运维演练

```sh
# 独立 Compose 项目（family-parking-bench），使用独立卷与 internal 网络，不触碰生产数据
python3 scripts/bench_compare.py --rounds 3 --out-json /tmp/parking-bench-report.json
python3 scripts/ops_drill.py
```

## 接口

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/healthz` | 实际查询两张表；正常返回 `200 {"status":"ok"}`，不可读返回 `503`。 |
| GET | `/api/parking/v1/vehicles` | 车辆数组（按 `created_at`、`vehicle_id` 升序）。未上报位置为 `null`。 |
| GET | `/api/parking/v1/vehicles/{vehicle_id}` | 单车及其最新位置；未知 UUID 返回 `404`，格式错误返回 `422`。 |
| PUT | `/api/parking/v1/vehicles/{vehicle_id}/latest-parking` | 上报结果（`applied`/`duplicate`/`stale`）和权威 `latest_parking`。 |

所有 `/api/parking/v1/` 成功响应均带 `Cache-Control: no-store`。上报请求包含 UUID `report_id`、WGS84 的 `latitude` 和 `longitude`、带时区的 RFC 3339 `captured_at` 及可选 `note`（最多 200 个 Unicode 码点）。同一当前 `report_id` 内容冲突返回 `409`，采集时间快于服务端超过 5 分钟返回 `422` 字符串详情，字段/格式校验失败返回 `422` 数组详情且不回显原始请求或坐标。

## 备份、恢复与回滚

数据卷 `family-parking-data` 保存 SQLite（`/data/parking.sqlite3`）。

### 生成并校验一致快照

Go 容器（使用 SQLite `VACUUM INTO` 原子生成，并自动执行 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`）：

```sh
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  /parking backup --out /output/parking-backup.sqlite3
docker compose -f docker-compose.nas.yml cp \
  family-parking-backend:/output/parking-backup.sqlite3 ./parking-backup.sqlite3
```

Python 容器：

```sh
docker compose -f docker-compose.nas.yml exec -T family-parking-backend \
  python -c 'import sqlite3; source = sqlite3.connect("/data/parking.sqlite3"); target = sqlite3.connect("/output/parking-backup.sqlite3"); source.backup(target); target.close(); source.close()'
docker compose -f docker-compose.nas.yml cp \
  family-parking-backend:/output/parking-backup.sqlite3 ./parking-backup.sqlite3
```

### 从快照恢复（仅在确认数据库损坏且先另存现场后执行）

1. 先停止 `family-parking-backend`，禁止任何容器同时写入 `family-parking-data`。
2. 将当前 `/data/parking.sqlite3` 另存为损坏现场副本后再覆盖恢复，并确保文件属主为 `10001:10001`、权限 `0644`。
3. 重新启动服务并确认 `/healthz` 返回 `200`，核对 `/api/parking/v1/vehicles` 中的车辆数、ID 与最新记录。

### 回退到 Python 旧镜像

如切换后出现健康异常、记录不一致或旧版客户端失败，**直接挂原卷回退，保留切换期间的新写入**（两种实现共用同一表结构，Go 的写入 Python 可直接读取，已在隔离卷演练验证）：

1. 在 `docker-compose.nas.yml` 中把停车服务改回：`build: { context: ./backend/family-parking }`、去掉 `image:`、去掉 `PARKING_REQUIRE_EXISTING_DB`、健康检查改回 `python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8113/healthz', timeout=3).close()"`。
2. `docker compose -f docker-compose.nas.yml stop family-parking-backend && docker compose -f docker-compose.nas.yml up -d --no-build --force-recreate family-parking-backend`（若旧镜像已不在本机，去掉 `--no-build` 重新构建）。
3. 确认容器 healthy、`/api/parking/v1/vehicles` 车辆数与最新记录一致。**不要删除卷或撤销 nginx 路由。**
4. 仅当确认库文件损坏且核对数据差异后，才按上述恢复步骤从快照恢复（切换前快照：`/output/parking-backup-pre-go-20261214.sqlite3`，另存于 NAS `~/fp-staging/`）。
