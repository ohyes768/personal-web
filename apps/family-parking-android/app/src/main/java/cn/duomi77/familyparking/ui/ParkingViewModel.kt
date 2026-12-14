package cn.duomi77.familyparking.ui

import android.app.Application
import android.location.Location
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cn.duomi77.familyparking.ParkingApplication
import cn.duomi77.familyparking.data.PendingReport
import cn.duomi77.familyparking.location.captureParkingLocation
import cn.duomi77.familyparking.data.Position
import cn.duomi77.familyparking.takeOnce
import cn.duomi77.familyparking.sync.ParkingUploadWorker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import retrofit2.HttpException
import java.time.Instant
import java.util.UUID

data class CaptureDraft(val vehicleId: String, val vehicleName: String, val fix: Location,
    val point: Position = Position(UUID.randomUUID().toString(), fix.latitude, fix.longitude,
        Instant.ofEpochMilli(fix.time).toString(), null),
)

class ParkingViewModel(application: Application) : AndroidViewModel(application) {
    private val repository = (application as ParkingApplication).repository
    val vehicles = repository.vehicles
    val selected = repository.selected
    val lastSync = repository.lastSync
    val queue = repository.queue
    val configured = repository.api != null

    private val _refreshing = MutableStateFlow(false)
    val refreshing = _refreshing.asStateFlow()
    private val _refreshFailed = MutableStateFlow(false)
    val refreshFailed = _refreshFailed.asStateFlow()
    private val _locating = MutableStateFlow(false)
    val locating = _locating.asStateFlow()
    private val _draft = MutableStateFlow<CaptureDraft?>(null)
    val draft = _draft.asStateFlow()
    private val _saving = MutableStateFlow<String?>(null)
    val saving = _saving.asStateFlow()
    private val _message = MutableStateFlow<String?>(null)
    val message = _message.asStateFlow()
    private var refreshJob: Job? = null
    private var captureJob: Job? = null
    private var selecting = false

    fun foreground() {
        refresh()
        if (configured) viewModelScope.launch {
            repository.scheduledIds().forEach { ParkingUploadWorker.schedule(getApplication(), it) }
        }
    }

    fun refresh() {
        if (!configured || refreshJob?.isActive == true) return
        refreshJob = viewModelScope.launch {
            _refreshing.value = true
            try {
                repository.refresh()
                _refreshFailed.value = false
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                _refreshFailed.value = true
            } finally {
                _refreshing.value = false
            }
        }
    }

    fun pick(id: String) {
        if (selecting) return
        selecting = true
        viewModelScope.launch {
            try {
                if (!repository.select(id)) notify("请联网后确认这辆车")
            } catch (error: CancellationException) {
                throw error
            } catch (error: HttpException) {
                notify(if (error.code() == 404) "服务上没有登记这辆车" else "暂时无法读取这辆车")
            } catch (_: Exception) {
                notify("暂时无法确认这辆车，请联网后再试")
            } finally {
                selecting = false
            }
        }
    }

    fun capture(vehicleId: String, vehicleName: String) {
        if (_locating.value) return
        _draft.value = null
        _locating.value = true
        captureJob = viewModelScope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                val fix = captureParkingLocation(getApplication())
                if (fix == null) notify("暂时无法定位，请检查定位开关或到开阔处重试")
                else _draft.value = CaptureDraft(vehicleId, vehicleName, fix)
            } catch (_: SecurityException) {
                notify("定位权限已关闭，请在系统设置中允许前台定位")
            } finally {
                if (captureJob == coroutineContext[Job]) _locating.value = false
            }
        }
        captureJob?.start()
    }

    fun discardDraft() {
        captureJob?.cancel()
        captureJob = null
        _locating.value = false
        _draft.value = null
    }

    fun adjustDraft(point: Position) {
        val current = _draft.value ?: return
        if (current.point.reportId == point.reportId) {
            _draft.compareAndSet(current, current.copy(point = point))
        }
    }

    fun saveDraft() {
        val draft = _draft.takeOnce() ?: return
        _saving.value = draft.vehicleId
        viewModelScope.launch {
            val point = draft.point
            val item = PendingReport(
                point.reportId, draft.vehicleId, point.latitude, point.longitude,
                point.capturedAt, draft.fix.time, point.note,
            )
            try {
                repository.registerPending(item)
                notify("已保存到本机，联网后自动同步")
                ParkingUploadWorker.schedule(getApplication(), item.reportId)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                notify("无法安排上报，请重新打开 App 后确认同步状态")
            } finally {
                _saving.compareAndSet(draft.vehicleId, null)
            }
        }
    }

    fun dismissFailed(id: String) {
        viewModelScope.launch { repository.dismiss(id) }
    }

    fun notify(message: String) {
        _message.value = message
    }

    fun consumeMessage(message: String) {
        _message.compareAndSet(message, null)
    }
}
