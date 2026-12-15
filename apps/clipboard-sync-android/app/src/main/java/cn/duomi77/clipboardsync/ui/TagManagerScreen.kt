package cn.duomi77.clipboardsync.ui

import android.app.Activity
import android.nfc.NfcAdapter
import android.nfc.NfcManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.nfc.NfcTagIo
import cn.duomi77.clipboardsync.nfc.TagPayload

private enum class Awaiting { BIND, OVERWRITE, TEST }

private class TagManagerState {
    var status by mutableStateOf("")
        private set
    var isBound by mutableStateOf(Graph.tagBindings.get() != null)
        private set
    var awaiting by mutableStateOf<Awaiting?>(null)
        private set

    fun idle(text: String) {
        status = text
        awaiting = null
    }

    fun wait(mode: Awaiting, text: String) {
        status = text
        awaiting = mode
    }

    fun updateBound(value: Boolean) {
        isBound = value
    }

    /** Stops reading while a modal question is open (reader mode is keyed on [awaiting]). */
    fun hold(text: String) {
        status = text
        awaiting = null
    }
}

private fun describeInspect(result: NfcTagIo.Inspect, bound: ByteArray?): String = when {
    result is NfcTagIo.Inspect.Ours && bound != null && result.bindingId.contentEquals(bound) -> "识别成功：这是本机绑定的贴纸"
    result is NfcTagIo.Inspect.Ours -> "这是剪贴板同步贴纸，但不属于本机"
    result is NfcTagIo.Inspect.Blank -> "空白贴纸，尚未绑定"
    result is NfcTagIo.Inspect.Other -> "其他内容的贴纸（${result.summary}），不会被使用"
    else -> "无法识别"
}

/**
 * Sticker management. NFC I/O runs synchronously inside the reader callback (its binder thread):
 * the Tag handle is only valid until the callback returns — doing it async yields
 * "Tag is out of date" SecurityException. Only the result is posted to the UI.
 */
@Composable
fun TagManagerScreen() {
    val context = LocalContext.current
    val state = remember { TagManagerState() }
    val adapter = remember { context.getSystemService(NfcManager::class.java)?.defaultAdapter }
    val nfcAvailable = adapter?.isEnabled == true
    val awaiting = state.awaiting
    var pendingOverwrite by remember { mutableStateOf(false) }

    DisposableEffect(awaiting, nfcAvailable) {
        val activity = context as? Activity
        if (awaiting == null || !nfcAvailable || activity == null) return@DisposableEffect onDispose {}
        val callback = NfcAdapter.ReaderCallback { tag ->
            val result = when (awaiting) {
                Awaiting.BIND, Awaiting.OVERWRITE -> {
                    val id = TagPayload.newBindingId()
                    val write = NfcTagIo.write(tag, id, allowOverwrite = awaiting == Awaiting.OVERWRITE)
                    if (write is NfcTagIo.Write.Written) {
                        // Read back through the same handle before it expires.
                        val ok = (NfcTagIo.inspect(tag) as? NfcTagIo.Inspect.Ours)?.bindingId?.contentEquals(id) == true
                        if (ok) Graph.tagBindings.set(id)
                        if (ok) NfcTagIo.Write.Written else NfcTagIo.Write.Failed("写入后核对失败，请贴稳后重试")
                    } else {
                        write
                    }
                }
                Awaiting.TEST -> NfcTagIo.inspect(tag)
            }
            activity.runOnUiThread {
                when (result) {
                    NfcTagIo.Write.Written -> {
                        state.updateBound(true)
                        state.idle("贴纸已绑定并核对，可移开贴纸")
                    }
                    NfcTagIo.Write.NeedsOverwrite -> {
                        state.hold("贴纸已有内容，确认后请再次贴近贴纸完成写入")
                        pendingOverwrite = true
                    }
                    is NfcTagIo.Write.Failed -> state.idle(result.reason)
                    is NfcTagIo.Inspect -> state.idle(describeInspect(result, Graph.tagBindings.get()))
                }
            }
        }
        val flags = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V
        adapter?.enableReaderMode(activity, callback, flags, null)
        onDispose { adapter?.disableReaderMode(activity) }
    }

    Screen {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("贴纸管理", style = MaterialTheme.typography.titleMedium)
            Footnote(if (nfcAvailable) "NFC 可用" else "NFC 不可用，请在系统中开启")
            Footnote(if (state.isBound) "已绑定贴纸" else "未绑定贴纸")
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(
                    onClick = { state.wait(Awaiting.BIND, "请将手机靠近空白 NDEF 贴纸…") },
                    enabled = nfcAvailable,
                ) { Text(if (state.isBound) "重新绑定" else "绑定贴纸") }
                OutlinedButton(
                    onClick = { state.wait(Awaiting.TEST, "请将手机靠近贴纸…") },
                    enabled = nfcAvailable,
                ) { Text("测试识别") }
            }
            OutlinedButton(
                onClick = {
                    Graph.tagBindings.clear()
                    state.updateBound(false)
                    state.idle("已解绑：本机忘记贴纸，贴纸内容未改动")
                },
                enabled = state.isBound,
            ) { Text("解绑") }
            Footnote("测试识别只读取标签，不读剪贴板、不发送。绑定会写入一条自定义 MIME 记录，不会锁定贴纸。")
            if (state.status.isNotEmpty()) StatusLine(Status(running = state.awaiting != null, text = state.status, ok = true))
        }
    }

    if (pendingOverwrite) {
        AlertDialog(
            onDismissRequest = { pendingOverwrite = false; state.idle("已取消，贴纸未改动") },
            title = { Text("贴纸已有内容") },
            text = { Text("贴纸上已有其他记录，绑定将覆盖它。继续后请再次贴近贴纸完成写入。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingOverwrite = false
                    state.wait(Awaiting.OVERWRITE, "请再次贴近贴纸以覆盖写入…")
                }) { Text("覆盖并绑定") }
            },
            dismissButton = { TextButton(onClick = { pendingOverwrite = false; state.idle("已取消，贴纸未改动") }) { Text("取消") } },
        )
    }
}
