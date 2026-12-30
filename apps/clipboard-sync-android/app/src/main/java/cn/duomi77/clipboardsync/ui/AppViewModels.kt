package cn.duomi77.clipboardsync.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import cn.duomi77.clipboardsync.BuildConfig
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.clipboard.PayloadValidator
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.sync.ReceiveEngine
import cn.duomi77.clipboardsync.storage.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** One line of UI status. [detail] never contains clipboard text or tokens. */
data class Status(val running: Boolean = false, val text: String? = null, val ok: Boolean? = null)

class SendViewModel : ViewModel() {
    private val _status = MutableStateFlow(Status())
    val status: StateFlow<Status> = _status.asStateFlow()

    fun sendClipboard() {
        val text = Graph.clipboard.readText()
        if (text == null) {
            _status.value = Status(text = "剪贴板为空或不是文本", ok = false)
            return
        }
        send(text)
    }

    fun send(text: String) {
        val api = Graph.api() ?: run {
            _status.value = Status(text = "请先在设置中填写服务器地址与手机令牌", ok = false)
            return
        }
        when (val v = PayloadValidator.validate(text)) {
            is PayloadValidator.Result.Invalid -> {
                DiagLog.log("send", "rejected: ${v.reason}")
                _status.value = Status(text = v.reason, ok = false)
                return
            }
            is PayloadValidator.Result.Valid -> Unit
        }
        _status.value = Status(running = true)
        val requestId = java.util.UUID.randomUUID().toString()
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                api.send(text, requestId).also { r ->
                    when (r) {
                        is ApiResult.Success -> Graph.recentSync.sendUploaded(r.data.id, text)
                        is ApiResult.Failure -> Graph.recentSync.sendFailed(requestId, r.error.label)
                        is ApiResult.NetworkFailure -> Graph.recentSync.sendFailed(requestId, NETWORK_ERROR)
                    }
                }
            }
            val status = when (result) {
                is ApiResult.Success -> {
                    DiagLog.log("send", "HTTP ${result.httpStatus} id=${result.data.id}")
                    Status(text = "已发送（HTTP ${result.httpStatus}）\nid ${result.data.id}", ok = true)
                }
                is ApiResult.Failure -> fail("send", result.error)
                is ApiResult.NetworkFailure -> fail("send", null)
            }
            _status.value = status
        }
    }

    private fun fail(stage: String, error: cn.duomi77.clipboardsync.network.ServerException?): Status {
        val label = error?.label ?: NETWORK_ERROR
        DiagLog.log(stage, label)
        return Status(text = label, ok = false)
    }

    private companion object {
        const val NETWORK_ERROR = "网络错误"
    }
}

class ReceiveViewModel : ViewModel() {
    private val _status = MutableStateFlow(Status())
    val status: StateFlow<Status> = _status.asStateFlow()
    private val store = cn.duomi77.clipboardsync.background.ReceiveStateStore(cn.duomi77.clipboardsync.Graph.appContext)
    private val _autoReceive = MutableStateFlow(store.autoReceive)
    val autoReceive: StateFlow<Boolean> = _autoReceive.asStateFlow()
    private val _clipboardAutoWrite = MutableStateFlow(store.clipboardAutoWrite)
    val clipboardAutoWrite: StateFlow<Boolean> = _clipboardAutoWrite.asStateFlow()
    val serviceStatus: StateFlow<cn.duomi77.clipboardsync.sync.ReceiveStatus> = cn.duomi77.clipboardsync.background.ReceiveState.status

    fun setAutoReceive(enabled: Boolean) {
        store.autoReceive = enabled
        _autoReceive.value = enabled
        DiagLog.log("auto-receive", if (enabled) "enabled" else "disabled")
        val context = cn.duomi77.clipboardsync.Graph.appContext
        if (enabled) cn.duomi77.clipboardsync.background.ReceiveService.start(context)
        else cn.duomi77.clipboardsync.background.ReceiveService.stop(context)
    }

    fun setClipboardAutoWrite(enabled: Boolean) {
        store.clipboardAutoWrite = enabled
        _clipboardAutoWrite.value = enabled
        DiagLog.log("clipboard-write", if (enabled) "enabled" else "disabled")
    }

    fun receive() {
        val api = Graph.api() ?: run {
            _status.value = Status(text = "请先在设置中填写服务器地址与手机令牌", ok = false)
            return
        }
        _status.value = Status(running = true)
        val engine = ReceiveEngine(api, Graph.clipboard, { store.lastWrittenId }, { store.lastWrittenId = it }, recorder = Graph.recentSync)
        viewModelScope.launch {
            val outcome = withContext(Dispatchers.IO) { engine.receiveOnce() }
            DiagLog.log("receive", outcome.label)
            _status.value = Status(text = outcome.label, ok = outcome is ReceiveEngine.Outcome.Written || outcome is ReceiveEngine.Outcome.AlreadyWritten)
        }
    }

    private val ReceiveEngine.Outcome.label: String
        get() = when (this) {
            ReceiveEngine.Outcome.Empty -> "收件箱为空（204）"
            is ReceiveEngine.Outcome.Deferred -> "屏幕已锁定，未写入；解锁后补查"
            is ReceiveEngine.Outcome.Written -> "已写入剪贴板 ${bytes} 字节，id $id\nACK ${if (acked) "成功" else "失败，下次拉取时补发"}"
            is ReceiveEngine.Outcome.AlreadyWritten -> "该消息上次已写入，未重复写入\nACK ${if (acked) "成功" else "失败"}"
            is ReceiveEngine.Outcome.Rejected -> "已忽略：$reason"
            is ReceiveEngine.Outcome.Failed -> label
        }
}

class SettingsViewModel : ViewModel() {
    private val _status = MutableStateFlow(Status())
    val status: StateFlow<Status> = _status.asStateFlow()
    var initial: Settings = Graph.settings()
        private set

    fun save(settings: Settings) {
        Graph.store.save(settings)
        initial = settings
        DiagLog.log("settings", "saved")
        cn.duomi77.clipboardsync.background.ReceiveService.restartIfEnabled(Graph.appContext)
        _status.value = Status(text = "已保存", ok = true)
    }

    fun testConnection(settings: Settings) {
        val api = Graph.api(settings) ?: run {
            _status.value = Status(text = "服务器地址无效（需 https://）", ok = false)
            return
        }
        _status.value = Status(running = true)
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) { api.health() }
            val status = when (result) {
                is ApiResult.Success ->
                    if (result.data) Status(text = "连接正常", ok = true) else Status(text = "服务响应异常", ok = false)
                is ApiResult.Failure -> Status(text = result.error.label, ok = false)
                is ApiResult.NetworkFailure -> Status(text = "网络错误", ok = false)
            }
            DiagLog.log("health", status.text.orEmpty())
            _status.value = status
        }
    }

    companion object {
        val version: String = BuildConfig.VERSION_NAME
    }
}
