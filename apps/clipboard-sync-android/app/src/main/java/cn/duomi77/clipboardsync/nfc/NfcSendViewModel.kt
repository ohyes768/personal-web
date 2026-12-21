package cn.duomi77.clipboardsync.nfc

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.background.ReceiveService
import cn.duomi77.clipboardsync.clipboard.PayloadValidator
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.sync.SendJob
import cn.duomi77.clipboardsync.sync.SendOutcome
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

sealed interface SendPhase {
    data object Idle : SendPhase
    data class Preparing(val testMode: Boolean) : SendPhase
    data object WaitingFocus : SendPhase
    data class Sending(val attempt: Int) : SendPhase
    data class Finished(val text: String, val ok: Boolean, val testMode: Boolean) : SendPhase
    data object Dismissed : SendPhase
}

/**
 * One NFC-triggered send. Survives rotation (no resend); after process death it only shows the
 * stored outcome instead of sending again.
 */
class NfcSendViewModel(private val saved: SavedStateHandle) : ViewModel() {
    private val _phase = MutableStateFlow<SendPhase>(SendPhase.Idle)
    val phase: StateFlow<SendPhase> = _phase.asStateFlow()

    /** Set by the activity while attached; read on the main thread only. */
    var hasWindowFocus: (() -> Boolean)? = null
    var isKeyguardLocked: (() -> Boolean)? = null

    private var job: Job? = null
    private var startedAt = 0L

    init {
        val testMode = saved.get<Boolean>(KEY_TEST) ?: false
        val outcome = saved.get<String>(KEY_OUTCOME)
        when {
            outcome != null -> _phase.value = SendPhase.Finished(outcome, saved.get<Boolean>(KEY_OK) ?: false, testMode)
            saved.contains(KEY_REQUEST_ID) -> _phase.value = SendPhase.Finished(INTERRUPTED, ok = false, testMode = testMode)
        }
    }

    /** A launch intent arrived. Repeat triggers inside the merge window are swallowed. */
    fun onLaunch(check: TagCheck, testMode: Boolean) {
        if (_phase.value is SendPhase.Finished || _phase.value is SendPhase.Dismissed) return // restored or already complete: nothing new
        if (!Graph.merger.accept()) {
            DiagLog.log("nfc_send", "merged repeat trigger")
            return
        }
        job?.cancel() // a new trigger cancels the previous job's retries
        if (check != TagCheck.MATCH) {
            val reason = when (check) {
                TagCheck.NOT_OURS -> "未绑定标签，未发送"
                TagCheck.MISMATCH -> "标签不属于本机，未发送"
                TagCheck.NOT_BOUND -> "贴纸未绑定本机，请在贴纸管理中重新绑定"
                TagCheck.MATCH -> ""
            }
            return abort(reason, testMode)
        }
        saved[KEY_REQUEST_ID] = UUID.randomUUID().toString()
        saved[KEY_TEST] = testMode
        saved.remove<String>(KEY_OUTCOME)
        startedAt = System.currentTimeMillis()
        _phase.value = SendPhase.Preparing(testMode)
        DiagLog.log("nfc_send", if (testMode) "tag_checked (test mode, no tag)" else "tag_checked")
        job = viewModelScope.launch {
            _phase.value = SendPhase.WaitingFocus
            if (!awaitFocus()) return@launch abort("未获得窗口焦点或屏幕已锁定，请解锁后再碰一次贴纸", testMode)
            _phase.value = SendPhase.Sending(0)
            val outcome = withContext(Dispatchers.IO) { performSend(testMode) }
            finish(outcome, testMode)
        }
    }

    private suspend fun awaitFocus(): Boolean {
        while (System.currentTimeMillis() - startedAt < FOCUS_TIMEOUT_MS) {
            if (hasWindowFocus?.invoke() == true && isKeyguardLocked?.invoke() == false) {
                DiagLog.log("nfc_send", "focused")
                return true
            }
            delay(100)
        }
        return false
    }

    private suspend fun performSend(testMode: Boolean): SendOutcome {
        val api = Graph.api() ?: return SendOutcome.Failed("请先在设置中填写服务器地址与手机令牌", 0)
        val text = Graph.gate.withRead { Graph.clipboard.readText() }
        // Snapshot first so the reconnect catch-up cannot change what this tap sends.
        if (!testMode) ReceiveService.resumeIfNeeded(Graph.appContext)
        DiagLog.log("nfc_send", "read ${if (text == null) "empty" else "${text.toByteArray().size} bytes"}")
        if (text == null) return SendOutcome.Failed("剪贴板为空或不是文本", 0)
        when (val v = PayloadValidator.validate(text)) {
            is PayloadValidator.Result.Invalid -> return SendOutcome.Failed(v.reason, 0)
            is PayloadValidator.Result.Valid -> Unit
        }
        val requestId = saved.get<String>(KEY_REQUEST_ID) ?: return SendOutcome.Failed("状态丢失", 0)
        val outcome = SendJob().run(text, api, requestId, onRetry = { attempt, delayMs ->
            DiagLog.log("nfc_send", "retry #$attempt in ${delayMs}ms")
            _phase.value = SendPhase.Sending(attempt)
        })
        when (outcome) {
            is SendOutcome.Sent -> Graph.recentSync.sendUploaded(outcome.id, text)
            is SendOutcome.Failed -> Graph.recentSync.sendFailed(requestId, outcome.label)
            SendOutcome.Cancelled -> Unit
        }
        return outcome
    }

    /** Terminal failure without a send (bad tag / no focus). Records the outcome and auto-dismisses. */
    private fun abort(text: String, testMode: Boolean) {
        DiagLog.log("nfc_send", "aborted: $text")
        saved[KEY_REQUEST_ID] = saved.get<String>(KEY_REQUEST_ID) ?: "" // marks "handled", no resend
        saved[KEY_OUTCOME] = text
        saved[KEY_OK] = false
        saved[KEY_TEST] = testMode
        _phase.value = SendPhase.Finished(text, ok = false, testMode)
        viewModelScope.launch {
            delay(AUTO_DISMISS_MS)
            _phase.value = SendPhase.Dismissed
        }
    }

    private suspend fun finish(outcome: SendOutcome, testMode: Boolean) {
        val (text, ok) = when (outcome) {
            is SendOutcome.Sent -> "已发送" to true
            is SendOutcome.Failed -> outcome.label to false
            SendOutcome.Cancelled -> return
        }
        DiagLog.log("nfc_send", if (ok) "done" else "failed: $text")
        saved[KEY_OUTCOME] = text
        saved[KEY_OK] = ok
        _phase.value = SendPhase.Finished(text, ok, testMode)
        delay(AUTO_DISMISS_MS)
        _phase.value = SendPhase.Dismissed
    }

    private companion object {
        const val KEY_REQUEST_ID = "request_id"
        const val KEY_OUTCOME = "outcome"
        const val KEY_OK = "ok"
        const val KEY_TEST = "test_mode"
        const val FOCUS_TIMEOUT_MS = 3_000L
        const val AUTO_DISMISS_MS = 1_500L
        const val INTERRUPTED = "上次发送被中断，未完成；请重新触碰贴纸"
    }
}
