package cn.duomi77.clipboardsync.ui

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat

@Immutable
data class XinjiaPalette(
    val canvas: Color,
    val surface: Color,
    val surfaceVariant: Color,
    val ink: Color,
    val inkSecondary: Color,
    val inkTertiary: Color,
    val line: Color,
    val indigo: Color,
    val indigoSoft: Color,
    val vermilion: Color,
    val vermilionSoft: Color,
    val jade: Color,
    val jadeSoft: Color,
    val amber: Color,
    val amberSoft: Color,
    val isDark: Boolean,
)

private val LightPalette = XinjiaPalette(
    canvas = Color(0xFFF7F5F0),
    surface = Color(0xFFFFFFFF),
    surfaceVariant = Color(0xFFF0EDE6),
    ink = Color(0xFF1C1B18),
    inkSecondary = Color(0xFF57534E),
    inkTertiary = Color(0xFF8A847C),
    line = Color(0xFFE7E2D8),
    indigo = Color(0xFF33528A),
    indigoSoft = Color(0xFFEBF0F8),
    vermilion = Color(0xFFC84031),
    vermilionSoft = Color(0xFFFBECEB),
    jade = Color(0xFF2E7D5B),
    jadeSoft = Color(0xFFE8F4EE),
    amber = Color(0xFFB46A1A),
    amberSoft = Color(0xFFFAF0E1),
    isDark = false,
)

private val DarkPalette = XinjiaPalette(
    canvas = Color(0xFF161614),
    surface = Color(0xFF201F1D),
    surfaceVariant = Color(0xFF2A2825),
    ink = Color(0xFFECE9E2),
    inkSecondary = Color(0xFFABA59B),
    inkTertiary = Color(0xFF78736B),
    line = Color(0xFF302E2A),
    indigo = Color(0xFF88A9E2),
    indigoSoft = Color(0xFF232E42),
    vermilion = Color(0xFFE56B5D),
    vermilionSoft = Color(0xFF3B2320),
    jade = Color(0xFF57B48A),
    jadeSoft = Color(0xFF1D3329),
    amber = Color(0xFFDFA154),
    amberSoft = Color(0xFF382A18),
    isDark = true,
)

val LocalXinjiaPalette = staticCompositionLocalOf { LightPalette }

object XinjiaThemeTokens {
    val palette: XinjiaPalette
        @Composable get() = LocalXinjiaPalette.current
}

private val LightColorScheme = lightColorScheme(
    primary = LightPalette.indigo,
    onPrimary = Color.White,
    primaryContainer = LightPalette.indigoSoft,
    onPrimaryContainer = LightPalette.indigo,
    secondary = LightPalette.inkSecondary,
    onSecondary = Color.White,
    secondaryContainer = LightPalette.surfaceVariant,
    onSecondaryContainer = LightPalette.ink,
    background = LightPalette.canvas,
    onBackground = LightPalette.ink,
    surface = LightPalette.surface,
    onSurface = LightPalette.ink,
    surfaceVariant = LightPalette.surfaceVariant,
    onSurfaceVariant = LightPalette.inkSecondary,
    outline = LightPalette.line,
    outlineVariant = LightPalette.line,
    error = LightPalette.vermilion,
    onError = Color.White,
    errorContainer = LightPalette.vermilionSoft,
    onErrorContainer = LightPalette.vermilion,
)

private val DarkColorScheme = darkColorScheme(
    primary = DarkPalette.indigo,
    onPrimary = Color(0xFF101622),
    primaryContainer = DarkPalette.indigoSoft,
    onPrimaryContainer = DarkPalette.indigo,
    secondary = DarkPalette.inkSecondary,
    onSecondary = DarkPalette.canvas,
    secondaryContainer = DarkPalette.surfaceVariant,
    onSecondaryContainer = DarkPalette.ink,
    background = DarkPalette.canvas,
    onBackground = DarkPalette.ink,
    surface = DarkPalette.surface,
    onSurface = DarkPalette.ink,
    surfaceVariant = DarkPalette.surfaceVariant,
    onSurfaceVariant = DarkPalette.inkSecondary,
    outline = DarkPalette.line,
    outlineVariant = DarkPalette.line,
    error = DarkPalette.vermilion,
    onError = Color(0xFF1C0C0A),
    errorContainer = DarkPalette.vermilionSoft,
    onErrorContainer = DarkPalette.vermilion,
)

@Composable
fun XinjiaTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val palette = if (darkTheme) DarkPalette else LightPalette
    val colorScheme = if (darkTheme) DarkColorScheme else LightColorScheme
    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as? Activity)?.window ?: return@SideEffect
            @Suppress("DEPRECATION")
            window.statusBarColor = palette.canvas.toArgb()
            @Suppress("DEPRECATION")
            window.navigationBarColor = palette.surface.toArgb()
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !darkTheme
                isAppearanceLightNavigationBars = !darkTheme
            }
        }
    }
    CompositionLocalProvider(LocalXinjiaPalette provides palette) {
        MaterialTheme(colorScheme = colorScheme, content = content)
    }
}
