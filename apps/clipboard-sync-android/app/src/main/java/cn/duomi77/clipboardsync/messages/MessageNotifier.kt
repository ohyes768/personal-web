package cn.duomi77.clipboardsync.messages

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import cn.duomi77.clipboardsync.MainActivity
import cn.duomi77.clipboardsync.R

/**
 * Posts system notifications for incoming messages across two HIGH-importance channels:
 * - [CHANNEL_URGENT]: ring + vibrate + lock-screen heads-up / wake
 * - [CHANNEL_NORMAL]: vibrate + lock-screen heads-up / wake (silent sound by default)
 * Sensitive messages use Android's native VISIBILITY_PRIVATE + redacted publicVersion on lock screen.
 */
class AndroidMessageNotifier(private val context: Context) : MessageAlertDispatcher {
    private val manager: NotificationManager
        get() = context.getSystemService(NotificationManager::class.java)

    fun ensureChannels() {
        val urgent = NotificationChannel(
            CHANNEL_URGENT,
            "强提醒消息（响铃+震动）",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "用于需要立刻关注的通知，默认响铃、震动并配合系统亮屏"
            enableVibration(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }

        val normal = NotificationChannel(
            CHANNEL_NORMAL,
            "普通提醒消息（震动）",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "用于常规通知，默认震动并配合系统亮屏，可在系统设置中自选提示音"
            setSound(null, null)
            enableVibration(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }

        manager.createNotificationChannel(urgent)
        manager.createNotificationChannel(normal)
    }

    override fun notifyBatch(dispatches: List<NotificationDispatch>) {
        if (dispatches.isEmpty()) return
        if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        ensureChannels()
        for (dispatch in dispatches) {
            postSingle(dispatch.message, dispatch.silentAlert)
        }
    }

    override fun cancel(messageId: String) {
        manager.cancel(notificationIdFor(messageId))
    }

    override fun cancelAll() {
        // Cancel only inbox message notifications (leave foreground service ID=2 & recovery ID=3 intact).
        manager.activeNotifications
            .filter { it.id >= NOTIFICATION_ID_BASE }
            .forEach { manager.cancel(it.id) }
    }

    private fun postSingle(message: InboxMessage, silentAlert: Boolean) {
        val channelId = when (message.priority) {
            MessagePriority.URGENT -> CHANNEL_URGENT
            MessagePriority.NORMAL -> CHANNEL_NORMAL
            MessagePriority.SILENT -> return
        }
        val notifId = notificationIdFor(message.id)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            action = MainActivity.ACTION_OPEN_MESSAGE
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
            putExtra(MainActivity.EXTRA_OPEN_MESSAGE_ID, message.id)
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            notifId,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        val preview = message.summary.ifBlank { MessageSummary.fromBody(message.body) }
        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_sync_notification)
            .setSubText(message.channel)
            .setContentTitle(message.title)
            .setContentText(preview)
            .setStyle(NotificationCompat.BigTextStyle().bigText(preview))
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setWhen(message.createdAtMillis)
            .setShowWhen(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setSilent(silentAlert)

        if (message.sensitive) {
            val publicVersion = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_sync_notification)
                .setSubText(message.channel)
                .setContentTitle("收到 1 条私密消息")
                .setContentText("解锁后查看完整内容")
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .build()
            builder
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(publicVersion)
        } else {
            builder.setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        }

        manager.notify(notifId, builder.build())
    }

    companion object {
        const val CHANNEL_URGENT = "xinjia_msg_urgent"
        const val CHANNEL_NORMAL = "xinjia_msg_normal"
        private const val NOTIFICATION_ID_BASE = 10_000
        private const val NOTIFICATION_ID_RANGE = 890_000

        internal fun notificationIdFor(messageId: String): Int {
            val positive = messageId.hashCode() and 0x7fffffff
            return NOTIFICATION_ID_BASE + (positive % NOTIFICATION_ID_RANGE)
        }
    }
}
