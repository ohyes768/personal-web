package cn.duomi77.familyparking.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import cn.duomi77.familyparking.ParkingApplication
import cn.duomi77.familyparking.data.PositionDto
import cn.duomi77.familyparking.isRetriableUpload
import retrofit2.HttpException
import java.io.IOException
import java.util.concurrent.TimeUnit

class ParkingUploadWorker(context: Context, parameters: WorkerParameters) :
    CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        val id = inputData.getString(REPORT_ID) ?: return Result.failure()
        val repository = (applicationContext as ParkingApplication).repository
        val report = repository.pending(id) ?: return Result.success()
        val api = repository.api ?: return Result.retry()
        val payload = PositionDto(
            id, report.latitude, report.longitude, report.capturedAt, report.note,
        )
        return try {
            val response = api.submit(report.vehicleId, payload)
            if (response.outcome !in setOf("applied", "duplicate", "stale")) {
                repository.markFailed(id, "服务返回了无法识别的上报结果")
                return Result.failure()
            }
            repository.finish(report, response.latest.position())
            Result.success()
        } catch (_: IOException) {
            Result.retry()
        } catch (error: HttpException) {
            if (isRetriableUpload(error.code())) return Result.retry()
            val message = when (error.code()) {
                404 -> "这辆车已不在车辆列表中"
                409 -> "上报编号与服务端记录冲突"
                422 -> "服务拒绝了记录，请检查手机时间后重新记录"
                else -> "上报失败（HTTP ${error.code()}）"
            }
            repository.markFailed(id, message)
            Result.failure()
        }
    }

    companion object {
        private const val REPORT_ID = "report_id"

        fun schedule(context: Context, reportId: String) {
            val request = OneTimeWorkRequestBuilder<ParkingUploadWorker>()
                .setInputData(workDataOf(REPORT_ID to reportId))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                "parking-upload-$reportId", ExistingWorkPolicy.KEEP, request,
            )
        }
    }
}
