package cn.duomi77.clipboardsync.clipboard

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle

/** Abstraction over the system clipboard so receive logic can be unit tested on the JVM. */
interface ClipboardReaderWriter {
    /** Current primary clip as plain text, or null when empty / non-text / unreadable. */
    fun readText(): String?

    /** Writes [text] marked as sensitive so launchers do not preview it. */
    fun writeText(text: String)
}

class AndroidClipboard(private val context: Context) : ClipboardReaderWriter {
    private val manager = context.getSystemService(ClipboardManager::class.java)

    override fun readText(): String? {
        val clip = runCatching { manager.primaryClip }.getOrNull() ?: return null
        if (clip.itemCount == 0) return null
        return runCatching { clip.getItemAt(0).coerceToText(context)?.toString() }.getOrNull()
    }

    override fun writeText(text: String) {
        val clip = ClipData.newPlainText("clipboard-sync", text)
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
        manager.setPrimaryClip(clip)
    }
}
