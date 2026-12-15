plugins {
    id("com.android.application") version "8.11.1"
    kotlin("android") version "2.2.21"
}
android {
    namespace = "local.clipprobe"
    compileSdk = 35
    defaultConfig {
        minSdk = 31
        targetSdk = 35
        versionCode = 2
        versionName = "0.2"
    }
}
android.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
kotlin.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
