package cn.duomi77.clipboardsync.nfc

import android.content.Context
import android.content.SharedPreferences

/** The random binding id of this installation's sticker. Not a secret; never logged. */
class TagBindingStore(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("nfc_binding", Context.MODE_PRIVATE)

    fun get(): ByteArray? = prefs.getString(KEY, null)?.let(TagPayload::fromHex)

    fun set(id: ByteArray) {
        prefs.edit().putString(KEY, TagPayload.toHex(id)).apply()
    }

    fun clear() {
        prefs.edit().remove(KEY).apply()
    }

    private companion object {
        const val KEY = "binding_id"
    }
}
