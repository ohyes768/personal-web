package cn.duomi77.familyparking

import android.app.Application
import androidx.room.Room
import cn.duomi77.familyparking.data.ParkingApi
import cn.duomi77.familyparking.data.ParkingDatabase
import cn.duomi77.familyparking.data.ParkingRepository
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory

class ParkingApplication : Application() {
    val repository: ParkingRepository by lazy {
        val database = Room.databaseBuilder(this, ParkingDatabase::class.java, "parking.db").build()
        val api = BuildConfig.PARKING_API_URL.takeIf { it.isNotBlank() }?.let { origin ->
            Retrofit.Builder()
                .baseUrl("$origin/")
                .addConverterFactory(GsonConverterFactory.create())
                .build()
                .create(ParkingApi::class.java)
        }
        ParkingRepository(this, database, api)
    }
}
