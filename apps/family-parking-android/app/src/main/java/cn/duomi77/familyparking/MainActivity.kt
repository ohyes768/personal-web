package cn.duomi77.familyparking

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import androidx.core.view.WindowCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import cn.duomi77.familyparking.ui.ParkingScreen
import cn.duomi77.familyparking.ui.ParkingViewModel

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        setContent {
            MaterialTheme(
                colorScheme = lightColorScheme(
                    primary = Color(0xFF086C61),
                    onPrimary = Color(0xFFFFFFFF),
                    primaryContainer = Color(0xFFE9F582),
                    onPrimaryContainer = Color(0xFF086C61),
                    secondaryContainer = Color(0xFFE2F0ED),
                    background = Color(0xFFF6F8F6),
                    surface = Color(0xFFFFFFFF),
                    onSurface = Color(0xFF1F2B25),
                    onSurfaceVariant = Color(0xFF43524A),
                    outlineVariant = Color(0xFFD8DED1),
                ),
            ) {
                ParkingScreen(viewModel<ParkingViewModel>())
            }
        }
    }
}
