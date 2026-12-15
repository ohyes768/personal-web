# M3 implementation plan

1. `NtfyEvents` + `Backoff` + `ReceiveEngine.allowWrite` + `ReceiveStateStore` + 单测。
2. `NtfyStream`（OkHttp）+ `AutoReceiveLoop` 状态机 + MockWebServer 流式单测（open / message / 断线重连补查 / 401 停止 / 锁屏暂缓）。
3. `ReceiveService`（通知、onTimeout、USER_PRESENT）、Manifest、`ReceiveState`。
4. UI：首页开关 + 权限请求 + 状态；诊断。
5. 门槛 `testDebugUnitTest lintDebug assembleDebug`；真机联调（用户填 ntfy 配置）：亮屏后台、锁屏解锁补查、切网。
6. README 里程碑；提交计划确认。
