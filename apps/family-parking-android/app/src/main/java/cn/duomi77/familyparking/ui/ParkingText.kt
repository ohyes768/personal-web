package cn.duomi77.familyparking.ui

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlin.math.roundToInt

private val fullTime = DateTimeFormatter.ofPattern("yyyy年M月d日 HH:mm", Locale.CHINA)
private val shortTime = DateTimeFormatter.ofPattern("M月d日 HH:mm", Locale.CHINA)
private val clock = DateTimeFormatter.ofPattern("HH:mm", Locale.CHINA)

internal fun shareTime(value: String, zone: ZoneId = ZoneId.systemDefault()): String =
    fullTime.format(Instant.parse(value).atZone(zone))

internal fun isOld(value: String, now: Instant) =
    Duration.between(Instant.parse(value), now) > Duration.ofDays(7)

internal fun parkingTime(value: String, now: Instant, zone: ZoneId = ZoneId.systemDefault()): String {
    val time = Instant.parse(value).atZone(zone)
    val today = now.atZone(zone)
    val days = ChronoUnit.DAYS.between(time.toLocalDate(), today.toLocalDate())
    val hm = clock.format(time)
    val minutes = Duration.between(time.toInstant(), now).toMinutes()
    return when {
        minutes < 0 -> fullTime.format(time)
        days == 0L -> "今天 $hm · " + when {
            minutes < 1 -> "刚刚"
            minutes < 60 -> "${minutes}分钟前"
            else -> "${minutes / 60}小时前"
        }
        days == 1L -> "昨天 $hm"
        days in 2L..7L -> "${days}天前 $hm"
        else -> (if (time.year == today.year) shortTime else fullTime).format(time) + " · ${days}天前"
    }
}

internal fun syncTime(value: String?, now: Instant): String {
    if (value == null) return "尚未同步"
    val age = Duration.between(Instant.parse(value), now)
    return when {
        age.toMinutes() < 1 -> "刚刚同步"
        age.toHours() < 1 -> "${age.toMinutes()}分钟前同步"
        age.toDays() < 1 -> "${age.toHours()}小时前同步"
        else -> "${age.toDays()}天前同步"
    }
}

internal fun distanceText(meters: Float): String = when {
    meters < 10f -> "直线距离不足 10 米"
    meters < 1000f -> "直线约 ${meters.roundToInt()} 米"
    else -> String.format(Locale.CHINA, "直线约 %.1f 公里", meters / 1000)
}

internal enum class Accuracy { GOOD, FAIR, POOR, UNKNOWN }

internal fun accuracyLevel(meters: Float?) = when {
    meters == null || !meters.isFinite() || meters <= 0 -> Accuracy.UNKNOWN
    meters <= 15 -> Accuracy.GOOD
    meters <= 50 -> Accuracy.FAIR
    else -> Accuracy.POOR
}
