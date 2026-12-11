# Keep WebView JavaScript bridge methods intact under R8 minification
-keepclassmembers class com.anjunyan.starlight.MainActivity$StarlightJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
