# ProGuard / R8 rules for Blue Carbon MRV Android client
-keepattributes Signature,InnerClasses,EnclosingMethod,*Annotation*

# Room entities and DAOs
-keepclassmembers class * {
    @androidx.room.* <methods>;
}
-keep class org.bluecarbon.mrv.data.db.** { *; }

# Gson serialization/deserialization DTOs
-keep class org.bluecarbon.mrv.data.api.** { *; }
-keepclassmembers class org.bluecarbon.mrv.data.api.** { *; }
-keepclassmembers,allowobfuscation class * {
    @com.google.gson.annotations.SerializedName <fields>;
}

# Retrofit service interface & OkHttp
-keep interface org.bluecarbon.mrv.data.api.MrvApiService { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn retrofit2.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
