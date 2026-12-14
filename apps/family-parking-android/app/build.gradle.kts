import java.net.URI
import java.util.Properties

plugins {
    id("com.android.application") version "8.11.1"
    kotlin("android") version "2.2.21"
    kotlin("plugin.compose") version "2.2.21"
    kotlin("kapt") version "2.2.21"
}

val local = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.isFile) file.inputStream().use(::load)
}
fun setting(name: String): String =
    providers.gradleProperty(name).orNull ?: local.getProperty(name, "")
fun String.asJavaString() = "\"" + replace("\\", "\\\\").replace("\"", "\\\"") + "\""

val server = setting("parkingApiUrl").trim().trimEnd('/')
if (server.isNotEmpty()) {
    val url = URI(server)
    require(url.scheme == "https" && url.host != null && url.userInfo == null &&
        url.query == null && url.fragment == null && url.path.isEmpty()) {
        "parkingApiUrl must be an HTTPS origin, for example https://nas.example.com:9443"
    }
}
val amapKey = setting("parkingAmapKey").trim()

android {
    namespace = "cn.duomi77.familyparking"
    compileSdk = 35

    defaultConfig {
        applicationId = "cn.duomi77.familyparking"
        // AMap ships ARM libraries only. Mixed ABIs make x86 emulators select an incomplete set.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "PARKING_API_URL", server.asJavaString())
        buildConfigField("boolean", "HAS_AMAP_KEY", amapKey.isNotEmpty().toString())
        buildConfigField("String", "Q5_PLATE", setting("parkingQ5Plate").asJavaString())
        buildConfigField("String", "LEXUS_PLATE", setting("parkingLexusPlate").asJavaString())
        buildConfigField("String", "T03_PLATE", setting("parkingT03Plate").asJavaString())
        manifestPlaceholders["parkingAmapKey"] = amapKey
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
kotlin { jvmToolchain(17) }
kapt { arguments { arg("room.schemaLocation", "${projectDir}/schemas") } }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.05.01"))
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.1")
    implementation("androidx.datastore:datastore-preferences:1.1.7")
    implementation("androidx.room:room-runtime:2.7.2")
    implementation("androidx.room:room-ktx:2.7.2")
    kapt("androidx.room:room-compiler:2.7.2")
    implementation("androidx.work:work-runtime-ktx:2.10.2")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.retrofit2:retrofit:2.11.0")
    implementation("com.squareup.retrofit2:converter-gson:2.11.0")
    implementation("com.amap.api:3dmap-location-search:11.3.100_loc11.3.101_sea9.8.1")
    testImplementation("junit:junit:4.13.2")
}
