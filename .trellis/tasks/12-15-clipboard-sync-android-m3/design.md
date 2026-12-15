# M3 design

## Files

```
network/NtfyEvents.kt        // NtfyEvent parser (kotlinx.serialization JsonElement): open / keepalive / message
network/NtfyStream.kt        // interface NtfyStream { open(sink): Closeable } + OkHttp impl
sync/Backoff.kt              // 1,2,4,8,16,30,60 s + jitter, reset()
sync/AutoReceiveLoop.kt      // pure Kotlin state machine; injected stream factory, receiveOnce, clock, isLocked
background/ReceiveState.kt   // singleton StateFlow<ReceiveStatus> + ReceiveStateStore (lastWrittenId persisted)
background/ReceiveService.kt // foreground dataSync service hosting the loop + notification + USER_PRESENT receiver
ui/AppViewModels.kt          // ReceiveViewModel: toggle auto-receive, permission requests
ui/Screens.kt                // HomeScreen: switch + status, DiagnosticsScreen: manual send/receive
```

## Loop

```
Stopped --start--> Connecting
Connecting: stream.open() → Open: Backoff.reset, catchUp(receiveOnce), → Connected
                           → Message(clipboard_available): enqueue (Channel CONFLATED)
                           → close/error: fatal(auth/cert) → Failed(reason); else → Reconnecting(delay)
Connected: consumer drains channel: receiveOnce(allowWrite = !isLocked)
Reconnecting: delay(backoff.next()) → Connecting
Any --stop/onTimeout--> Stopped
```

`ReceiveEngine.receiveOnce(allowWrite: () -> Boolean = { true })`: when locked and the message is valid → `Outcome.Deferred(id)` (no write, no ack). `ACTION_USER_PRESENT` → one `receiveOnce()`.

## Manifest

```
POST_NOTIFICATIONS, FOREGROUND_SERVICE, FOREGROUND_SERVICE_DATA_SYNC
<service .background.ReceiveService exported=false foregroundServiceType=dataSync/>
<receiver .background.BootReceiver exported=false> BOOT_COMPLETED (RECEIVE_BOOT_COMPLETED)
ReceiveService registers USER_PRESENT / SCREEN_OFF and the default network callback at runtime.
```

Notification channel `receive_status` IMPORTANCE_LOW; `startForeground(..., FOREGROUND_SERVICE_TYPE_DATA_SYNC)`; `onTimeout` → stop.

## Risks

- HyperOS 对 dataSync 前台服务的累计时限与杀进程策略（探针已证实亮屏下可写；息屏实时性不可靠）。
- 反代需支持流式响应（`proxy_buffering off`，空闲超时 > 90 s）。

## 2026-12-15 恢复与页面调整

每轮流的通知、心跳、退出结果绑定递增代次。网络与解锁信号独立于流。读循环退出时取消底层请求，最多等待读线程 2 秒。系统默认网络切换时重新建立订阅；解锁时先补查，息屏满 90 秒再重建流。写入前重新确认亮屏、解锁和服务存活。

服务启动后注册默认网络和动态广播回调，销毁时注销。Android 15+ 禁止从开机广播启动 dataSync，改发可点按的恢复通知。正常连接使用低重要性渠道，失败及非主动停止使用单独的恢复渠道。

首页只保留状态、自动接收开关和管理入口。手动收发移至诊断，与生产链路使用相同的服务。
