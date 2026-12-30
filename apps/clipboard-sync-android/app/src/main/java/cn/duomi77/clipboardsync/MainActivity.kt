package cn.duomi77.clipboardsync

import android.Manifest
import android.content.Intent
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.MailOutline
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.viewmodel.compose.viewModel
import cn.duomi77.clipboardsync.background.ReceiveService
import cn.duomi77.clipboardsync.diag.DiagLog
import cn.duomi77.clipboardsync.nfc.NfcSendActivity
import cn.duomi77.clipboardsync.nfc.NfcTagIo
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import cn.duomi77.clipboardsync.sync.TriggerMerger
import cn.duomi77.clipboardsync.ui.ClipboardTabScreen
import cn.duomi77.clipboardsync.ui.DiagnosticsScreen
import cn.duomi77.clipboardsync.ui.MessageDetailScreen
import cn.duomi77.clipboardsync.ui.MessageViewModel
import cn.duomi77.clipboardsync.ui.MessagesScreen
import cn.duomi77.clipboardsync.ui.ReceiveViewModel
import cn.duomi77.clipboardsync.ui.SettingsScreen
import cn.duomi77.clipboardsync.ui.TagManagerScreen
import cn.duomi77.clipboardsync.ui.XinjiaTheme
import cn.duomi77.clipboardsync.ui.XinjiaThemeTokens
import kotlinx.coroutines.flow.MutableStateFlow

class MainActivity : ComponentActivity() {
    private val pendingOpenMessageId = MutableStateFlow<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleLaunch(intent, restored = savedInstanceState != null)
        setContent {
            XinjiaTheme {
                AppScaffold(
                    pendingMessageIdFlow = pendingOpenMessageId,
                    onConsumePendingMessage = { pendingOpenMessageId.value = null },
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // A sticker launch must capture the outbound clipboard before catch-up can overwrite it.
        if (!intent.hasExtra(NfcAdapter.EXTRA_TAG) && !intent.hasExtra(NfcAdapter.EXTRA_NDEF_MESSAGES)) {
            ReceiveService.resumeIfNeeded(this)
            val now = System.currentTimeMillis()
            if (now - lastForegroundMessageSyncAt >= FOREGROUND_SYNC_THROTTLE_MS) {
                lastForegroundMessageSyncAt = now
                Thread { Graph.syncMessagesOnce() }.start()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunch(intent, restored = false)
    }

    /**
     * Handles both notification deep links (opening a specific message detail) and HyperOS AAR
     * sticker launches (which arrive via launcher intent carrying EXTRA_TAG).
     */
    private fun handleLaunch(intent: Intent, restored: Boolean) {
        val extras = intent.extras?.keySet()?.sorted()?.joinToString(",") ?: ""
        DiagLog.log("main_launch", "action=${intent.action} type=${intent.type} extras=[$extras] restored=$restored")
        if (restored) return

        val deepLinkId = intent.getStringExtra(EXTRA_OPEN_MESSAGE_ID)?.trim().orEmpty()
        if (deepLinkId.isNotEmpty()) {
            pendingOpenMessageId.value = deepLinkId
            intent.removeExtra(EXTRA_OPEN_MESSAGE_ID)
            return
        }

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

    companion object {
        const val ACTION_OPEN_MESSAGE = "cn.duomi77.clipboardsync.ACTION_OPEN_MESSAGE"
        const val EXTRA_OPEN_MESSAGE_ID = "extra_open_message_id"
        private const val FOREGROUND_SYNC_THROTTLE_MS = 3_000L
        @Volatile private var lastForegroundMessageSyncAt = 0L
    }
}

@Volatile private var lastNfcLaunchAt = 0L

private enum class MainTab { MESSAGES, CLIPBOARD }
private enum class SubPage { NONE, MESSAGE_DETAIL, TAGS, SETTINGS, DIAG }

@Composable
private fun AppScaffold(
    pendingMessageIdFlow: MutableStateFlow<String?>,
    onConsumePendingMessage: () -> Unit,
    messageVm: MessageViewModel = viewModel(),
    receiveVm: ReceiveViewModel = viewModel(),
) {
    val palette = XinjiaThemeTokens.palette
    var tab by rememberSaveable { mutableStateOf(MainTab.MESSAGES) }
    var subPage by rememberSaveable { mutableStateOf(SubPage.NONE) }
    var detailMessageId by rememberSaveable { mutableStateOf<String?>(null) }
    var showConnBanner by remember { mutableStateOf(false) }

    val unreadCount by messageVm.unreadCount.collectAsState()
    val autoReceive by receiveVm.autoReceive.collectAsState()
    val serviceStatus by receiveVm.serviceStatus.collectAsState()
    val pendingMessageId by pendingMessageIdFlow.collectAsState()

    LaunchedEffect(pendingMessageId) {
        val target = pendingMessageId
        if (!target.isNullOrBlank()) {
            tab = MainTab.MESSAGES
            detailMessageId = target
            subPage = SubPage.MESSAGE_DETAIL
            onConsumePendingMessage()
        }
    }

    val notifPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted -> receiveVm.setAutoReceive(granted) }

    BackHandler(enabled = subPage != SubPage.NONE) {
        subPage = if (subPage == SubPage.DIAG) SubPage.SETTINGS else SubPage.NONE
    }

    Scaffold(
        containerColor = palette.canvas,
        topBar = {
            when (subPage) {
                SubPage.NONE -> SharedTopBar(
                    autoReceive = autoReceive,
                    serviceStatus = serviceStatus,
                    onToggleStatusBanner = { showConnBanner = !showConnBanner },
                    onOpenSettings = {
                        showConnBanner = false
                        subPage = SubPage.SETTINGS
                    },
                )
                SubPage.MESSAGE_DETAIL -> Unit // MessageDetailScreen draws its own header with copy action
                SubPage.TAGS -> SubPageTopBar(title = "NFC 贴纸", onBack = { subPage = SubPage.NONE })
                SubPage.SETTINGS -> SubPageTopBar(title = "设置", onBack = { subPage = SubPage.NONE })
                SubPage.DIAG -> SubPageTopBar(title = "诊断", onBack = { subPage = SubPage.SETTINGS })
            }
        },
        bottomBar = {
            if (subPage == SubPage.NONE) {
                DualTabBar(
                    activeTab = tab,
                    unreadCount = unreadCount,
                    onSelect = { tab = it },
                )
            }
        },
    ) { inner ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(inner)
                .background(palette.canvas),
        ) {
            if (subPage == SubPage.NONE && showConnBanner) {
                ConnectionBanner(
                    autoReceive = autoReceive,
                    serviceStatus = serviceStatus,
                    onAction = {
                        if (!autoReceive) {
                            if (Build.VERSION.SDK_INT >= 33) {
                                notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else {
                                receiveVm.setAutoReceive(true)
                            }
                        } else if (serviceStatus is ReceiveStatus.Stopped || serviceStatus is ReceiveStatus.Failed) {
                            receiveVm.setAutoReceive(true)
                        }
                    },
                    onDismiss = { showConnBanner = false },
                )
            }

            when (subPage) {
                SubPage.NONE -> when (tab) {
                    MainTab.MESSAGES -> MessagesScreen(
                        vm = messageVm,
                        onOpenMessage = { id ->
                            detailMessageId = id
                            subPage = SubPage.MESSAGE_DETAIL
                        },
                        onOpenSettings = { subPage = SubPage.SETTINGS },
                    )
                    MainTab.CLIPBOARD -> ClipboardTabScreen(
                        onTags = { subPage = SubPage.TAGS },
                        vm = receiveVm,
                    )
                }
                SubPage.MESSAGE_DETAIL -> {
                    val id = detailMessageId
                    if (id != null) {
                        MessageDetailScreen(
                            messageId = id,
                            vm = messageVm,
                            onBack = { subPage = SubPage.NONE },
                        )
                    } else {
                        subPage = SubPage.NONE
                    }
                }
                SubPage.TAGS -> TagManagerScreen()
                SubPage.SETTINGS -> SettingsScreen(
                    onDiagnostics = { subPage = SubPage.DIAG },
                    receiveVm = receiveVm,
                )
                SubPage.DIAG -> DiagnosticsScreen(
                    receiver = receiveVm,
                    messagesVm = messageVm,
                )
            }
        }
    }
}

@Composable
private fun SharedTopBar(
    autoReceive: Boolean,
    serviceStatus: ReceiveStatus,
    onToggleStatusBanner: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val (label, fg, bg) = when (serviceStatus) {
        is ReceiveStatus.Connected -> Triple("在线", palette.jade, palette.jadeSoft)
        ReceiveStatus.Connecting -> Triple("连接中", palette.amber, palette.amberSoft)
        is ReceiveStatus.Reconnecting -> Triple("重连中", palette.amber, palette.amberSoft)
        is ReceiveStatus.Failed -> Triple("异常", palette.vermilion, palette.vermilionSoft)
        ReceiveStatus.Stopped -> if (autoReceive) {
            Triple("已暂停", palette.vermilion, palette.vermilionSoft)
        } else {
            Triple("未开启", palette.inkSecondary, palette.surfaceVariant)
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.canvas)
            .statusBarsPadding()
            .padding(start = 18.dp, end = 8.dp, top = 10.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = "信夹",
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.Bold,
            letterSpacing = 1.sp,
            color = palette.ink,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = bg,
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .clickable(onClick = onToggleStatusBanner),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(fg),
                    )
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = fg,
                    )
                }
            }
            IconButton(onClick = onOpenSettings) {
                Icon(
                    imageVector = Icons.Rounded.Settings,
                    contentDescription = "设置",
                    tint = palette.inkSecondary,
                )
            }
        }
    }
}

@Composable
private fun ConnectionBanner(
    autoReceive: Boolean,
    serviceStatus: ReceiveStatus,
    onAction: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val detail = when (serviceStatus) {
        is ReceiveStatus.Connected -> "后台通道已连接，消息与剪贴板可实时到达"
        ReceiveStatus.Connecting -> "正在建立后台长连接…"
        is ReceiveStatus.Reconnecting -> "连接已断开，${serviceStatus.delayMs / 1000} 秒后自动重连"
        is ReceiveStatus.Failed -> "后台通道异常：${serviceStatus.reason}"
        ReceiveStatus.Stopped -> if (autoReceive) "后台通道已暂停，点按恢复" else "后台通道未开启，点按开启接收"
    }
    val actionLabel = when {
        !autoReceive -> "开启"
        serviceStatus is ReceiveStatus.Stopped || serviceStatus is ReceiveStatus.Failed -> "恢复"
        else -> null
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.line),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = detail,
                style = MaterialTheme.typography.bodySmall,
                color = palette.inkSecondary,
                modifier = Modifier.weight(1f),
            )
            if (actionLabel != null) {
                TextButton(onClick = onAction) { Text(actionLabel) }
            }
            TextButton(onClick = onDismiss) { Text("收起") }
        }
    }
}

@Composable
private fun SubPageTopBar(
    title: String,
    onBack: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.canvas)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "返回",
                    tint = palette.ink,
                )
            }
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
            )
        }
        HorizontalDivider(color = palette.line)
    }
}

@Composable
private fun DualTabBar(
    activeTab: MainTab,
    unreadCount: Int,
    onSelect: (MainTab) -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.surface)
            .navigationBarsPadding(),
    ) {
        HorizontalDivider(color = palette.line)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
        ) {
            TabBarButton(
                label = "消息",
                icon = Icons.Rounded.MailOutline,
                selected = activeTab == MainTab.MESSAGES,
                badgeCount = unreadCount,
                onClick = { onSelect(MainTab.MESSAGES) },
                modifier = Modifier.weight(1f),
            )
            TabBarButton(
                label = "剪贴板",
                icon = Icons.Rounded.ContentPaste,
                selected = activeTab == MainTab.CLIPBOARD,
                badgeCount = 0,
                onClick = { onSelect(MainTab.CLIPBOARD) },
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun TabBarButton(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    badgeCount: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = XinjiaThemeTokens.palette
    val fg = if (selected) palette.indigo else palette.inkTertiary
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (selected) palette.indigoSoft else Color.Transparent)
                    .padding(horizontal = 20.dp, vertical = 4.dp),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = label,
                    tint = fg,
                    modifier = Modifier.size(20.dp),
                )
            }
            if (badgeCount > 0) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(end = 6.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(palette.vermilion)
                        .padding(horizontal = 5.dp, vertical = 1.dp),
                ) {
                    Text(
                        text = if (badgeCount > 99) "99+" else badgeCount.toString(),
                        color = Color.White,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        lineHeight = 12.sp,
                    )
                }
            }
        }
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = fg,
        )
    }
}
