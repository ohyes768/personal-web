# 家庭停车位置 Android 开发计划

第一版让家人打开 App 就能查看全部登记车辆。默认显示上次使用的车，可从列表切换或扫描车上的二维码选车。停车后主动记录手机位置，成功同步后家人即可看到更新。

服务地址随构建配置，客户端直接使用 NAS 的 HTTPS API。沿用已确认的免账号访问方式。接口和新旧记录规则见[服务端设计](design.md)。

## 技术选型

| 职责 | 规划 |
| --- | --- |
| 工程 | 建议在 `apps/family-parking-android/` 创建单模块 Gradle 工程，采用 Kotlin、Jetpack Compose 和 ViewModel。Android 8.0（API 26）作为暂定最低版本，开工时按家庭手机和实际依赖确认。 |
| 服务接口 | Retrofit 和 OkHttp。通过构建配置注入固定 HTTPS 地址，调试包指向测试服务，正式包指向 NAS。 |
| 本地数据 | Room 保存最近同步的车辆数据和待上报记录，DataStore 记住上次使用的车辆。WorkManager 调度有网络约束的持久补传任务。 [Android 离线架构](https://developer.android.com/topic/architecture/data-layer/offline-first) |
| 扫码 | CameraX 加随 APK 打包的 ML Kit 条码识别，仅识别 QR 码。打包模型支持安装后直接识别，目标设备的无 Google Play 服务场景列入真机验证。 [ML Kit 条码识别](https://developers.google.com/ml-kit/vision/barcode-scanning/android) |
| 定位和地图 | Android 系统定位负责获取坐标，国内使用场景下优先验证高德地图 SDK 的地图、标记和截屏。服务端和本地存储使用 WGS84，高德所需的坐标转换只在渲染时执行。 [前台定位](https://developer.android.com/develop/sensors-and-location/location/permissions/runtime) · [高德坐标转换](https://lbs.amap.com/api/android-sdk/guide/computing-equipment/coordinate-transformation) |
| 分享 | 地图渲染完成后截取地图和车辆标记，合成车辆名称、记录时间与可选备注。通过 FileProvider 分享 PNG 到系统分享面板，保留「保存图片」供用户在微信里手动发送。 [高德地图截图](https://lbs.amap.com/api/android-sdk/guide/interaction-with-map/map-screenshot/) · [Android 系统分享](https://developer.android.com/training/sharing/send) |

## 界面和关键行为

1. **车辆首页** · 显示当前车辆、地图、采集时间和同步状态，提供「切换车辆」「扫码」「记录停车位置」「分享」。首次启动无本机选择时显示车辆列表。联网失败时保留上次已读取的车辆和位置，并说明数据未刷新。车辆从服务列表移除时返回列表。
2. **扫码页** · 打开扫码页时申请相机权限，只接受 `family-parking:v1:<UUID>`。扫到已缓存车辆时可在离线状态下切换。扫到未缓存的车辆时提示联网确认。二维码格式不符或车辆不存在时保留当前选择。相机权限被拒绝时，用户仍可从列表选车。
3. **停车记录** · 点按钮时才请求前台定位。取得可用定位后，显示定位精度，可补填楼层或车位号。定位超时、关闭或权限被拒时，提示重试或检查设置。只有近似定位时明确提示精度，让用户决定是否上报这条记录。
4. **同步反馈** · 上报内容先写入 Room，再调度网络任务。待同步记录显示独立状态，不会让用户误以为家人已能看到。恢复网络或重新打开 App 后重新调度未完成记录。Android 也可在系统允许时后台传送已保存记录，定位仍只在用户主动操作时触发。

## 开发顺序

### 1. 验证目标手机和 SDK

- [ ] 创建 `apps/family-parking-android/` 单模块工程，在一台家人实际使用的 Android 手机上安装调试包。
- [ ] 用一张符合后端契约的二维码验证扫码。用已知地面位置验证系统定位和高德地图标记。在已安装微信的真机上试发一张地图截图。
- [ ] 将验证过的最低系统版本、构建配置方式和微信分享路径记录到工程 `README.md`。

### 2. 接口、车辆首页和扫码选车

- [ ] 在模块内建立 `data/remote`、`data/local`、`ui/vehicles` 和 `ui/scanner`。按接口字段实现车辆列表、单车详情和本机缓存，先用模拟响应开发页面。
- [ ] 接入扫码解析和车辆详情读取。用 DataStore 保存实际已选车辆。验证两个不同车辆的二维码、非法二维码、首次离线启动和重新打开后的默认选择行为。

### 3. 定位、上报与离线恢复

- [ ] 在 `location` 中封装一次性定位。用户开始记录时固定车辆 ID。在取得定位时生成 `report_id` 和 `captured_at`，随后切换车辆也不会改写该条记录的归属。
- [ ] 在 `data/local` 持久化待上报记录，在 `sync` 中按 `report_id` 调度唯一任务。进程重启时从 Room 重新调度尚未完成的记录。每次传送使用原始车辆 ID、报告 ID、坐标和采集时间。
- [ ] 接收 `applied`、`duplicate` 或 `stale` 时，事务内移除对应待同步项，并用服务端返回的位置更新本地数据。车辆刷新和多个同步响应交错时，本机显示按采集时间保持最新。网络错误或 `5xx` 重试，`429` 退避后重试，其余永久性 `4xx` 显示失败原因。

### 4. 地图截图、微信分享和联调

- [ ] 在 `ui/map` 中接入地图生命周期和截图回调。截图分享前预览车辆和采集时间，待同步记录分享时带待同步标记。地图未渲染完成时给出状态，避免分享空图。
- [ ] 在 `share` 中实现图片生成、临时 URI 和保存入口。确认系统分享面板能把图片发到微信，并验证微信未出现在面板时可保存后手动发送。
- [ ] 在工程目录运行 `./gradlew testDebugUnitTest lintDebug assembleDebug`，Windows 使用 `gradlew.bat`。真机通过 `adb install -r app/build/outputs/apk/debug/app-debug.apk` 安装。部署真实接口后完成以下验收。

## 首版验收

| 场景 | 期望结果 |
| --- | --- |
| 两台设备使用手机流量 | A 上报后，B 刷新可以看到对应车辆的新位置和时间。 |
| 扫码、切车、重开 | 扫第二辆车后直接选中，重开还显示这辆车。 |
| 权限拒绝或定位超时 | 仍能查看已有停车记录。上报前提示重试或检查设置。 |
| 地库离线和进程重启 | 定位成功后写入待同步队列。重开并联网后，使用同一报告 ID 补传。 |
| 旧记录晚到 | B 在 A 离线后提交更新位置。A 恢复联网得到 `stale` 后，两台设备都显示 B 的记录。 |
| 服务器已写入但响应丢失 | 重试同一报告后结束待同步，服务端位置不被重复改写。 |
| 微信收图 | 接收端看到清晰的地图、定位标记、车辆名称和记录时间。 |
