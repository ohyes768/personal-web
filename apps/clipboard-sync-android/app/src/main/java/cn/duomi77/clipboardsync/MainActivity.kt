package cn.duomi77.clipboardsync

import android.os.Bundle
import android.content.Intent
import android.nfc.NfcAdapter
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Nfc
import androidx.compose.material.icons.outlined.Send
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import cn.duomi77.clipboardsync.nfc.NfcSendActivity
import cn.duomi77.clipboardsync.nfc.NfcTagIo
import cn.duomi77.clipboardsync.sync.TriggerMerger
import cn.duomi77.clipboardsync.ui.DiagnosticsScreen
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.ui.ReceiveScreen
import cn.duomi77.clipboardsync.ui.SendScreen
import cn.duomi77.clipboardsync.ui.SettingsScreen
import cn.duomi77.clipboardsync.ui.TagManagerScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleLaunch(intent, restored = savedInstanceState != null)
        setContent {
            ClipboardSyncTheme { AppScaffold() }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunch(intent, restored = false)
    }

    /**
     * HyperOS answers an AAR tag by starting the launcher intent (never the NDEF intent). Record
     * what arrived and, if the system attached the tag / NDEF messages, run the send directly.
     */
    private fun handleLaunch(intent: Intent, restored: Boolean) {
        val extras = intent.extras?.keySet()?.sorted()?.joinToString(",") ?: ""
        DiagLog.log("main_launch", "action=${intent.action} type=${intent.type} extras=[$extras] restored=$restored")
        if (restored) return
        val records = cn.duomi77.clipboardsync.nfc.NfcIntents.mimeRecords(intent)
        val tag = intent.getParcelableExtra(NfcAdapter.EXTRA_TAG, android.nfc.Tag::class.java)
        if (records.isEmpty() && tag == null) return // a plain app launch from the user
        Thread {
        val check = when {
            records.isNotEmpty() -> cn.duomi77.clipboardsync.nfc.TagVerifier.check(records, Graph.tagBindings.get())
            tag != null -> when (val r = NfcTagIo.inspect(tag)) {
                is NfcTagIo.Inspect.Ours ->
                    if (Graph.tagBindings.get()?.contentEquals(r.bindingId) == true) cn.duomi77.clipboardsync.nfc.TagCheck.MATCH
                    else cn.duomi77.clipboardsync.nfc.TagCheck.MISMATCH
                is NfcTagIo.Inspect.Other -> cn.duomi77.clipboardsync.nfc.TagCheck.NOT_OURS
                NfcTagIo.Inspect.Blank -> cn.duomi77.clipboardsync.nfc.TagCheck.NOT_OURS
            }
            else -> null
        }
        DiagLog.log("main_launch", "nfc launch check=$check")
        if (check == cn.duomi77.clipboardsync.nfc.TagCheck.MATCH) {
            // HyperOS re-dispatches the same sticker on every physical re-touch: one send per window.
            val now = System.currentTimeMillis()
            if (now - lastNfcLaunchAt >= TriggerMerger.WINDOW_MS) {
                lastNfcLaunchAt = now
                runOnUiThread {
                    startActivity(
                        Intent(this, NfcSendActivity::class.java)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            .putExtra(NfcSendActivity.EXTRA_VERIFIED, true),
                    )
                }
            } else {
                DiagLog.log("main_launch", "merged repeat nfc launch")
            }
        }
        }.start()
    }
}

@Volatile private var lastNfcLaunchAt = 0L

private enum class Tab(val label: String, val icon: ImageVector) {
    SEND("发送", Icons.Outlined.Send),
    RECEIVE("接收", Icons.Outlined.ContentPaste),
    TAG("贴纸", Icons.Outlined.Nfc),
    SETTINGS("设置", Icons.Outlined.Settings),
    DIAG("诊断", Icons.Outlined.Info),
}

@Composable
private fun AppScaffold() {
    var tab by rememberSaveable { mutableStateOf(Tab.SEND) }
    Scaffold(
        bottomBar = {
            NavigationBar {
                Tab.entries.forEach { t ->
                    NavigationBarItem(
                        selected = tab == t,
                        onClick = { tab = t },
                        icon = { Icon(t.icon, contentDescription = t.label) },
                        label = { Text(t.label) },
                    )
                }
            }
        },
    ) { inner ->
        androidx.compose.foundation.layout.Box(Modifier.padding(inner)) {
            when (tab) {
                Tab.SEND -> SendScreen()
                Tab.RECEIVE -> ReceiveScreen()
                Tab.TAG -> TagManagerScreen()
                Tab.SETTINGS -> SettingsScreen()
                Tab.DIAG -> DiagnosticsScreen()
            }
        }
    }
}

@Composable
private fun ClipboardSyncTheme(content: @Composable () -> Unit) {
    androidx.compose.material3.MaterialTheme(colorScheme = androidx.compose.material3.lightColorScheme(), content = content)
}
