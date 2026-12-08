# ProGuard / R8 rules for Blue Carbon MRV Android client
-keepattributes *Annotation*
-keepattributes Signature,InnerClasses,EnclosingMethod

# Keep Retrofit service interfaces and Gson network DTO field names
-keep class org.bluecarbon.mrv.data.api.** { *; }
-keep interface org.bluecarbon.mrv.data.api.** { *; }
-keepclassmembers class * {
    @com.google.gson.annotations.SerializedName <fields>;
}

# Keep Room entities, DAOs, and migrations
-keep class org.bluecarbon.mrv.data.db.** { *; }
-keepclassmembers class * {
    @androidx.room.* <methods>;
}

-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn retrofit2.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
