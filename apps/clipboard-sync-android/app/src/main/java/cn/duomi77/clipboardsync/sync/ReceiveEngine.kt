package cn.duomi77.clipboardsync.sync

import cn.duomi77.clipboardsync.clipboard.ClipboardReaderWriter
import cn.duomi77.clipboardsync.clipboard.PayloadValidator
import cn.duomi77.clipboardsync.network.ApiResult
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.MessageResponse
import cn.duomi77.clipboardsync.network.ServerException
import java.time.Instant
import java.time.format.DateTimeParseException

/**
 * One manual/automatic receive cycle: latest → validate → write → ack.
 *
 * Dedupe rule: if the inbox still holds the id we wrote last time, only re-ACK; never rewrite.
 * A failed ACK after a successful write is reported but the id is still remembered so the next
 * cycle re-ACKs instead of pasting the same text again.
 */
class ReceiveEngine(
    private val api: ClipboardApi,
    private val clipboard: ClipboardReaderWriter,
    private val lastWrittenId: () -> String?,
    private val rememberWrittenId: (String) -> Unit,
    private val now: () -> Instant = Instant::now,
) {
    sealed interface Outcome {
        data object Empty : Outcome
        /** Valid message present but writing is not allowed right now (screen locked): nothing written, nothing ACKed. */
        data class Deferred(val id: String) : Outcome
        data class Written(val id: String, val acked: Boolean, val bytes: Int) : Outcome
        data class AlreadyWritten(val id: String, val acked: Boolean) : Outcome
        data class Rejected(val reason: String) : Outcome
        data class Failed(val label: String) : Outcome
    }

    fun receiveOnce(allowWrite: () -> Boolean = { true }): Outcome {
        val message = when (val r = api.latest()) {
            is ApiResult.Success -> r.data ?: return Outcome.Empty
            is ApiResult.Failure -> return Outcome.Failed(r.error.label)
            is ApiResult.NetworkFailure -> return Outcome.Failed("网络错误")
        }
        return handle(message, allowWrite)
    }

    private fun handle(m: MessageResponse, allowWrite: () -> Boolean): Outcome {
        if (m.from != "windows") return Outcome.Rejected("来源异常: ${m.from}")
        if (!PayloadValidator.isValidMessageId(m.id)) return Outcome.Rejected("消息 id 格式非法")
        val text = m.text ?: return Outcome.Rejected("内容为空")
        val payload = PayloadValidator.validate(text)
        val expiresAt = try {
            Instant.parse(m.expires_at)
        } catch (e: DateTimeParseException) {
            return Outcome.Rejected("过期时间格式非法")
        }
        if (payload is PayloadValidator.Result.Invalid) return Outcome.Rejected(payload.reason)
        if (!expiresAt.isAfter(now())) return Outcome.Rejected("消息已过期")
        val alreadyWritten = m.id == lastWrittenId()
        if (!alreadyWritten && !allowWrite()) return Outcome.Deferred(m.id)
        if (!alreadyWritten) {
            clipboard.writeText(text)
            rememberWrittenId(m.id)
        }
        val acked = when (val ack = api.ack(m.id)) {
            is ApiResult.Success -> true
            is ApiResult.Failure -> false
            is ApiResult.NetworkFailure -> false
        }
        val bytes = (payload as PayloadValidator.Result.Valid).utf8Bytes
        return if (alreadyWritten) Outcome.AlreadyWritten(m.id, acked) else Outcome.Written(m.id, acked, bytes)
    }
}
