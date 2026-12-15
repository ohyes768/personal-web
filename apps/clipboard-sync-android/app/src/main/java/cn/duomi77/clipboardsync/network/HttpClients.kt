package cn.duomi77.clipboardsync.network

import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

object HttpClients {
    /**
     * Hardened defaults: no redirect following (a redirect could leak the Bearer token to
     * another host), default trust chain (never ignore certificates), modest timeouts.
     */
    fun create(): OkHttpClient =
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
}
