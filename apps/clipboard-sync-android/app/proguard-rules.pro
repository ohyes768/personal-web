# kotlinx.serialization
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** { *** Companion; }
-keepclasseswithmembers class kotlinx.serialization.json.** { kotlinx.serialization.KSerializer serializer(...); }
-keep,includedescriptorclasses class cn.duomi77.clipboardsync.**$$serializer { *; }
-keepclassmembers class cn.duomi77.clipboardsync.** { *** Companion; }
-keepclasseswithmembers class cn.duomi77.clipboardsync.** { kotlinx.serialization.KSerializer serializer(...); }
