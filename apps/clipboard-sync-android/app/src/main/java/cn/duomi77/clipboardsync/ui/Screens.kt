package cn.duomi77.clipboardsync.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.storage.Settings
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
fun StatusLine(status: Status) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        if (status.running) {
            CircularProgressIndicator(modifier = Modifier.height(18.dp).padding(end = 12.dp))
        }
        Text(
            text = status.text.orEmpty(),
            color = when (status.ok) {
                true -> MaterialTheme.colorScheme.primary
                false -> MaterialTheme.colorScheme.error
                null -> MaterialTheme.colorScheme.onSurfaceVariant
            },
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

@Composable
fun HomeScreen(
    onSettings: () -> Unit,
    onTags: () -> Unit,
    onDiagnostics: () -> Unit,
    vm: ReceiveViewModel = viewModel(),
) {
    val bound = remember { Graph.tagBindings.get() != null }
    val autoReceive by vm.autoReceive.collectAsState()
    val serviceStatus by vm.serviceStatus.collectAsState()
    val permission = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { granted -> vm.setAutoReceive(granted) }
    Screen(scroll = true) {
        Text("剪贴板同步", style = MaterialTheme.typography.titleLarge)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("自动接收")
                Text(
                    text = when (val s = serviceStatus) {
                        ReceiveStatus.Stopped -> if (autoReceive) "已停止" else "未开启"
                        ReceiveStatus.Connecting -> "正在连接…"
                        is ReceiveStatus.Connected -> "已连接"
                        is ReceiveStatus.Reconnecting -> "连接断开，${s.delayMs / 1000} 秒后重连"
                        is ReceiveStatus.Failed -> "失败：${s.reason}"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (serviceStatus is ReceiveStatus.Failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            androidx.compose.material3.Switch(
                checked = autoReceive,
                onCheckedChange = { on ->
                    if (on && android.os.Build.VERSION.SDK_INT >= 33) {
                        permission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                    } else {
                        vm.setAutoReceive(on)
                    }
                },
            )
        }
        HorizontalDivider(modifier = Modifier.padding(vertical = 8.dp))
        TextButton(onClick = onTags, modifier = Modifier.fillMaxWidth()) {
            Text("NFC 贴纸", Modifier.weight(1f))
            Text(if (bound) "已绑定" else "未绑定")
        }
        TextButton(onClick = onSettings, modifier = Modifier.fillMaxWidth()) {
            Text("设置", Modifier.fillMaxWidth())
        }
        TextButton(onClick = onDiagnostics, modifier = Modifier.fillMaxWidth()) {
            Text("诊断", Modifier.fillMaxWidth())
        }
    }
}

@Composable
fun SettingsScreen(vm: SettingsViewModel = viewModel()) {
    val status by vm.status.collectAsState()
    var url by remember { mutableStateOf(vm.initial.serverUrl) }
    var token by remember { mutableStateOf(vm.initial.phoneToken) }
    var ntfyUrl by remember { mutableStateOf(vm.initial.ntfyUrl) }
    var ntfyTopic by remember { mutableStateOf(vm.initial.ntfyTopic) }
    var ntfyToken by remember { mutableStateOf(vm.initial.ntfyToken) }
    val current = Settings(url, token, ntfyUrl, ntfyTopic, ntfyToken)
    Screen(scroll = true) {
        Text("设置", style = MaterialTheme.typography.titleLarge)
        OutlinedTextField(url, { url = it }, label = { Text("服务器地址（https://…）") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
        SecretField(token, { token = it }, "手机令牌")
        HorizontalDivider(modifier = Modifier.padding(vertical = 8.dp))
        Text("自动接收配置（可选）", style = MaterialTheme.typography.titleSmall)
        OutlinedTextField(ntfyUrl, { ntfyUrl = it }, label = { Text("ntfy 地址") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
        OutlinedTextField(ntfyTopic, { ntfyTopic = it }, label = { Text("ntfy 主题") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
        SecretField(ntfyToken, { ntfyToken = it }, "ntfy 订阅令牌")
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(onClick = { vm.save(current) }, enabled = !status.running) { Text("保存") }
            OutlinedButton(onClick = { vm.testConnection(current) }, enabled = !status.running) { Text("测试连接") }
        }
        StatusLine(status)
        Footnote("令牌使用 Android Keystore 加密保存，不参与备份与设备迁移。")
    }
}

@Composable
private fun SecretField(value: String, onChange: (String) -> Unit, label: String) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        modifier = Modifier.fillMaxWidth(),
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        visualTransformation = PasswordVisualTransformation(),
    )
}

@Composable
fun DiagnosticsScreen(
    sender: SendViewModel = viewModel(),
    receiver: ReceiveViewModel = viewModel(),
) {
    val send by sender.status.collectAsState()
    val receive by receiver.status.collectAsState()
    val idle = !send.running && !receive.running
    val entries by DiagLog.entries.collectAsState()
    val time = remember { DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault()) }
    LazyColumn(modifier = Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("诊断", style = MaterialTheme.typography.titleLarge)
                Footnote("版本 ${SettingsViewModel.version}")
                Text("手动收发", style = MaterialTheme.typography.titleMedium)
                Footnote("发送会上传当前剪贴板内容，接收会用电脑发来的新内容覆盖手机剪贴板。")
                OutlinedButton(onClick = sender::sendClipboard, enabled = idle, modifier = Modifier.fillMaxWidth()) {
                    Text("发送剪贴板到电脑")
                }
                if (send.running || send.text != null) StatusLine(send)
                OutlinedButton(onClick = receiver::receive, enabled = idle, modifier = Modifier.fillMaxWidth()) {
                    Text("从电脑接收最新消息")
                }
                if (receive.running || receive.text != null) StatusLine(receive)
                HorizontalDivider()
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("诊断日志", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = DiagLog::clear) { Text("清空日志") }
                }
                if (entries.isEmpty()) Footnote("暂无记录")
            }
        }
        items(entries) { e ->
            Column(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                Text("${time.format(e.at)}  ${e.stage}", style = MaterialTheme.typography.labelMedium)
                Text(e.detail, style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

@Composable
internal fun Footnote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun Screen(scroll: Boolean = false, padding: Boolean = true, content: @Composable ColumnScope.() -> Unit) {
    val modifier = if (scroll) Modifier.fillMaxSize().verticalScroll(rememberScrollState()) else Modifier.fillMaxSize()
    Column(
        modifier = modifier.then(if (padding) Modifier.padding(20.dp) else Modifier),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) { content() }
}
