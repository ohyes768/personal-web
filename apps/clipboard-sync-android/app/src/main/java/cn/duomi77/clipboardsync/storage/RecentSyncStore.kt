package cn.duomi77.clipboardsync.storage

import android.content.Context
import android.content.SharedPreferences
import cn.duomi77.clipboardsync.sync.RecentSyncRecord
import cn.duomi77.clipboardsync.sync.RecentSyncStore
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** Persists only [RecentSyncRecord] fields (time, direction, status, keys); never clipboard text. */
class SharedPrefsRecentSyncStore(
    context: Context,
    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
) : RecentSyncStore {
    private val json = Json { ignoreUnknownKeys = true }

    override fun load(): List<RecentSyncRecord> {
        val raw = prefs.getString(KEY_RECORDS, null) ?: return emptyList()
        return json.decodeFromString(raw)
    }

    override fun save(records: List<RecentSyncRecord>) {
        prefs.edit().putString(KEY_RECORDS, json.encodeToString(records)).apply()
    }

    companion object {
        const val PREFS_NAME = "recent_sync"
        private const val KEY_RECORDS = "records"
    }
}
