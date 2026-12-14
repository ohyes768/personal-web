package cn.duomi77.familyparking.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import cn.duomi77.familyparking.R
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.BorderStroke
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import cn.duomi77.familyparking.coordinates
import cn.duomi77.familyparking.ParkingEntry
import cn.duomi77.familyparking.detailPoint
import cn.duomi77.familyparking.savedPosition
import cn.duomi77.familyparking.share.carBitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cn.duomi77.familyparking.BuildConfig
import cn.duomi77.familyparking.data.PendingReport
import cn.duomi77.familyparking.data.Position
import cn.duomi77.familyparking.data.Vehicle
import cn.duomi77.familyparking.share.parkingImage
import cn.duomi77.familyparking.share.shareFile
import cn.duomi77.familyparking.share.shareIntent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.time.Instant
import kotlin.coroutines.resume


private val warningInk = Color(0xFF975000)
private val palette = listOf(Color(0xFF18796E), Color(0xFF375E9E), Color(0xFF985029))
private val rounded = RoundedCornerShape(15.dp)

@Composable
internal fun ParkingScreen(model: ParkingViewModel) {
    val context = LocalContext.current
    val now by produceState(Instant.now()) {
        while (true) {
            kotlinx.coroutines.delay(60_000)
            value = Instant.now()
        }
    }
    val privacy = remember { context.getSharedPreferences("map_privacy", Context.MODE_PRIVATE) }
    var consent by remember { mutableStateOf(privacy.getBoolean("map_address_v2", false)) }
    var askMap by rememberSaveable { mutableStateOf(false) }
    val syncedCars by model.vehicles.collectAsStateWithLifecycle(initialValue = emptyList())
    val selected by model.selected.collectAsStateWithLifecycle(initialValue = null)
    val lastSync by model.lastSync.collectAsStateWithLifecycle(initialValue = null)
    val queue by model.queue.collectAsStateWithLifecycle(initialValue = emptyList())
    val cars = remember(syncedCars, queue) {
        syncedCars.map { it.copy(position = it.savedPosition(queue)) }
    }
    val refreshing by model.refreshing.collectAsStateWithLifecycle()
    val failed by model.refreshFailed.collectAsStateWithLifecycle()
    val locating by model.locating.collectAsStateWithLifecycle()
    val draft by model.draft.collectAsStateWithLifecycle()
    val message by model.message.collectAsStateWithLifecycle()
    var id by rememberSaveable { mutableStateOf<String?>(null) }
    var recording by rememberSaveable { mutableStateOf(false) }
    var permissionCar by rememberSaveable { mutableStateOf<String?>(null) }
    val snack = remember { SnackbarHostState() }
    val maps = BuildConfig.HAS_AMAP_KEY && consent
    val car = cars.find { it.id == id }
    val application = context.applicationContext
    val addresses = remember { mutableStateMapOf<String, String>() }

    fun back() {
        model.discardDraft()
        id = null
        permissionCar = null
        recording = false
    }
    BackHandler(id != null) { back() }
    LifecycleResumeEffect(model) {
        model.foreground()
        onPauseOrDispose { }
    }
    LaunchedEffect(message) {
        message?.let { snack.showSnackbar(it); model.consumeMessage(it) }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val target = cars.find { it.id == permissionCar && it.id == id }
        permissionCar = null
        if (target != null && recording) {
            if (grants.values.any { it }) model.capture(target.id, target.name)
            else model.notify("请允许前台定位，再点地图右下角重试")
        }
    }
    fun locate(vehicle: Vehicle) {
        if (locating || permissionCar != null) return
        model.discardDraft()
        if (context.hasPermission(Manifest.permission.ACCESS_FINE_LOCATION) ||
            context.hasPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
        ) model.capture(vehicle.id, vehicle.name)
        else {
            permissionCar = vehicle.id
            permission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
        }
    }
    fun open(vehicle: Vehicle, entry: ParkingEntry) {
        id = vehicle.id
        recording = entry.pick
        model.pick(vehicle.id)
        if (entry.pick) locate(vehicle)
    }

    val fix = draft?.takeIf { it.vehicleId == id }
    val points = cars.mapNotNull { it.position }
    val draftPoint = fix?.point
    var draftAddress by remember(draftPoint, maps) { mutableStateOf<String?>(null) }
    LaunchedEffect(draftPoint, maps) {
        if (maps && draftPoint != null) {
            kotlinx.coroutines.delay(350)
            draftAddress = addressOf(application, draftPoint)
        }
    }
    if (maps) points.forEach { point ->
        key(point.reportId) {
            LaunchedEffect(point.reportId) {
                if (point.reportId !in addresses) addressOf(application, point)?.let { addresses[point.reportId] = it }
            }
        }
    }
    Scaffold(
        modifier = Modifier.safeDrawingPadding(),
        snackbarHost = { SnackbarHost(snack) },
        contentWindowInsets = WindowInsets(0),
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                if (car == null) {
                    val waiting = queue.any { it.error == null }
                    val syncStatus = when {
                        refreshing -> "同步中…"
                        !model.configured -> "未配置服务"
                        failed -> "同步失败"
                        waiting -> "等待同步"
                        else -> syncTime(lastSync, now)
                    }
                    Column(Modifier.weight(1f).padding(start = 5.dp)) {
                        Text("家庭车辆", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                        Text("${cars.size} 辆车 · $syncStatus", style = MaterialTheme.typography.bodySmall,
                            color = when {
                                failed -> MaterialTheme.colorScheme.error
                                waiting -> warningInk
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            })
                    }
                    TextButton(onClick = model::foreground, enabled = model.configured && !refreshing) {
                        Text(if (failed) "点击重试" else "刷新")
                    }
                } else {
                    TextButton(onClick = ::back) { Text("‹ 返回") }
                    ParkingTitle(car.name, recording, Modifier.weight(1f))
                }
            }
            if (refreshing) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (!model.configured) Notice("尚未配置 NAS 服务地址")
            else if (failed && car != null) Notice("同步失败，当前显示本机记录")
            if (car == null) {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 15.dp),
                    verticalArrangement = Arrangement.spacedBy(9.dp)) {
                    if (cars.isEmpty() && !refreshing && model.configured && !failed) Notice("暂无车辆，请在 NAS 上登记")
                    cars.forEachIndexed { index, vehicle ->
                        val reports = queue.filter { it.vehicleId == vehicle.id }
                        VehicleCard(vehicle, palette[index % palette.size], selected == vehicle.id,
                            vehicle.position?.let { addresses[it.reportId] },
                            reports.any { it.error == null }, model.configured, now, ::open)
                    }
                    queue.filter { it.error != null }.forEach { FailedReport(it, model::dismissFailed) }
                    Spacer(Modifier.height(6.dp))
                }
            } else key(car.id, recording) {
                val point = detailPoint(recording, car.position, fix?.point)
                val saving by model.saving.collectAsStateWithLifecycle()
                val savedAddress = car.position?.let { addresses[it.reportId] }
                val pending = queue.any { it.reportId == car.position?.reportId && it.error == null }
                if (saving == car.id) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("正在保存停车位置…") }
                } else Detail(car, palette[cars.indexOf(car) % palette.size], recording, point,
                    if (recording) draftAddress else savedAddress, savedAddress, pending, now,
                    fix, locating, maps, { askMap = true }, model::adjustDraft,
                    { locate(car) }, {
                        recording = !recording
                        if (recording && fix == null) locate(car)
                    }, { model.saveDraft(); recording = false }, model::notify)
            }
        }
    }
    if (askMap) AlertDialog(
        onDismissRequest = { askMap = false },
        title = { Text("启用高德地图和地址解析") },
        text = { Text("高德 SDK 将处理设备和网络信息、地图区域及停车坐标，用于展示地图和查询中文地址。记录时也会解析当前位置。不同意仍可使用经纬度。") },
        confirmButton = { TextButton(onClick = {
            privacy.edit { putBoolean("map_address_v2", true) }
            consent = true
            askMap = false
        }) { Text("同意并启用") } },
        dismissButton = { TextButton(onClick = { askMap = false }) { Text("暂不启用") } },
    )
}

@Composable
private fun vehiclePicture(name: String, tint: Int): Bitmap {
    val resources = LocalContext.current.resources
    return remember(name, tint) {
        val plate = name.uppercase().filter { it.isLetterOrDigit() }
        val resource = when {
            plate.isEmpty() -> null
            plate == BuildConfig.Q5_PLATE -> R.drawable.car_q5
            plate == BuildConfig.LEXUS_PLATE -> R.drawable.car_lexus
            plate == BuildConfig.T03_PLATE -> R.drawable.car_t03
            else -> null
        }
        resource?.let {
            BitmapFactory.decodeResource(resources, it, BitmapFactory.Options().apply { inSampleSize = 4 })
        } ?: carBitmap(tint)
    }
}

@Composable
private fun VehicleCard(car: Vehicle, tint: Color, selected: Boolean, address: String?,
                        pending: Boolean, configured: Boolean, now: Instant, open: (Vehicle, ParkingEntry) -> Unit) {
    val point = car.position
    val picture = vehiclePicture(car.name, tint.toArgb()).asImageBitmap()
    Surface(onClick = { open(car, ParkingEntry()) }, enabled = configured,
        shape = RoundedCornerShape(21.dp), color = Color.White,
        border = BorderStroke(if (selected) 2.dp else 1.dp, tint.copy(alpha = if (selected) .85f else .18f))) {
        Column(Modifier.fillMaxWidth().background(Brush.linearGradient(listOf(Color.White, tint.copy(alpha = .14f))))
            .padding(horizontal = 15.dp, vertical = 9.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(car.name, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Image(picture, null, Modifier.fillMaxWidth(.39f).height(51.dp))
            }
            Text(address ?: point?.coordinates() ?: "暂无停车记录", fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            val stale = point != null && isOld(point.capturedAt, now)
            Text(if (point == null) "记录后，家人就能查看" else
                listOfNotNull(parkingTime(point.capturedAt, now), point.note).joinToString(" · "),
                color = if (stale) warningInk else MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (stale) Text("超过 7 天未更新", color = warningInk, style = MaterialTheme.typography.bodySmall)
            if (pending) Text("待同步 · 家人暂时看不到更新", color = warningInk, style = MaterialTheme.typography.bodySmall)
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Box(if (point == null) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier) {
                    OutlinedButton(
                        onClick = { open(car, ParkingEntry(pick = false)) },
                        enabled = point != null,
                        shape = rounded,
                        modifier = Modifier.heightIn(min = 48.dp),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        colors = ButtonDefaults.outlinedButtonColors(containerColor = Color.White),
                    ) { Text("查看上次位置", maxLines = 1) }
                }
                Text(
                    "记录停车位置 ›",
                    modifier = Modifier.weight(1f).widthIn(min = 112.dp).heightIn(min = 48.dp).wrapContentHeight(),
                    color = if (configured) tint else MaterialTheme.colorScheme.onSurfaceVariant,
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.End,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun ParkingTitle(name: String, recording: Boolean, modifier: Modifier = Modifier) {
    FlowRow(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(name, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Surface(
            shape = RoundedCornerShape(50),
            color = if (recording) Color(0xFFE8F1FF) else MaterialTheme.colorScheme.secondaryContainer,
            contentColor = if (recording) Color(0xFF175FC4) else MaterialTheme.colorScheme.primary,
        ) {
            Text(
                if (recording) "记录停车" else "上次停车",
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

@Composable
private fun ColumnScope.Detail(
    car: Vehicle, tint: Color, recording: Boolean, point: Position?, address: String?,
    savedAddress: String?, pending: Boolean, now: Instant, draft: CaptureDraft?, locating: Boolean, maps: Boolean, enable: () -> Unit,
    adjust: (Position) -> Unit, locate: () -> Unit, switchMode: () -> Unit, save: () -> Unit, notify: (String) -> Unit,
) {
    val previous = car.position.takeIf { recording }
    val saved = car.position
    var center by remember { mutableIntStateOf(0) }
    var sharing by rememberSaveable { mutableStateOf(false) }
    val target = point ?: previous
    val picking = maps && recording && point != null
    var moving by remember(point?.reportId, picking) { mutableStateOf(false) }
    var invalid by remember(point?.reportId, picking) { mutableStateOf(false) }
    var showHint by rememberSaveable(point?.reportId, picking) { mutableStateOf(picking) }
    LaunchedEffect(showHint, picking, point?.reportId) {
        if (picking && showHint) {
            kotlinx.coroutines.delay(3000)
            showHint = false
        }
    }
    val ready = point != null && !locating && !moving && !invalid
    val adjusted = draft != null && point != null &&
        (draft.fix.latitude != point.latitude || draft.fix.longitude != point.longitude)
    val savedLabel = if (pending) "停车位置 · 待同步" else "停车位置"
    Box(Modifier.fillMaxWidth().weight(1f).background(Color(0xFFE5EEEB)), contentAlignment = Alignment.Center) {
        when {
            target == null -> Text(if (locating) "正在定位…" else if (recording) "尚未定位，点右下角重试" else "暂无停车记录")
            !BuildConfig.HAS_AMAP_KEY -> Text("地图未配置")
            !maps -> FilledTonalButton(onClick = enable) { Text("启用高德地图") }
            else -> key(target.reportId, picking, previous?.reportId) {
                val picture = vehiclePicture(car.name, tint.toArgb())
                ParkingMap(target, tint.toArgb(), picture, previous = previous.takeIf { picking }, centerRequest = center,
                    onMoving = { moving = true; showHint = false },
                    onPicked = if (!picking) null else { selected ->
                        moving = false
                        invalid = selected == null
                        if (selected != null) adjust(selected)
                    })
                if (picking) {
                    Column(Modifier.offset(y = (-14).dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Image(picture.asImageBitmap(), "选定停车点", Modifier.size(56.dp, 28.dp))
                        androidx.compose.foundation.Canvas(Modifier.size(10.dp)) {
                            drawCircle(Color.White)
                            drawCircle(tint, size.width * .35f)
                        }
                    }
                    if (showHint) Surface(Modifier.align(Alignment.TopCenter).padding(10.dp), shape = rounded, color = Color.White) {
                        Text("拖动地图，让车下的圆点对准停车位", Modifier.padding(10.dp))
                    }
                }
            }
        }
        FilledTonalIconButton(
            onClick = {
                center++
                if (recording) locate()
            },
            enabled = !recording || !locating,
            modifier = Modifier.align(Alignment.BottomEnd).padding(14.dp).size(48.dp)
                .semantics { contentDescription = if (recording) "重新定位并居中" else "回到停车点" },
            shape = rounded,
            colors = IconButtonDefaults.filledTonalIconButtonColors(containerColor = Color.White),
        ) { Text("◎", style = MaterialTheme.typography.headlineMedium) }
    }
    val maxPanelHeight = (LocalConfiguration.current.screenHeightDp * .46f).dp
    Column(Modifier.fillMaxWidth().heightIn(max = maxPanelHeight).verticalScroll(rememberScrollState())
        .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (recording) {
            val accuracy = draft?.fix?.takeIf { it.hasAccuracy() }?.accuracy
            val precision = accuracy?.let { "约 ${kotlin.math.ceil(it).toInt()} 米" }
            val blue = Color(0xFF175FC4)
            val (status, ink) = when {
                locating -> "正在获取当前位置…" to blue
                moving -> "松手后确定停车点…" to blue
                invalid -> "无法确认坐标，请重新拖动或重新定位" to MaterialTheme.colorScheme.error
                adjusted -> "已手动调整停车位置" to blue
                point == null -> "定位失败，请检查权限或点右下角重试" to MaterialTheme.colorScheme.error
                else -> when (accuracyLevel(accuracy)) {
                    Accuracy.GOOD -> "定位精度 $precision" to MaterialTheme.colorScheme.primary
                    Accuracy.FAIR -> "定位精度一般 · $precision" to warningInk
                    Accuracy.POOR -> "定位偏差较大 · $precision，建议手动调整" to MaterialTheme.colorScheme.error
                    Accuracy.UNKNOWN -> "定位精度未知，请核对停车点" to warningInk
                }
            }
            Text(status, color = ink, style = MaterialTheme.typography.bodyMedium)
        }
        if (point != null && !invalid) {
            Text(
                address?.replace('\n', ' ')?.replace('\r', ' ') ?: "暂无地址",
                fontWeight = FontWeight.Bold,
                color = if (moving) Color(0xFF9AA6AA) else Color.Unspecified,
                style = MaterialTheme.typography.titleMedium,
                maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis,
            )
            if (!recording) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(parkingTime(point.capturedAt, now), style = MaterialTheme.typography.bodyMedium,
                            color = if (isOld(point.capturedAt, now)) warningInk else MaterialTheme.colorScheme.onSurfaceVariant)
                        if (pending) Text("待同步", color = warningInk, style = MaterialTheme.typography.bodySmall)
                        point.note?.let { Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                    }
                    DistanceButton(point, notify)
                }
            }
        }
        if (recording) {
            Button(onClick = save, enabled = ready, shape = rounded,
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("确认停车位置") }
            if (saved != null) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = switchMode, enabled = !moving, modifier = Modifier.weight(1f),
                    contentPadding = PaddingValues(4.dp)) { Text("查看上次位置") }
                TextButton(onClick = { sharing = true }, modifier = Modifier.weight(1f),
                    contentPadding = PaddingValues(4.dp)) { Text("微信分享上次位置") }
            }
        } else Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            FilledTonalButton(onClick = switchMode, shape = rounded,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                contentPadding = PaddingValues(4.dp)) { Text("记录停车位置") }
            WeChatButton(Modifier.weight(1f), "微信分享", saved != null) { sharing = true }
        }
    }
    if (sharing && saved != null) key(saved.reportId) {
        SharePreview(car, saved, savedLabel, savedAddress, tint.toArgb(), maps, { sharing = false }, notify)
    }
}

@Composable
private fun WeChatButton(modifier: Modifier, title: String, enabled: Boolean, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled, shape = rounded,
        modifier = modifier.heightIn(min = 48.dp), contentPadding = PaddingValues(4.dp),
        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF087B49), contentColor = Color.White)) {
        Text(title)
    }
}

@Composable
private fun SharePreview(
    vehicle: Vehicle, point: Position, label: String, address: String?, tint: Int, maps: Boolean,
    close: () -> Unit, notify: (String) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var sharePreview by remember { mutableStateOf<Bitmap?>(null) }
    var capture by remember { mutableStateOf<MapCapture?>(null) }
    val time = "停车时间  " + shareTime(point.capturedAt)
    var fallback by rememberSaveable { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }
    val picture = vehiclePicture(vehicle.name, tint)
    val saveImage = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("image/png")) { uri ->
        val image = sharePreview
        if (uri != null && image != null) scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val output = context.contentResolver.openOutputStream(uri)
                        ?: throw IOException("Cannot open destination")
                    output.use {
                        if (!image.compress(Bitmap.CompressFormat.PNG, 100, it)) throw IOException("PNG encoding failed")
                    }
                }
                notify("停车位置图片已保存")
                close()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                fallback = "图片保存失败，请重试"
            }
        }
    }


    LaunchedEffect(Unit) {
        val bitmap = if (maps) withTimeoutOrNull(8500) {
            val ready = snapshotFlow { capture }.filterNotNull().first()
            suspendCancellableCoroutine<Bitmap?> { continuation ->
                ready.capture { if (continuation.isActive) continuation.resume(it) }
            }
        } else null
        sharePreview = withContext(Dispatchers.Default) {
            parkingImage(bitmap, vehicle.name, time, point.note,
                address ?: if (bitmap == null) "未获取中文地址" else point.coordinates(),
                label, tint, point.coordinates())
        }
    }
    Dialog(onDismissRequest = close) {
        Surface(shape = RoundedCornerShape(22.dp)) {
            Column(Modifier.padding(14.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("分享停车位置", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton(onClick = close) { Text("关闭") }
                }
                val image = sharePreview
                if (image == null) {
                    // A separate map has one fixed marker and ignores any camera movement in the detail view.
                    Box(Modifier.fillMaxWidth().aspectRatio(1080f / 736f)) {
                        if (maps) ParkingMap(point, tint, picture, snapshot = true) { capture = it }
                    }
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else Image(image.asImageBitmap(), "分享图片预览",
                    Modifier.fillMaxWidth().aspectRatio(image.width.toFloat() / image.height))
                Button(
                    modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                    shape = rounded,
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF087F48), contentColor = Color.White),
                    enabled = image != null && !opening,
                    onClick = {
                        if (image != null && !opening) scope.launch {
                            opening = true
                            try {
                                val uri = withContext(Dispatchers.IO) { shareFile(context, image) }
                                context.startActivity(shareIntent(context, uri))
                                fallback = null
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                fallback = "无法打开微信。可以先保存图片，再到微信里发送。"
                            } finally {
                                opening = false
                            }
                        }
                    },
                ) { Text(if (opening) "正在打开微信…" else "发到微信") }
                fallback?.let { message ->
                    Text(message, style = MaterialTheme.typography.bodyMedium)
                    OutlinedButton(
                        onClick = { saveImage.launch("停车位置.png") },
                        enabled = image != null && !opening,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("保存图片") }
                }
            }
        }
    }
}

@Composable
private fun Notice(message: String) {
    Surface(shape = RoundedCornerShape(14.dp), color = MaterialTheme.colorScheme.secondaryContainer) {
        Text(message, Modifier.fillMaxWidth().padding(14.dp))
    }
}

@Composable
private fun FailedReport(report: PendingReport, onDismiss: (String) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(report.error.orEmpty(), modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
        TextButton(onClick = { onDismiss(report.reportId) }) { Text("清除提示") }
    }
}

private fun Context.hasPermission(permission: String): Boolean =
    ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED
