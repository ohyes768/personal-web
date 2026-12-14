# 泊记 NAS 后端 Go 重构计划

2026-12-13 · **2026-12-14 已切换生产** · 仅覆盖 family-parking-backend

## 执行记录（2026-12-14）

| 步骤 | 结果 |
|---|---|
| 1 冻结行为 | pytest 全绿；`tests/test_contract_parity.py` Python↔Go 同用例对拍通过（JSON 逐字节相等）；Android `testDebugUnitTest` 16/16 |
| 2 数据库 | 跨语言往返（Py 建库→Go 读写→Py 重开更新）、冲突/stale/并发/重启/不可读库均通过 |
| 3 HTTP 与 CLI | `go vet` + `go test`（Windows）+ `go test -race`（Linux golang:1.26.12 容器）全绿；二维码解码、补打、退出码通过 |
| 4 同机对比 | 独立 Compose 项目 `family-parking-bench` 三轮跑分，见下方「实测」 |
| 5 上线 | 11:33 切换：Python sqlite3 backup API 生成最终快照 → 停旧容器 → Go 挂原卷启动 → healthy；3 车 ID/记录与快照一致；App 走公网 `https://web.duomi77.cn:9443` 契约 9 项全通过 |
| 6 回退与收尾 | 隔离卷演练：Go 写→回退 Python 读一致；备份恢复可打开；空卷 guard 拒启；坏库 healthcheck 失败；补打字节一致。13:49 真实手机 App 上报落库并通过校验；用户确认跳过 24h 观察，已删旧 Python 备份镜像（159MB）与 24h 定时任务；仓库保留 Python 代码便于后续随时重建回退 |

**实测（NAS n100，独立 Compose 项目，每轮重建容器与卷，预热 5 min → 空闲 10 min 每 5 s 采样 → 负载 5 min 2 rps 读写 9:1）**

| 轮 | 阶段 | Python 内存中位/峰值 MiB | Go 内存中位/峰值 MiB | Python P50/P95 ms | Go P50/P95 ms |
|---|---|---|---|---|---|
| 1 | 空闲 | 34.32 / 46.55 | **8.61** / 15.06 | — | — |
| 1 | 负载 | 34.07 / 47.07 | 10.67 / 17.92 | 5.48 / 27.77 | 2.76 / 12.70 |
| 2 | 空闲 | 42.54 / 42.54 | **14.16** / 16.63 | — | — |
| 2 | 负载 | 41.52 / 41.54 | 16.38 / 16.82 | 3.21 / 7.01 | 1.57 / 4.23 |
| 3 | 空闲 | 37.96 / 40.16 | **7.36** / 9.82 | — | — |
| 3 | 负载 | 40.17 / 41.50 | 12.36 / 14.02 | 4.81 / 9.15 | 1.92 / 5.85 |

- 三轮空闲中位数取中位：Python 37.96 → Go **8.61 MiB**（降 77.3%，`meets_lte_15mib` 与 `meets_gte_50pct_reduction` 均为 true）。Round 2 两边都偏高（宿主当时负载 29+），Go 仍 ≤15 MiB。
- 负载 P95：Python 7–28 ms，Go 4–13 ms，Go 更稳。Round 1 两边各 2 个「非预期错误」完全相同（`i=179` 压测 helper 容器在 internal 网络 DNS 偶发失败 → `i=189` 重放了错误的 payload），是压测脚本问题，非服务差异；Round 2/3 为 0。
- 镜像：Python 151.8 MiB → Go 10.87 MiB。生产容器切换后 `docker stats` 2.9–4.2 MiB。
- 原始数据：NAS `~/fp-staging/bench-report.json`、`bench.log`；跑分容器/卷/镜像已清理。

## 目标与验收

让当前已安装的 Android 客户端继续读取和上报停车位置。家人不需要更新 App、修改地址、重新登记车辆或更换二维码。保留主动上报、每车一条最新记录和离线补传规则。现有公开访问范围保持不变，本轮不增加历史轨迹、账号、导航或车位功能。

| 验收项 | 通过条件 |
|---|---|
| 老客户端 | 原 APK 使用现有请求格式完成读取，隔离环境验证提交、重试及离线乱序补传 |
| 旧数据库 | Python 建库 → Go 读取并更新 → Python 重开并继续更新。车辆 ID、名称、坐标、备注、时间和顺序符合预期 |
| 运维 | 空卷初始化、重启、数据库异常、登记、二维码补打、备份恢复、旧镜像回退都在隔离卷演练成功 |
| 内存 | 建议目标为同条件空闲容器内存中位数 ≤15 MiB，且比 Python 降低至少 50%。未达标先排查和复测，再决定是否切换 |

## 现状与边界

NAS 只读检查确认 x86_64、服务 healthy、两个命名卷与 Compose 一致。Docker stats 两次读数为 32.62 和 31.79 MiB。历史 cgroup 峰值约 60.84 MiB，含缓存，不直接与 Docker stats 的空闲值比较。Go 尚未跑分。

核对来源为 backend/family-parking/parking 下的 app.py、store.py、manage.py，tests 下的两个测试文件，Android 的 ParkingApi.kt、ParkingRepository.kt，以及 docker-compose.nas.yml、nginx/web.conf。当前工作站安装 Go 1.24.3，构建时另行选定受支持且与依赖兼容的工具链并固定版本。

## 设计

在 backend/family-parking 下并行保留现有 Python 实现，新增 go/ 模块与 Dockerfile.go。使用 Go 标准库 net/http、encoding/json、database/sql，优先验证纯 Go SQLite 驱动 modernc.org/sqlite。先验证事务、备份和内存预算，只有在实测不达标时才比较 CGO 驱动。依赖版本和校验和入库。一个 parking 可执行文件提供 serve、healthcheck、add、qr、backup 子命令。按 cmd/parking、internal/httpapi、internal/store、internal/vehicleqr 分工，无新增常驻进程。

### 对外契约

业务前缀为 /api/parking/v1，成功响应保留 Cache-Control 为 no-store。字段名称、JSON 类型和显式 null 对齐当前模型。FastAPI 自动文档不属于手机接口，切换前确认运维是否依赖。

| 方法与相对路径 | 必测行为 |
|---|---|
| GET /vehicles | vehicles 数组，空列表为 []，按 created_at、vehicle_id 升序。包含 vehicle_id、display_name、latest_parking，无记录时返回 null |
| GET /vehicles/{vehicle_id} | 单车读取，合法但不存在的 UUID 返回 404，格式错误返回 422 |
| PUT /vehicles/{vehicle_id}/latest-parking | 返回 outcome 与权威 latest_parking，保留 report_id、latitude、longitude、captured_at、received_at、note |
| GET /healthz（无业务前缀） | 实际查询两张表，正常返回 200 和 status=ok，不可读返回 503，禁止只探测端口 |

保持 WGS84。坐标必须为有限数值，纬度在 ±90、经度在 ±180 内，拒绝缺失、null、布尔和数字字符串，允许零。备注可空，最多 200 个 Unicode 码点。带时区 RFC3339 统一到 UTC 微秒，覆盖小写 t/z、时区偏移及超六位小数。采集时间恰好快 5 分钟允许，超过拒绝。校验错误保留 422 detail 结构，不回显原始请求或位置。区分错误详情字符串和校验数组。

### 存储与运维

- 复用 PARKING_DATA_DIR=/data、parking.sqlite3、vehicles 和 latest_parking 原表。时间戳为 Unix 微秒。按现有 DDL 初始化空卷，线上有数据的卷须先验证文件与表，避免路径错误时误建空库。
- 每个连接开启外键，锁等待 5 秒。初始连接上限 1，写操作在同一连接执行 BEGIN IMMEDIATE、查当前记录、判断、写入、提交，错误回滚。事务内不从连接池另取连接。
- 仅比较同车当前记录。相同报告 ID 且内容一致为 duplicate，内容不同为 409。不同 ID 且采集时间小于或等于当前记录为 stale。其余为 applied。旧记录被替换后不引入全局去重。重复和过期请求不刷新收到时间。
- 保留 add --name … --qr … 与 qr --vehicle-id … --out … 参数，名称去首尾空格后 1 至 80 字符。二维码内容为 family-parking:v1:<UUID>。先检查输出目录，登记成功后输出车辆 ID，PNG 临时文件原子替换，失败后可补打。
- 多阶段构建 linux/amd64，运行用户 10001:10001，验证 /data 和 /output 权限。保持服务名、网络、8113、两个卷和 nginx 路由。Compose 健康检查改用二进制探测本机 HTTP，运行镜像不依赖 Python。backup 使用 SQLite 一致性快照，写入受控目录并验证可恢复。更新 README 的命令与恢复步骤。

## 执行顺序

1. **冻结行为。** 跑现有 pytest。用虚构车辆、固定时钟和独立临时库构建两套服务共用的 HTTP 用例。比对状态、响应头、字段、时间精度和错误类型。动态时间用可注入时钟或范围断言。不得复制真实坐标进仓库。
2. **验证数据库。** 完成 Go 存储和备份原型，验证跨语言往返、同时间不同 ID、冲突、并发新旧上报、重启及不可读库。用完整性和外键检查验证快照。
3. **实现 HTTP 与 CLI。** 完成上述契约，测试二维码解码、补打、失败退出码。运行 go test ./...、go vet ./...，在支持的环境执行 go test -race ./...。运行 Android 现有 API 测试，再用同格式请求做隔离联调。
4. **打包与同机对比。** 独立 Compose 项目使用独立卷和内部网络，不复用生产命名卷，不接公网。两种实现使用同一份合成数据的不同副本，启用各自的实际健康检查。预热 5 分钟，空闲 10 分钟每 5 秒采集 Docker stats；随后以同一脚本跑 5 分钟每秒 2 次请求，读写比 9:1。分阶段记录内存中位数、峰值、CPU、延迟 P95 和非预期错误数。重建容器重复三轮，记录镜像版本，报告实测差值和节省比例。比较基准采用同批 Python 数据。
5. **单独安排上线。** 评审实测结果后再切换。提前保存旧镜像标识和匹配的 Compose 配置，预构建新镜像。短暂停写，等待在途请求完成，生成最终快照并验证；停旧服务，仅替换停车容器，挂载原卷，禁止新旧服务同时写生产库。验证健康、原 HTTPS 路径、车辆数量、ID 和最新记录一致，手机只读检查。写入验证使用隔离环境或家人下一次真实停车。
6. **回退与观察。** 健康异常、记录不一致或旧版客户端失败时，先停 Go，恢复旧镜像及 Python 健康检查，优先使用当前数据卷保留新写入。仅在库损坏且确认数据差异后从备份恢复，先另存现场。不要删除卷或撤销现有 nginx 路由。观察 24 小时并复核资源数据，再决定旧代码清理时间。
