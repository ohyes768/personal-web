package cn.duomi77.clipboardsync.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings as AndroidSettings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import cn.duomi77.clipboardsync.BuildConfig
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.background.NtfyNotificationListener
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.messages.AndroidMessageNotifier
import cn.duomi77.clipboardsync.storage.Settings
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import cn.duomi77.clipboardsync.sync.RecentSyncRecord
import cn.duomi77.clipboardsync.sync.SyncDirection
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
fun StatusLine(status: Status) {
    val palette = XinjiaThemeTokens.palette
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        if (status.running) {
            CircularProgressIndicator(modifier = Modifier.height(18.dp).padding(end = 12.dp))
        }
        Text(
            text = status.text.orEmpty(),
            color = when (status.ok) {
                true -> palette.jade
                false -> palette.vermilion
                null -> palette.inkSecondary
            },
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

@Composable
fun PaperCard(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.line),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 15.dp, vertical = 13.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            content = content,
        )
    }
}

/**
 * Minimalist Clipboard tab: independent clipboard write toggle, recent 5 sync records, NFC tag entry.
 */
@Composable
fun ClipboardTabScreen(
    onTags: () -> Unit,
    vm: ReceiveViewModel = viewModel(),
    recent: RecentSyncViewModel = viewModel(),
) {
    val palette = XinjiaThemeTokens.palette
    var bound by remember { mutableStateOf(Graph.tagBindings.get() != null) }
    val clipboardAutoWrite by vm.clipboardAutoWrite.collectAsState()
    val recentRecords by recent.records.collectAsState()

    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        bound = Graph.tagBindings.get() != null
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PaperCard {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier.weight(1f).padding(end = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = "自动写入剪贴板",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                    )
                    Text(
                        text = "电脑发送时自动写入手机剪贴板。关闭后不影响接收「消息」推送。",
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.inkSecondary,
                    )
                }
                Switch(
                    checked = clipboardAutoWrite,
                    onCheckedChange = vm::setClipboardAutoWrite,
                )
            }
        }

        PaperCard {
            RecentSyncSection(
                records = recentRecords,
                previewOf = recent::preview,
                onClear = recent::clear,
            )
        }

        Surface(
            shape = RoundedCornerShape(14.dp),
            color = palette.surface,
            border = BorderStroke(1.dp, palette.line),
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .clickable(onClick = onTags),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 15.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "NFC 贴纸",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = if (bound) "已绑定" else "未绑定",
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.SemiBold,
                    color = if (bound) palette.jade else palette.inkTertiary,
                )
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = null,
                    tint = palette.inkTertiary,
                )
            }
        }

        Text(
            text = "手动收发与连接日志位于右上角「设置 → 诊断」",
            style = MaterialTheme.typography.bodySmall,
            color = palette.inkTertiary,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
        )
    }
}

@Composable
private fun RecentSyncSection(
    records: List<RecentSyncRecord>,
    previewOf: (String) -> String?,
    onClear: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val visible = records.take(5)
    val latestRecord = visible.maxByOrNull { it.seq }
    val latestSeq = latestRecord?.seq
    var expandedKey by remember { mutableStateOf<String?>(null) }
    val lifecycleOwner = LocalLifecycleOwner.current
    var isForeground by remember(lifecycleOwner) {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
    }
    var nowMillis by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val zoneId = remember { ZoneId.systemDefault() }

    LifecycleEventEffect(Lifecycle.Event.ON_START) {
        nowMillis = System.currentTimeMillis()
        isForeground = true
    }

    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        expandedKey = null
        isForeground = false
    }

    LaunchedEffect(isForeground, latestRecord?.key, latestRecord?.atMillis) {
        if (!isForeground || latestRecord == null) return@LaunchedEffect
        val current = System.currentTimeMillis()
        nowMillis = current
        val remainingMs = justNowRemainingMs(latestRecord.atMillis, current)
        if (remainingMs > 0L) {
            delay(remainingMs)
            nowMillis = System.currentTimeMillis()
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "最近同步",
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
            )
            TextButton(
                onClick = {
                    expandedKey = null
                    onClear()
                },
                enabled = visible.isNotEmpty(),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
            ) {
                Text("清空", style = MaterialTheme.typography.labelMedium)
            }
        }
        if (visible.isEmpty()) {
            Footnote("暂无同步记录")
        } else {
            visible.forEachIndexed { index, record ->
                if (index > 0) HorizontalDivider(color = palette.line)
                val expanded = expandedKey == record.key
                val timeText = formatRecentSyncTime(
                    atMillis = record.atMillis,
                    isLatest = record.seq == latestSeq,
                    nowMillis = nowMillis,
                    zoneId = zoneId,
                )
                val directionText = when (record.direction) {
                    SyncDirection.TO_PHONE -> "电脑 → 手机"
                    SyncDirection.TO_PC -> "手机 → 电脑"
                }
                val statusText = if (record.reason.isNullOrEmpty()) {
                    record.status.label
                } else {
                    "${record.status.label}（${record.reason}）"
                }
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(
                            if (record.hasPreview) {
                                Modifier.clickable { expandedKey = if (expanded) null else record.key }
                            } else {
                                Modifier
                            },
                        )
                        .padding(vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "$timeText · $directionText · $statusText",
                        style = MaterialTheme.typography.bodyMedium,
                        color = palette.ink,
                    )
                    if (expanded && record.hasPreview) {
                        Footnote(previewOf(record.key) ?: "预览已失效")
                    }
                }
            }
        }
    }
}

@Composable
fun SettingsScreen(
    onDiagnostics: () -> Unit,
    vm: SettingsViewModel = viewModel(),
    receiveVm: ReceiveViewModel = viewModel(),
) {
    val palette = XinjiaThemeTokens.palette
    val status by vm.status.collectAsState()
    val autoReceive by receiveVm.autoReceive.collectAsState()
    val serviceStatus by receiveVm.serviceStatus.collectAsState()
    var url by remember { mutableStateOf(vm.initial.serverUrl) }
    var token by remember { mutableStateOf(vm.initial.phoneToken) }
    var ntfyUrl by remember { mutableStateOf(vm.initial.ntfyUrl) }
    var ntfyTopic by remember { mutableStateOf(vm.initial.ntfyTopic) }
    var notifyTopic by remember { mutableStateOf(vm.initial.notifyTopic) }
    var ntfyToken by remember { mutableStateOf(vm.initial.ntfyToken) }
    val current = Settings(url, token, ntfyUrl, ntfyTopic, ntfyToken, notifyTopic)

    val notifPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted -> receiveVm.setAutoReceive(granted) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PaperCard {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f).padding(end = 12.dp)) {
                    Text(
                        text = "后台常驻通道",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                    )
                    Text(
                        text = when (val s = serviceStatus) {
                            ReceiveStatus.Stopped -> if (autoReceive) "已停止" else "未开启"
                            ReceiveStatus.Connecting -> "正在连接…"
                            is ReceiveStatus.Connected -> "已连接（消息与剪贴板共用）"
                            is ReceiveStatus.Reconnecting -> "连接断开，${s.delayMs / 1000} 秒后重连"
                            is ReceiveStatus.Failed -> "失败：${s.reason}"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (serviceStatus is ReceiveStatus.Failed) palette.vermilion else palette.inkSecondary,
                    )
                }
                Switch(
                    checked = autoReceive,
                    onCheckedChange = { on ->
                        if (on && Build.VERSION.SDK_INT >= 33) {
                            notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            receiveVm.setAutoReceive(on)
                        }
                    },
                )
            }
        }

        PaperCard {
            Text(
                text = "服务与推送配置",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
            )
            OutlinedTextField(
                value = url,
                onValueChange = { url = it },
                label = { Text("服务器地址（https://…）") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
            SecretField(token, { token = it }, "手机令牌")
            HorizontalDivider(color = palette.line, modifier = Modifier.padding(vertical = 4.dp))
            Text("ntfy 长连接参数", style = MaterialTheme.typography.labelLarge, color = palette.inkSecondary)
            OutlinedTextField(
                value = ntfyUrl,
                onValueChange = { ntfyUrl = it },
                label = { Text("ntfy 地址") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
            OutlinedTextField(
                value = ntfyTopic,
                onValueChange = { ntfyTopic = it },
                label = { Text("剪贴板主题") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
            OutlinedTextField(
                value = notifyTopic,
                onValueChange = { notifyTopic = it },
                label = { Text("消息通知主题（可选）") },
                placeholder = { Text("留空则仅启用剪贴板同步") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
            SecretField(ntfyToken, { ntfyToken = it }, "ntfy 订阅令牌")
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 4.dp)) {
                Button(onClick = { vm.save(current) }, enabled = !status.running) { Text("保存") }
                OutlinedButton(onClick = { vm.testConnection(current) }, enabled = !status.running) { Text("测试连接") }
            }
            if (status.running || status.text != null) StatusLine(status)
            Footnote("令牌使用 Android Keystore 加密保存，不参与备份与设备迁移。")
        }

        HyperOsHealthCard(autoReceive = autoReceive)

        Surface(
            shape = RoundedCornerShape(14.dp),
            color = palette.surface,
            border = BorderStroke(1.dp, palette.line),
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .clickable(onClick = onDiagnostics),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 15.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(
                        text = "诊断与手动收发",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.ink,
                    )
                    Footnote("手动发/收剪贴板、查看最近 100 条状态日志")
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = null,
                    tint = palette.inkTertiary,
                )
            }
        }
    }
}

@Composable
private fun HyperOsHealthCard(autoReceive: Boolean) {
    val palette = XinjiaThemeTokens.palette
    val context = LocalContext.current
    var notifGranted by remember { mutableStateOf(hasPostNotificationPermission(context)) }
    var ignoringBattery by remember { mutableStateOf(isIgnoringBatteryOptimizations(context)) }
    val listenerConnected by NtfyNotificationListener.connected.collectAsState()
    var listenerGranted by remember { mutableStateOf(NtfyNotificationListener.hasAccess(context)) }
    var openError by remember { mutableStateOf<String?>(null) }

    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        notifGranted = hasPostNotificationPermission(context)
        ignoringBattery = isIgnoringBatteryOptimizations(context)
        listenerGranted = NtfyNotificationListener.hasAccess(context)
    }

    PaperCard {
        Text(
            text = "提醒与后台保活自检",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = palette.ink,
        )
        CheckRow(
            title = "系统通知权限",
            status = if (notifGranted) "已允许" else "未允许",
            ok = notifGranted,
            onClick = {
                openSettingsIntent(
                    context = context,
                    intent = Intent(AndroidSettings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(
                        AndroidSettings.EXTRA_APP_PACKAGE,
                        context.packageName,
                    ),
                    onFail = { openError = "请在系统「应用管理 → 信夹 → 通知管理」中开启通知权限。" },
                )
            },
        )
        HorizontalDivider(color = palette.line)
        CheckRow(
            title = "锁屏通知与亮屏提醒",
            status = "前往核对",
            ok = null,
            onClick = {
                openSettingsIntent(
                    context = context,
                    intent = Intent(AndroidSettings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                        .putExtra(AndroidSettings.EXTRA_APP_PACKAGE, context.packageName)
                        .putExtra(AndroidSettings.EXTRA_CHANNEL_ID, AndroidMessageNotifier.CHANNEL_URGENT),
                    onFail = { openError = "请在系统通知管理中为「信夹」开启锁屏通知与来通知亮屏。" },
                )
            },
        )
        HorizontalDivider(color = palette.line)
        CheckRow(
            title = "省电策略（HyperOS 无限制）",
            status = if (ignoringBattery) "已豁免" else "建议无限制",
            ok = ignoringBattery,
            onClick = {
                openSettingsIntent(
                    context = context,
                    intent = Intent(
                        AndroidSettings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", context.packageName, null),
                    ),
                    onFail = { openError = "请在系统「应用管理 → 信夹 → 省电策略」选择「无限制」并开启自启动。" },
                )
            },
        )
        HorizontalDivider(color = palette.line)
        val listenerStatus = when {
            !listenerGranted -> "未授权"
            !listenerConnected -> "已授权，未连接"
            !autoReceive -> "已连接（后台通道已关）"
            else -> "已连接"
        }
        CheckRow(
            title = "ntfy 通知补收（可选）",
            status = listenerStatus,
            ok = if (listenerGranted && listenerConnected) true else null,
            onClick = {
                openSettingsIntent(
                    context = context,
                    intent = Intent(AndroidSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS),
                    onFail = { openError = "请在系统设置中搜索「通知使用权」，选择「信夹」。" },
                )
            },
        )
        Footnote(
            openError ?: "HyperOS 息屏必达建议：省电策略选「无限制」+ 允许自启动 + 通知管理开启锁屏通知与亮屏提醒。ntfy 补收仅触发补查，不读取其他应用通知正文。",
        )
    }
}

@Composable
private fun CheckRow(
    title: String,
    status: String,
    ok: Boolean?,
    onClick: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.bodyMedium,
            color = palette.ink,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = status,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = when (ok) {
                true -> palette.jade
                false -> palette.vermilion
                null -> palette.inkSecondary
            },
        )
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = null,
            tint = palette.inkTertiary,
        )
    }
}

private fun hasPostNotificationPermission(context: Context): Boolean =
    Build.VERSION.SDK_INT < 33 ||
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

private fun isIgnoringBatteryOptimizations(context: Context): Boolean =
    context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

private fun openSettingsIntent(context: Context, intent: Intent, onFail: () -> Unit) {
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        onFail()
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
    messagesVm: MessageViewModel = viewModel(),
) {
    val palette = XinjiaThemeTokens.palette
    val send by sender.status.collectAsState()
    val receive by receiver.status.collectAsState()
    val idle = !send.running && !receive.running
    val entries by DiagLog.entries.collectAsState()
    var simStatus by remember { mutableStateOf<String?>(null) }
    val time = remember { DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault()) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .padding(horizontal = 16.dp),
        contentPadding = PaddingValues(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Footnote("版本 ${SettingsViewModel.version}")
                PaperCard {
                    Text("手动收发剪贴板", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Footnote("发送会上传当前剪贴板内容，接收会用电脑发来的新内容覆盖手机剪贴板。")
                    OutlinedButton(onClick = sender::sendClipboard, enabled = idle, modifier = Modifier.fillMaxWidth()) {
                        Text("发送剪贴板到电脑")
                    }
                    if (send.running || send.text != null) StatusLine(send)
                    OutlinedButton(onClick = receiver::receive, enabled = idle, modifier = Modifier.fillMaxWidth()) {
                        Text("从电脑接收最新消息")
                    }
                    if (receive.running || receive.text != null) StatusLine(receive)
                }

                if (BuildConfig.DEBUG) {
                    PaperCard {
                        Text("模拟消息通知（仅 Debug 构建）", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                        Footnote("不依赖后端，直接写入 4 条不同分类与提醒强度的模拟消息并触发真实系统通知（用于真机测试亮屏、震动、锁屏脱敏与点击直达详情）。")
                        Button(
                            onClick = { messagesVm.simulateDebugPush { simStatus = it } },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("发送模拟通知")
                        }
                        if (simStatus != null) {
                            StatusLine(Status(text = simStatus, ok = true))
                        }
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text("诊断日志", Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    TextButton(onClick = DiagLog::clear) { Text("清空日志") }
                }
                if (entries.isEmpty()) Footnote("暂无记录")
            }
        }
        items(entries) { e ->
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = palette.surface,
                border = BorderStroke(1.dp, palette.line),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
                    Text("${time.format(e.at)}  ${e.stage}", style = MaterialTheme.typography.labelMedium, color = palette.ink)
                    Text(e.detail, style = MaterialTheme.typography.bodySmall, color = palette.inkSecondary)
                }
            }
        }
    }
}

@Composable
internal fun Footnote(text: String) {
    val palette = XinjiaThemeTokens.palette
    Text(text, style = MaterialTheme.typography.bodySmall, color = palette.inkSecondary)
}

@Composable
internal fun Screen(scroll: Boolean = false, padding: Boolean = true, content: @Composable ColumnScope.() -> Unit) {
    val palette = XinjiaThemeTokens.palette
    val modifier = if (scroll) {
        Modifier.fillMaxSize().background(palette.canvas).verticalScroll(rememberScrollState())
    } else {
        Modifier.fillMaxSize().background(palette.canvas)
    }
    Column(
        modifier = modifier.then(if (padding) Modifier.padding(20.dp) else Modifier),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) { content() }
}

internal const val JUST_NOW_THRESHOLD_MS = 60_000L

private val RECENT_TIME_FORMATTER: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

internal fun justNowRemainingMs(atMillis: Long, nowMillis: Long): Long {
    val elapsed = nowMillis - atMillis
    if (elapsed >= JUST_NOW_THRESHOLD_MS) return 0L
    return (JUST_NOW_THRESHOLD_MS - elapsed).coerceAtMost(JUST_NOW_THRESHOLD_MS)
}

internal fun formatRecentSyncTime(
    atMillis: Long,
    isLatest: Boolean,
    nowMillis: Long,
    zoneId: ZoneId = ZoneId.systemDefault(),
): String = if (isLatest && nowMillis - atMillis < JUST_NOW_THRESHOLD_MS) {
    "刚刚"
} else {
    RECENT_TIME_FORMATTER.withZone(zoneId).format(Instant.ofEpochMilli(atMillis))
}
