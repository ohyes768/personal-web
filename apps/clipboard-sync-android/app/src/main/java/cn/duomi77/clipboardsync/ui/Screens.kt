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
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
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
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.storage.Settings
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
fun SendScreen(vm: SendViewModel = viewModel()) {
    val status by vm.status.collectAsState()
    var draft by remember { mutableStateOf("") }
    Screen {
        Text("发送到电脑", style = MaterialTheme.typography.titleLarge)
        OutlinedTextField(
            value = draft,
            onValueChange = { draft = it },
            label = { Text("或手动输入要发送的文本") },
            modifier = Modifier.fillMaxWidth(),
            minLines = 3,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(onClick = vm::sendClipboard, enabled = !status.running) { Text("发送剪贴板内容") }
            OutlinedButton(onClick = { vm.send(draft) }, enabled = !status.running && draft.isNotEmpty()) { Text("发送输入内容") }
        }
        StatusLine(status)
        Footnote("剪贴板内容只在发送瞬间读取一次，不会被保存。")
    }
}

@Composable
fun ReceiveScreen(vm: ReceiveViewModel = viewModel()) {
    val status by vm.status.collectAsState()
    Screen {
        Text("从电脑接收", style = MaterialTheme.typography.titleLarge)
        Button(onClick = vm::receive, enabled = !status.running) { Text("拉取最新消息") }
        StatusLine(status)
        Footnote("流程：拉取 → 校验来源与有效期 → 写入剪贴板（标记为敏感） → ACK。")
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
        Text("ntfy（M3 自动接收时使用，可暂时留空）", style = MaterialTheme.typography.titleSmall)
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
fun DiagnosticsScreen(vm: SettingsViewModel = viewModel()) {
    val entries by DiagLog.entries.collectAsState()
    val time = remember { DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault()) }
    Screen(padding = false) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Text("诊断", style = MaterialTheme.typography.titleLarge)
                Text("版本 ${SettingsViewModel.version}", style = MaterialTheme.typography.bodySmall)
            }
            OutlinedButton(onClick = DiagLog::clear) { Text("清空") }
        }
        if (entries.isEmpty()) {
            Text("暂无记录", modifier = Modifier.padding(horizontal = 20.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            LazyColumn(modifier = Modifier.fillMaxSize()) {
                items(entries) { e ->
                    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp)) {
                        Text("${time.format(e.at)}  ${e.stage}", style = MaterialTheme.typography.labelMedium)
                        Text(e.detail, style = MaterialTheme.typography.bodySmall)
                    }
                }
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
