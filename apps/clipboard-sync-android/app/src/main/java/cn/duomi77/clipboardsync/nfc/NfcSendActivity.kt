package cn.duomi77.clipboardsync.nfc

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.nfc.NfcAdapter
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import cn.duomi77.clipboardsync.BuildConfig
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.R

/**
 * Lightweight send page launched by the bound NDEF sticker (ACTION_NDEF_DISCOVERED).
 * Reads the clipboard once after the window has focus, uploads, and returns to the previous app.
 */
class NfcSendActivity : ComponentActivity() {
    private val vm: NfcSendViewModel by viewModels()

    companion object {
        /**
         * Set only by our own MainActivity when its foreground reader mode has already verified the
         * sticker (HyperOS opens the launcher app for an AAR tag instead of dispatching the
         * NDEF intent). In release builds other apps cannot start this activity at all.
         */
        const val EXTRA_VERIFIED = "cn.duomi77.clipboardsync.extra.VERIFIED"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        attachProbes()
        handle(intent)
        setContent {
            MaterialTheme(colorScheme = androidx.compose.material3.lightColorScheme()) {
                val phase by vm.phase.collectAsState()
                LaunchedEffect(phase) { if (phase is SendPhase.Dismissed) finish() }
                Surface(Modifier.fillMaxSize()) { SendPage(phase) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
    }

    override fun onDestroy() {
        if (vm.hasWindowFocus != null) vm.hasWindowFocus = null
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        attachProbes()
    }

    private fun attachProbes() {
        val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
        vm.hasWindowFocus = { hasWindowFocus() && !isFinishing }
        vm.isKeyguardLocked = { keyguard.isKeyguardLocked }
    }

    private fun handle(intent: Intent) {
        val records = NfcIntents.mimeRecords(intent)
        // adb-simulated launches carry no NdefMessage: debug builds treat that as a test trigger.
        val verified = intent.getBooleanExtra(EXTRA_VERIFIED, false)
        val testMode = TagVerifier.isSimulation(
            BuildConfig.DEBUG, verified,
            intent.hasExtra(NfcAdapter.EXTRA_TAG) || intent.hasExtra(NfcAdapter.EXTRA_NDEF_MESSAGES),
        )
        val check = when {
            verified -> TagCheck.MATCH
            testMode -> TagCheck.MATCH
            else -> TagVerifier.check(records, Graph.tagBindings.get())
        }
        vm.onLaunch(check, testMode)
    }
}

@Composable
private fun SendPage(phase: SendPhase) {
    val testMode = when (phase) {
        is SendPhase.Preparing -> phase.testMode
        is SendPhase.Finished -> phase.testMode
        is SendPhase.Sending -> false
        else -> false
    }
    val line = when (phase) {
        SendPhase.Idle, is SendPhase.Preparing -> "正在准备…"
        SendPhase.WaitingFocus -> "等待屏幕就绪…"
        is SendPhase.Sending -> if (phase.attempt == 0) "正在发送…" else "正在重试…"
        is SendPhase.Finished -> phase.text
        SendPhase.Dismissed -> ""
    }
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(stringResource(R.string.nfc_send_title), style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(24.dp))
        if (phase !is SendPhase.Finished) {
            CircularProgressIndicator()
            Spacer(Modifier.height(16.dp))
        }
        Text(
            line,
            textAlign = TextAlign.Center,
            color = if (phase is SendPhase.Finished && !phase.ok) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
        )
        if (testMode) {
            Spacer(Modifier.height(24.dp))
            Text(
                "模拟触发",
                color = MaterialTheme.colorScheme.onPrimary,
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.primary).padding(8.dp),
                textAlign = TextAlign.Center,
            )
        }
    }
}
