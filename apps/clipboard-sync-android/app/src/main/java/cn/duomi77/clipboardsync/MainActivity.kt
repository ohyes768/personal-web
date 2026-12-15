package cn.duomi77.clipboardsync

import android.content.Intent
import android.nfc.NfcAdapter
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import cn.duomi77.clipboardsync.background.ReceiveService
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.nfc.NfcSendActivity
import cn.duomi77.clipboardsync.nfc.NfcTagIo
import cn.duomi77.clipboardsync.sync.TriggerMerger
import cn.duomi77.clipboardsync.ui.DiagnosticsScreen
import cn.duomi77.clipboardsync.ui.HomeScreen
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

    override fun onResume() {
        super.onResume()
        // A sticker launch must capture the outbound clipboard before catch-up can overwrite it.
        if (!intent.hasExtra(NfcAdapter.EXTRA_TAG) && !intent.hasExtra(NfcAdapter.EXTRA_NDEF_MESSAGES)) {
            ReceiveService.resumeIfNeeded(this)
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

private enum class Page { HOME, TAG, SETTINGS, DIAG }

@Composable
private fun AppScaffold() {
    var page by rememberSaveable { mutableStateOf(Page.HOME) }
    BackHandler(enabled = page != Page.HOME) { page = Page.HOME }
    Scaffold { inner ->
        Column(Modifier.padding(inner)) {
            if (page != Page.HOME) {
                TextButton(onClick = { page = Page.HOME }) { Text("返回首页") }
            }
            when (page) {
                Page.HOME -> HomeScreen(
                    onSettings = { page = Page.SETTINGS },
                    onTags = { page = Page.TAG },
                    onDiagnostics = { page = Page.DIAG },
                )
                Page.TAG -> TagManagerScreen()
                Page.SETTINGS -> SettingsScreen()
                Page.DIAG -> DiagnosticsScreen()
            }
        }
    }
}

@Composable
private fun ClipboardSyncTheme(content: @Composable () -> Unit) {
    androidx.compose.material3.MaterialTheme(colorScheme = androidx.compose.material3.lightColorScheme(), content = content)
}
