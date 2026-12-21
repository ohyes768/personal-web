package cn.duomi77.clipboardsync

import android.app.Application
import android.content.Context
import cn.duomi77.clipboardsync.clipboard.AndroidClipboard
import cn.duomi77.clipboardsync.clipboard.ClipboardGate
import cn.duomi77.clipboardsync.clipboard.ClipboardReaderWriter
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.nfc.TagBindingStore
import cn.duomi77.clipboardsync.network.ClipboardApi
import cn.duomi77.clipboardsync.network.HttpClients
import cn.duomi77.clipboardsync.sync.RecentSync
import cn.duomi77.clipboardsync.sync.TriggerMerger
import cn.duomi77.clipboardsync.storage.KeystoreCredentialStore
import cn.duomi77.clipboardsync.storage.SharedPrefsRecentSyncStore
import cn.duomi77.clipboardsync.storage.Settings
import cn.duomi77.clipboardsync.storage.CredentialStore

class ClipboardSyncApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Graph.init(this)
    }
}

object Graph {
    lateinit var appContext: Context
        private set
    lateinit var store: CredentialStore
        private set
    lateinit var clipboard: ClipboardReaderWriter
        private set
    lateinit var tagBindings: TagBindingStore
        private set
    lateinit var recentSync: RecentSync
        private set
    val gate = ClipboardGate()
    val merger = TriggerMerger()

    fun init(context: Context) {
        val appContext = context.applicationContext
        this.appContext = appContext
        store = KeystoreCredentialStore(appContext)
        clipboard = AndroidClipboard(appContext)
        tagBindings = TagBindingStore(appContext)
        recentSync = RecentSync(SharedPrefsRecentSyncStore(appContext))
    }

    fun settings(): Settings = store.load()

    /** Returns null when credentials are incomplete or the server URL is not usable. */
    fun api(settings: Settings = settings()): ClipboardApi? {
        if (!settings.isComplete) return null
        return try {
            ClipboardApi(HttpClients.create(), settings.serverUrl, settings.phoneToken, allowCleartext = BuildConfig.DEBUG)
        } catch (e: IllegalArgumentException) {
            DiagLog.log("api", "invalid server url")
            null
        }
    }
}
