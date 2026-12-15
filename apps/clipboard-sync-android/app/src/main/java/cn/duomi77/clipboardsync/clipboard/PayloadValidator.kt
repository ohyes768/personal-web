package cn.duomi77.clipboardsync.clipboard

import java.nio.charset.StandardCharsets

/** Pure-text payload rules shared by send and receive paths. Mirrors the NAS service limits. */
object PayloadValidator {
    const val MAX_BYTES = 262144
    private val REQUEST_ID = Regex("[A-Za-z0-9_-]{1,64}")
    private val MESSAGE_ID = Regex("[0-9a-f]{32}")

    sealed interface Result {
        data class Valid(val utf8Bytes: Int) : Result
        data class Invalid(val reason: String) : Result
    }

    fun validate(text: String): Result {
        if (text.isEmpty()) return Result.Invalid("内容为空")
        if (text.indexOf('\u0000') >= 0) return Result.Invalid("包含 NUL 字符")
        val bytes = text.toByteArray(StandardCharsets.UTF_8).size
        if (bytes > MAX_BYTES) return Result.Invalid("内容超过 ${MAX_BYTES / 1024} KB（$bytes 字节）")
        return Result.Valid(bytes)
    }

    fun isValidRequestId(id: String): Boolean = REQUEST_ID.matches(id)

    /** Message ids are 128-bit random values rendered as lowercase hex by the service. */
    fun isValidMessageId(id: String): Boolean = MESSAGE_ID.matches(id)
}
