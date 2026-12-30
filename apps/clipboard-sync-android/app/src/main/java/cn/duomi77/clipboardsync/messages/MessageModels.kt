package cn.duomi77.clipboardsync.messages

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

enum class MessagePriority(val wire: String, val label: String) {
    URGENT("urgent", "响铃亮屏"),
    NORMAL("normal", "震动亮屏"),
    SILENT("silent", "静默入箱"),
    ;

    companion object {
        fun fromWire(value: String?): MessagePriority = when (value?.trim()?.lowercase()) {
            "urgent" -> URGENT
            "silent" -> SILENT
            else -> NORMAL
        }
    }
}

data class InboxMessage(
    val id: String,
    val channel: String,
    val priority: MessagePriority,
    val sensitive: Boolean,
    val title: String,
    val summary: String,
    val body: String,
    val source: String,
    val createdAtMillis: Long,
    val readAtMillis: Long? = null,
) {
    val isUnread: Boolean get() = readAtMillis == null
}

@Serializable
data class MessageItemDto(
    val id: String,
    val channel: String = "",
    val priority: String = "normal",
    val sensitive: Boolean = false,
    val title: String = "",
    val summary: String? = null,
    val body: String = "",
    val source: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class MessagesPageDto(
    val cursor: String? = null,
    @SerialName("has_more") val hasMore: Boolean = false,
    val messages: List<MessageItemDto> = emptyList(),
)

data class MessagesPage(
    val cursor: String?,
    val messages: List<InboxMessage>,
    val hasMore: Boolean = false,
)

object MessageRetention {
    const val RETENTION_DAYS = 7L
    const val RETENTION_MS = RETENTION_DAYS * 24L * 60L * 60L * 1000L
    const val MAX_BODY_BYTES = 16 * 1024
    const val DEFAULT_SUMMARY_CHARS = 80
    const val DEFAULT_CHANNEL = "消息"

    fun cutoffMillis(nowMillis: Long): Long = nowMillis - RETENTION_MS
}

object MessageSummary {
    private val LINK_REGEX = Regex("""\[([^\]]+)\]\([^)]+\)""")
    private val INLINE_CODE_REGEX = Regex("""`([^`]+)`""")
    private val FENCE_REGEX = Regex("""```[a-zA-Z0-9_-]*""")
    private val HEADING_OR_QUOTE_REGEX = Regex("""(?m)^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)""")
    private val EMPHASIS_REGEX = Regex("""(\*\*|__|~~|\*|_)""")
    private val WHITESPACE_REGEX = Regex("""\s+""")

    fun fromBody(body: String, maxChars: Int = MessageRetention.DEFAULT_SUMMARY_CHARS): String {
        val plain = body
            .replace(FENCE_REGEX, " ")
            .replace(LINK_REGEX, "$1")
            .replace(INLINE_CODE_REGEX, "$1")
            .replace(HEADING_OR_QUOTE_REGEX, "")
            .replace(EMPHASIS_REGEX, "")
            .replace(WHITESPACE_REGEX, " ")
            .trim()
        if (plain.length <= maxChars) return plain
        return plain.take(maxChars).trimEnd() + "…"
    }

    fun resolve(explicitSummary: String?, body: String): String {
        val clean = explicitSummary?.trim().orEmpty()
        return if (clean.isNotEmpty()) clean else fromBody(body)
    }

    fun truncateBodyUtf8(body: String, maxBytes: Int = MessageRetention.MAX_BODY_BYTES): String {
        val bytes = body.toByteArray(Charsets.UTF_8)
        if (bytes.size <= maxBytes) return body
        var end = body.length
        while (end > 0 && body.substring(0, end).toByteArray(Charsets.UTF_8).size > maxBytes) {
            end = (end * 0.9).toInt().coerceAtMost(end - 1)
        }
        return body.substring(0, end).trimEnd() + "\n\n（内容超长已截断）"
    }
}

object MessageFormatting {
    private val HM = DateTimeFormatter.ofPattern("HH:mm")
    private val MD_HM = DateTimeFormatter.ofPattern("M/d HH:mm")

    fun parseTimestamp(rfc3339: String, fallbackMillis: Long): Long =
        runCatching { Instant.parse(rfc3339.trim()).toEpochMilli() }.getOrDefault(fallbackMillis)

    fun formatListTime(
        atMillis: Long,
        nowMillis: Long,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val instant = Instant.ofEpochMilli(atMillis)
        val msgDate = instant.atZone(zoneId).toLocalDate()
        val nowDate = Instant.ofEpochMilli(nowMillis).atZone(zoneId).toLocalDate()
        return when {
            msgDate == nowDate -> HM.withZone(zoneId).format(instant)
            msgDate == nowDate.minusDays(1) -> "昨天 ${HM.withZone(zoneId).format(instant)}"
            else -> MD_HM.withZone(zoneId).format(instant)
        }
    }

    fun formatDetailTime(
        atMillis: Long,
        nowMillis: Long,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val instant = Instant.ofEpochMilli(atMillis)
        val msgDate = instant.atZone(zoneId).toLocalDate()
        val nowDate = Instant.ofEpochMilli(nowMillis).atZone(zoneId).toLocalDate()
        return when {
            msgDate == nowDate -> "今天 ${HM.withZone(zoneId).format(instant)}"
            msgDate == nowDate.minusDays(1) -> "昨天 ${HM.withZone(zoneId).format(instant)}"
            else -> MD_HM.withZone(zoneId).format(instant)
        }
    }

    fun remainingDaysLabel(
        createdAtMillis: Long,
        nowMillis: Long,
        retentionDays: Long = MessageRetention.RETENTION_DAYS,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val expireAt = createdAtMillis + retentionDays * 24L * 60L * 60L * 1000L
        val remainingMs = (expireAt - nowMillis).coerceAtLeast(0L)
        val days = ChronoUnit.DAYS.between(
            Instant.ofEpochMilli(nowMillis).atZone(zoneId).toLocalDate(),
            Instant.ofEpochMilli(expireAt).atZone(zoneId).toLocalDate(),
        ).coerceAtLeast(0L)
        return when {
            remainingMs == 0L || days == 0L -> "今日到期清理"
            else -> "${days} 天后自动清理"
        }
    }
}
