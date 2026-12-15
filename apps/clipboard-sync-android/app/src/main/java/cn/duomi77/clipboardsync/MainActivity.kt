package cn.duomi77.clipboardsync

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Info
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
import cn.duomi77.clipboardsync.ui.DiagnosticsScreen
import cn.duomi77.clipboardsync.ui.ReceiveScreen
import cn.duomi77.clipboardsync.ui.SendScreen
import cn.duomi77.clipboardsync.ui.SettingsScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            ClipboardSyncTheme { AppScaffold() }
        }
    }
}

private enum class Tab(val label: String, val icon: ImageVector) {
    SEND("发送", Icons.Outlined.Send),
    RECEIVE("接收", Icons.Outlined.ContentPaste),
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
