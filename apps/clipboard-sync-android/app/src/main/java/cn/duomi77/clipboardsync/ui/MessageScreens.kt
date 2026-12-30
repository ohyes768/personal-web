package cn.duomi77.clipboardsync.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import cn.duomi77.clipboardsync.Graph
import cn.duomi77.clipboardsync.messages.InboxMessage
import cn.duomi77.clipboardsync.messages.MessageFormatting
import cn.duomi77.clipboardsync.messages.MessagePriority
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MessagesScreen(
    vm: MessageViewModel,
    onOpenMessage: (String) -> Unit,
    onOpenSettings: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val messages by vm.filteredMessages.collectAsState()
    val allMessages by vm.allMessages.collectAsState()
    val channels by vm.channels.collectAsState()
    val unreadCount by vm.unreadCount.collectAsState()
    val filter by vm.filter.collectAsState()
    val refreshing by vm.refreshing.collectAsState()
    val hint by vm.hint.collectAsState()
    var hasNotifyTopic by remember { mutableStateOf(Graph.settings().hasNotifyTopic) }
    var nowMillis by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        hasNotifyTopic = Graph.settings().hasNotifyTopic
        nowMillis = System.currentTimeMillis()
        vm.purgeExpired()
    }

    // If the currently filtered channel disappears after 7-day cleanup, fall back cleanly to All.
    LaunchedEffect(channels, filter) {
        val currentFilter = filter
        if (currentFilter is MessageFilter.Channel && currentFilter.name !in channels) {
            vm.selectFilter(MessageFilter.All)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas),
    ) {
        // Filter chips + Mark all read
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 8.dp, top = 2.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                FilterPill(
                    label = "全部",
                    selected = filter == MessageFilter.All,
                    onClick = { vm.selectFilter(MessageFilter.All) },
                )
                FilterPill(
                    label = if (unreadCount > 0) "未读 $unreadCount" else "未读",
                    selected = filter == MessageFilter.Unread,
                    onClick = { vm.selectFilter(MessageFilter.Unread) },
                )
                channels.forEach { channel ->
                    FilterPill(
                        label = channel,
                        selected = filter == MessageFilter.Channel(channel),
                        onClick = { vm.selectFilter(MessageFilter.Channel(channel)) },
                    )
                }
            }
            TextButton(
                onClick = vm::markAllRead,
                enabled = unreadCount > 0,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
            ) {
                Text(
                    text = "全部已读",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (unreadCount > 0) palette.indigo else palette.inkTertiary,
                )
            }
        }

        if (hint != null) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                shape = RoundedCornerShape(10.dp),
                color = palette.surfaceVariant,
                border = BorderStroke(1.dp, palette.line),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = hint.orEmpty(),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.inkSecondary,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = vm::clearHint,
                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                    ) {
                        Text("关闭", style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }

        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                nowMillis = System.currentTimeMillis()
                vm.refresh(silentIfUnconfigured = false)
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            if (messages.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 24.dp, vertical = 48.dp),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    EmptyMessagesCard(
                        hasNotifyTopic = hasNotifyTopic,
                        hasAnyMessages = allMessages.isNotEmpty(),
                        onOpenSettings = onOpenSettings,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 2.dp, bottom = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(messages, key = { it.id }) { msg ->
                        MessageCard(
                            message = msg,
                            nowMillis = nowMillis,
                            onClick = { onOpenMessage(msg.id) },
                        )
                    }
                    item(key = "retention_footer") {
                        Text(
                            text = "仅保留最近 7 天消息 · 超期自动清理",
                            style = MaterialTheme.typography.bodySmall,
                            color = palette.inkTertiary,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 8.dp, bottom = 4.dp),
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FilterPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val bg = if (selected) palette.indigo else palette.surface
    val fg = if (selected) MaterialTheme.colorScheme.onPrimary else palette.inkSecondary
    val border = if (selected) palette.indigo else palette.line
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = bg,
        border = BorderStroke(1.dp, border),
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .clickable(onClick = onClick),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = fg,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        )
    }
}

@Composable
private fun MessageCard(
    message: InboxMessage,
    nowMillis: Long,
    onClick: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val isSilent = message.priority == MessagePriority.SILENT
    val tagBg = if (isSilent) palette.surfaceVariant else palette.indigoSoft
    val tagFg = if (isSilent) palette.inkSecondary else palette.indigo
    val timeText = remember(message.createdAtMillis, nowMillis) {
        MessageFormatting.formatListTime(message.createdAtMillis, nowMillis)
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.line),
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (message.isUnread) 1f else 0.84f)
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(tagBg)
                            .padding(horizontal = 7.dp, vertical = 2.dp),
                    ) {
                        Text(
                            text = message.channel,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = tagFg,
                        )
                    }
                    if (message.isUnread) {
                        val dotColor = if (message.priority == MessagePriority.URGENT) {
                            palette.vermilion
                        } else {
                            palette.indigo
                        }
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                    }
                }
                Text(
                    text = timeText,
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.inkTertiary,
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (message.sensitive) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = "私密消息",
                        tint = palette.inkTertiary,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Text(
                    text = message.title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (message.summary.isNotBlank()) {
                Text(
                    text = message.summary,
                    style = MaterialTheme.typography.bodySmall,
                    color = palette.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun EmptyMessagesCard(
    hasNotifyTopic: Boolean,
    hasAnyMessages: Boolean,
    onOpenSettings: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.line),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = when {
                    !hasAnyMessages && !hasNotifyTopic -> "尚未配置消息通知"
                    hasAnyMessages -> "当前分类下暂无消息"
                    else -> "暂无消息"
                },
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = palette.ink,
            )
            Text(
                text = when {
                    !hasAnyMessages && !hasNotifyTopic ->
                        "在「设置」中填写消息通知主题后，即可接收来自 task-web 的即时短通知与 7 天历史。"
                    hasAnyMessages ->
                        "切换顶部「全部」可查看最近 7 天收到的全部消息。"
                    else ->
                        "下拉可手动刷新补拉；新通知到达后会自动出现在这里并保留 7 天。"
                },
                style = MaterialTheme.typography.bodySmall,
                color = palette.inkSecondary,
            )
            if (!hasAnyMessages && !hasNotifyTopic) {
                OutlinedButton(onClick = onOpenSettings) {
                    Text("前往设置")
                }
            }
        }
    }
}

@Composable
fun MessageDetailScreen(
    messageId: String,
    vm: MessageViewModel,
    onBack: () -> Unit,
) {
    val palette = XinjiaThemeTokens.palette
    val allMessages by vm.allMessages.collectAsState()
    val message = remember(messageId, allMessages) {
        allMessages.firstOrNull { it.id == messageId } ?: vm.getById(messageId)
    }
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(messageId) {
        vm.markRead(messageId)
    }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1_400)
            copied = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onBack) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = "返回",
                        tint = palette.ink,
                    )
                }
                Text(
                    text = "消息详情",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.ink,
                )
            }
            if (message != null) {
                OutlinedButton(
                    onClick = {
                        Graph.clipboard.writeText(message.body.ifBlank { message.title })
                        copied = true
                    },
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    border = BorderStroke(1.dp, palette.line),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.ContentCopy,
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.size(6.dp))
                    Text(if (copied) "已复制" else "复制正文", style = MaterialTheme.typography.labelMedium)
                }
            }
        }
        HorizontalDivider(color = palette.line)

        if (message == null) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                contentAlignment = Alignment.TopCenter,
            ) {
                Text(
                    text = "该消息已过期清理或不存在",
                    style = MaterialTheme.typography.bodyMedium,
                    color = palette.inkSecondary,
                )
            }
            return
        }

        val nowMillis = remember { System.currentTimeMillis() }
        val detailTime = remember(message.createdAtMillis, nowMillis) {
            MessageFormatting.formatDetailTime(message.createdAtMillis, nowMillis)
        }
        val expireLabel = remember(message.createdAtMillis, nowMillis) {
            MessageFormatting.remainingDaysLabel(message.createdAtMillis, nowMillis)
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = palette.surface,
                border = BorderStroke(1.dp, palette.line),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(18.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            MetaTag(
                                text = message.channel,
                                bg = palette.indigoSoft,
                                fg = palette.indigo,
                            )
                            MetaTag(
                                text = message.priority.label,
                                bg = palette.surfaceVariant,
                                fg = palette.inkSecondary,
                            )
                            if (message.sensitive) {
                                MetaTag(
                                    text = "锁屏脱敏",
                                    bg = palette.surfaceVariant,
                                    fg = palette.inkSecondary,
                                )
                            }
                        }
                        Text(
                            text = detailTime,
                            style = MaterialTheme.typography.labelSmall,
                            color = palette.inkTertiary,
                        )
                    }

                    Text(
                        text = message.title,
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold,
                        color = palette.ink,
                    )

                    HorizontalDivider(color = palette.line)

                    MarkdownContent(
                        markdown = message.body.ifBlank { message.summary },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = if (message.source.isNotBlank()) "来源：${message.source}" else "",
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.inkTertiary,
                )
                Text(
                    text = expireLabel,
                    style = MaterialTheme.typography.labelSmall,
                    color = palette.inkTertiary,
                )
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun MetaTag(
    text: String,
    bg: androidx.compose.ui.graphics.Color,
    fg: androidx.compose.ui.graphics.Color,
) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = fg,
        )
    }
}
