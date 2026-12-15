# 剪贴板验证

仅用于真机实验。Android SDK 35、JDK 17 或 21、Gradle 8.14。执行 `./gradlew :app:assembleDebug` 后用 `adb install -r app/build/outputs/apk/debug/app-debug.apk` 安装。包名为 local.clipprobe。

## 写入贴纸

点首页「写入 NFC 贴纸」，将手机背面靠近空白 NDEF 贴纸，等到提示「贴纸写入成功，已核对」再移开。写入的是固定 MIME 记录 application/vnd.local.clipprobe，载荷为 send。已有其他内容时拒绝覆盖，不格式化、不锁卡。写入后移开贴纸，点「写入测试标记」，回桌面再碰，看到「NDEF · 标记匹配」即通过。

## 验证顺序

写入会替换系统剪贴板。先保存重要内容。测试只持久化本应用生成的随机标记和状态，读回时只做本地比较。

1. 点“写入测试标记”，再点“核对测试标记”，应提示匹配。
2. 回桌面，用带有 MIME 类型 application/vnd.local.clipprobe 的 NDEF 贴纸触发应用，应显示 NDEF 标记匹配。仅验证入口时可执行下方命令，模拟结果不能证明实体贴纸可用。
3. 点“10 秒后后台写入”，立即回桌面。等待 12 秒再打开，检查延时写入状态后核对标记。重复一次，改为按电源键锁屏，解锁后再核对。锁定和亮屏状态以实际显示为准。进程被冻结时定时任务可能推迟。
4. 在项目目录执行下方 USB 命令，点“启动 USB 推送测试”后回桌面，约 65 秒后检查计数是否为 12/12。每次重测需重新启动 Python 服务。测试后移除转发。该测试不验证公网、Doze 或重连。

```powershell
adb shell am start -a android.nfc.action.NDEF_DISCOVERED -t application/vnd.local.clipprobe -p local.clipprobe
adb reverse --no-rebind tcp:18763 tcp:18763
python events.py
adb reverse --remove tcp:18763
```

只在转发创建成功后移除本次转发。服务端仅绑定电脑本地回环地址，发送 12 个编号，每 5 秒一个。手机端只向本机固定地址发起 GET，收到编号不会触发剪贴板写入。用 `adb logcat -s ClipProbe:I` 查看测试状态。

## 2026-12-14 真机结果

REDMI K90 Pro Max，OS4.0.8.0.XPMCNXM，Android 17，应用 target 35。默认 READ_CLIPBOARD 和 WRITE_CLIPBOARD 均为 foreground。未改动 AppOps。

- 前台写入并读回匹配。ADB 模拟 NDEF 唤起后匹配，未测实体标签、跨应用复制。
- 无前台服务时回桌面，延时写入出现 AppOps rejectTime，前台核对失败。
- 运行 dataSync 前台服务后回桌面，亮屏时延时写入、前台核对成功。
- USB SSE 第一轮 60 秒收到 12/12，直接锁屏时焦点判断导致写入跳过。第二轮先回桌面再息屏，收到 1/12 后停顿，唤醒时报 SocketTimeoutException。定时写入从 14:54:23.617 到 14:55:06.624 才执行，当时锁定且亮屏。14:55:29.905 解锁后核对成功。
- SSE 与写入定时器独立，未验证推送直接触发写入。后续需验证实体标签、真实 HTTPS、重连和过期处理。不能依赖息屏实时送达。

