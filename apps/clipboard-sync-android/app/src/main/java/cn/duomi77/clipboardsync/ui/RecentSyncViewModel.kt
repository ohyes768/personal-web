package cn.duomi77.clipboardsync.ui

import androidx.lifecycle.ViewModel
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.sync.RecentSyncRecord
import kotlinx.coroutines.flow.StateFlow

class RecentSyncViewModel : ViewModel() {
    val records: StateFlow<List<RecentSyncRecord>> = Graph.recentSync.records

    fun preview(key: String): String? = Graph.recentSync.preview(key)

    fun clear() = Graph.recentSync.clear()
}
