# 家庭停车 Android

原生 Kotlin 和 Jetpack Compose App，共用 [NAS 停车服务](../../backend/family-parking/README.md)。首版支持车辆卡片、上次选车高亮、一次性定位、离线补传和地图图片分享。

## 构建

需要 JDK 17、Android SDK 平台 35 和 Build Tools。最低运行版本为 Android 8.0（API 26）。高德地图原生库仅提供 ARM 版本，模拟器须支持 arm64-v8a 转译或使用 ARM 系统镜像。在 Android Studio 中打开本目录，或在本目录使用 Gradle Wrapper。

把以下配置填入本地 `local.properties`。Android Studio 通常会为你写好 `sdk.dir`。也可用 `ANDROID_HOME` 提供 SDK 路径。

```properties
parkingApiUrl=https://nas.example.com:9443
parkingAmapKey=在高德开放平台申请的 Android Key
```

`parkingApiUrl` 填 HTTPS 域名和端口。App 自己拼接 `/api/parking/v1/`。调试包建议指向装有测试车辆的服务。后端按项目需求开放读取和上报。

高德 Key 绑定 Android 应用包名 `cn.duomi77.familyparking` 及当前签名证书 SHA-1。可运行 `gradlew.bat :app:signingReport` 查看证书指纹。首次显示地图前，由使用者在 App 内选择是否启用高德地图和中文地址查询。未配置 Key 时仍能查看和上报坐标。 [高德 Android Key 申请](https://lbs.amap.com/api/android-sdk/guide/create-project/get-key)

```powershell
.\gradlew.bat :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

在 macOS 或 Linux 可使用 `sh gradlew`。真实车辆数据通过该构建的 NAS 配置读取。

## 真机验收

1. 在 NAS 登记两辆测试车。检查车辆卡片、上次选择高亮、无记录禁用查看。查看上次位置不自动申请定位权限。点「查看距离」才获取一次手机位置，在本机计算直线距离。拒绝授权后仍能查看记录和分享。检查超过 7 天的记录有橙色提示，微信图片使用完整日期和时间。
2. 点击车辆卡片或右侧「记录停车位置 ›」并授权前台定位，确认地图自动聚焦至当前位置。核对定位精度提示（15 米以内绿色，超过 15 米至 50 米橙色，超过 50 米红色）。拖动提示 3 秒后或首次拖动时消失。放大地图，拖动至相邻路口，让车下圆点对准停车位。核对选点地址。点「微信分享上次位置」，核对预览中的地图、地址、时间均来自上次保存的记录。查看上次位置时不能上报，返回选点后应保留刚才的调整。退出不保存。重新进入后，在离线状态调整位置，点「确认停车位置」，检查待同步状态和联网后另一台手机显示的停车点。查看模式下拖动不会改写记录，右下角按钮回到停车点。
3. 安卓手机离线记录后，用另一台设备提交更晚的记录。让安卓手机恢复网络，检查两端最终均显示较新的停车点。
4. 配置高德 Key 后，在已知地点核对地图标记。预览图片后点「发到微信」，检查能否选择好友或群聊。微信无法打开时，检查预览中是否出现「保存图片」。
5. 检查定位权限拒绝、手机流量 HTTPS 访问，以及未启用地图时的经纬度卡片。两个详情页都先预览图片，再点「发到微信」。图片宽 1080 像素，高度随内容调整。未确认的选点不能分享。确认后进入上次停车详情，离线保存的记录在图片上标记「待同步」。无记录时隐藏选点页分享入口。
