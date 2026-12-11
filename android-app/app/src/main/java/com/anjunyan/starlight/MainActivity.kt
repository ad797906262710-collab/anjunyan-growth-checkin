package com.anjunyan.starlight

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URLDecoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : ComponentActivity() {

    companion object {
        private const val HOME_URL =
            "https://ad797906262710-collab.github.io/anjunyan-growth-checkin/"
        private const val ALLOWED_HOST = "ad797906262710-collab.github.io"
        private const val ALLOWED_PATH_PREFIX = "/anjunyan-growth-checkin"
        private const val BACK_PRESS_EXIT_WINDOW_MS = 2000L
        private const val SPLASH_MAX_HOLD_MS = 4500L
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var offlineOverlay: FrameLayout
    private lateinit var splashOverlay: LinearLayout
    private lateinit var retryButton: TextView

    private val mainHandler = Handler(Looper.getMainLooper())
    private var currentTargetUrl: String = HOME_URL
    private var hasMainFrameError: Boolean = false
    private var splashDismissed: Boolean = false
    private var lastBackPressedAt: Long = 0L

    private var pendingAudioPermissionRequest: PermissionRequest? = null
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null

    private val splashTimeoutRunnable = Runnable {
        if (!hasMainFrameError) {
            dismissSplash()
        }
    }

    private val audioPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val request = pendingAudioPermissionRequest
        pendingAudioPermissionRequest = null
        if (request != null) {
            if (granted) {
                request.grant(request.resources)
            } else {
                request.deny()
                Toast.makeText(this, R.string.mic_permission_denied, Toast.LENGTH_LONG).show()
            }
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = pendingFilePathCallback
        pendingFilePathCallback = null
        if (callback == null) return@registerForActivityResult

        val uris = extractSelectedUris(result.resultCode, result.data)
        callback.onReceiveValue(uris)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureSystemBars()
        setContentView(R.layout.activity_main)

        rootContainer = findViewById(R.id.rootContainer)
        webView = findViewById(R.id.webView)
        offlineOverlay = findViewById(R.id.offlineOverlay)
        splashOverlay = findViewById(R.id.splashOverlay)
        retryButton = findViewById(R.id.retryButton)

        applySafeAreaInsets()
        configureWebView()
        setupBackNavigation()

        retryButton.setOnClickListener {
            retryLoad()
        }

        currentTargetUrl = extractTargetUrl(intent)
        mainHandler.postDelayed(splashTimeoutRunnable, SPLASH_MAX_HOLD_MS)
        loadTargetUrl(currentTargetUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val incomingUrl = extractTargetUrl(intent)
        if (incomingUrl != currentTargetUrl || intent.data != null) {
            currentTargetUrl = incomingUrl
            loadTargetUrl(currentTargetUrl)
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
        webView.onPause()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(splashTimeoutRunnable)
        pendingAudioPermissionRequest?.deny()
        pendingAudioPermissionRequest = null
        pendingFilePathCallback?.onReceiveValue(null)
        pendingFilePathCallback = null
        CookieManager.getInstance().flush()
        webView.stopLoading()
        webView.removeJavascriptInterface("StarlightNative")
        webView.destroy()
        super.onDestroy()
    }

    private fun configureSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val warmLinen = ContextCompat.getColor(this, R.color.warm_linen_bg)
        @Suppress("DEPRECATION")
        window.statusBarColor = warmLinen
        @Suppress("DEPRECATION")
        window.navigationBarColor = warmLinen

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }

        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = true
        controller.isAppearanceLightNavigationBars = true
    }

    private fun applySafeAreaInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            windowInsets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val warmLinen = ContextCompat.getColor(this, R.color.warm_linen_bg)
        webView.setBackgroundColor(warmLinen)
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        @Suppress("DEPRECATION")
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.cacheMode = resolveCacheMode()

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(StarlightJsBridge(), "StarlightNative")
        webView.webViewClient = createWebViewClient()
        webView.webChromeClient = createWebChromeClient()
        webView.setDownloadListener(createDownloadListener())
    }

    private fun createWebViewClient(): WebViewClient {
        return object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase(Locale.US) ?: return false

                if (scheme == "http" || scheme == "https") {
                    val host = uri.host?.lowercase(Locale.US) ?: ""
                    if (isInAppHost(host)) {
                        return false
                    }
                    openExternalUri(uri)
                    return true
                }

                if (scheme == "blob" || scheme == "data" || scheme == "about") {
                    return false
                }

                openExternalUri(uri)
                return true
            }

            override fun onPageStarted(
                view: WebView?,
                url: String?,
                favicon: android.graphics.Bitmap?
            ) {
                super.onPageStarted(view, url, favicon)
                hasMainFrameError = false
                webView.settings.cacheMode = resolveCacheMode()
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                if (!hasMainFrameError) {
                    showWebContent()
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!hasMainFrameError) {
                    injectDownloadNameHook()
                    showWebContent()
                    CookieManager.getInstance().flush()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    hasMainFrameError = true
                    showOfflineState()
                }
            }
        }
    }

    private fun createWebChromeClient(): WebChromeClient {
        return object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                super.onProgressChanged(view, newProgress)
                if (newProgress >= 88 && !hasMainFrameError) {
                    dismissSplash()
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val resources = request.resources ?: emptyArray()
                val wantsAudio = resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                if (!wantsAudio) {
                    runOnUiThread { request.deny() }
                    return
                }

                runOnUiThread {
                    val hasMicPermission = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.RECORD_AUDIO
                    ) == PackageManager.PERMISSION_GRANTED

                    if (hasMicPermission) {
                        request.grant(resources)
                    } else {
                        pendingAudioPermissionRequest?.deny()
                        pendingAudioPermissionRequest = request
                        audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                super.onPermissionRequestCanceled(request)
                if (pendingAudioPermissionRequest === request) {
                    pendingAudioPermissionRequest = null
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFilePathCallback?.onReceiveValue(null)
                pendingFilePathCallback = filePathCallback

                val acceptTypes = fileChooserParams?.acceptTypes
                    ?.filter { it.isNotBlank() }
                    ?: emptyList()

                val isAudioOnly = acceptTypes.isNotEmpty() && acceptTypes.all { type ->
                    val lower = type.lowercase(Locale.US)
                    lower.startsWith("audio/") ||
                        lower in listOf(".mp3", ".m4a", ".wav", ".aac", ".ogg", ".webm")
                }

                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    // Use "*/*" for JSON/general files so Chinese OEM pickers never gray out .json
                    type = if (isAudioOnly) "audio/*" else "*/*"
                    if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }

                return try {
                    fileChooserLauncher.launch(
                        Intent.createChooser(intent, getString(R.string.file_chooser_title))
                    )
                    true
                } catch (_: ActivityNotFoundException) {
                    pendingFilePathCallback?.onReceiveValue(null)
                    pendingFilePathCallback = null
                    false
                }
            }
        }
    }

    private fun createDownloadListener(): DownloadListener {
        return DownloadListener { url, _, contentDisposition, mimetype, _ ->
            if (url.isNullOrBlank()) return@DownloadListener
            val guessedName = guessDownloadFileName(url, contentDisposition, mimetype)

            when {
                url.startsWith("blob:", ignoreCase = true) -> {
                    fetchBlobAndSave(url, guessedName, mimetype ?: "application/json")
                }

                url.startsWith("data:", ignoreCase = true) -> {
                    handleDataUrlDownload(url, guessedName, mimetype)
                }

                url.startsWith("http://", ignoreCase = true) ||
                    url.startsWith("https://", ignoreCase = true) -> {
                    enqueueSystemDownload(url, guessedName, mimetype)
                }
            }
        }
    }

    private fun injectDownloadNameHook() {
        val script = """
            (function() {
                if (window.__starlightDownloadHooked) return;
                window.__starlightDownloadHooked = true;
                var origClick = HTMLAnchorElement.prototype.click;
                HTMLAnchorElement.prototype.click = function() {
                    try {
                        if (this && this.download) {
                            window.__starlightLastDownloadName = String(this.download);
                        }
                    } catch (e) {}
                    return origClick.apply(this, arguments);
                };
                document.addEventListener('click', function(ev) {
                    try {
                        var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
                        if (a && a.download) {
                            window.__starlightLastDownloadName = String(a.download);
                        }
                    } catch (e) {}
                }, true);
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun fetchBlobAndSave(blobUrl: String, fallbackName: String, fallbackMime: String) {
        val safeUrlJson = JSONObject.quote(blobUrl)
        val safeNameJson = JSONObject.quote(fallbackName)
        val safeMimeJson = JSONObject.quote(fallbackMime)
        val script = """
            (function() {
                var targetUrl = $safeUrlJson;
                var fileName = window.__starlightLastDownloadName || $safeNameJson;
                var fallbackMime = $safeMimeJson;
                fetch(targetUrl)
                    .then(function(resp) { return resp.blob(); })
                    .then(function(blob) {
                        var reader = new FileReader();
                        reader.onloadend = function() {
                            var result = String(reader.result || '');
                            var comma = result.indexOf(',');
                            var base64 = comma >= 0 ? result.slice(comma + 1) : result;
                            if (window.StarlightNative && window.StarlightNative.saveExportedFile) {
                                window.StarlightNative.saveExportedFile(
                                    fileName,
                                    blob.type || fallbackMime,
                                    base64
                                );
                            }
                        };
                        reader.readAsDataURL(blob);
                    })
                    .catch(function() {
                        if (window.StarlightNative && window.StarlightNative.notifyExportFailed) {
                            window.StarlightNative.notifyExportFailed();
                        }
                    });
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun handleDataUrlDownload(dataUrl: String, fallbackName: String, fallbackMime: String?) {
        val commaIndex = dataUrl.indexOf(',')
        if (commaIndex <= 5) {
            Toast.makeText(this, R.string.export_failed, Toast.LENGTH_SHORT).show()
            return
        }
        val header = dataUrl.substring(5, commaIndex)
        val payload = dataUrl.substring(commaIndex + 1)
        val mime = header.substringBefore(';').ifBlank { fallbackMime ?: "application/octet-stream" }
        val bytes = try {
            if (header.contains(";base64", ignoreCase = true)) {
                Base64.decode(payload, Base64.DEFAULT)
            } else {
                URLDecoder.decode(payload, "UTF-8").toByteArray(Charsets.UTF_8)
            }
        } catch (_: Exception) {
            null
        }
        if (bytes == null) {
            Toast.makeText(this, R.string.export_failed, Toast.LENGTH_SHORT).show()
            return
        }
        saveBytesToDownloads(fallbackName, mime, bytes)
    }

    private fun enqueueSystemDownload(url: String, fileName: String, mimetype: String?) {
        try {
            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(fileName)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                if (!mimetype.isNullOrBlank()) {
                    setMimeType(mimetype)
                }
                val cookies = CookieManager.getInstance().getCookie(url)
                if (!cookies.isNullOrBlank()) {
                    addRequestHeader("Cookie", cookies)
                }
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
            }
            val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            dm.enqueue(request)
            Toast.makeText(this, getString(R.string.export_success, fileName), Toast.LENGTH_LONG).show()
        } catch (_: Exception) {
            openExternalUri(Uri.parse(url))
        }
    }

    private fun saveBytesToDownloads(rawFileName: String, mimeType: String, bytes: ByteArray) {
        val safeName = sanitizeFileName(rawFileName, mimeType)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val resolver = contentResolver
                val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("MediaStore insert returned null")
                resolver.openOutputStream(itemUri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                } ?: throw IllegalStateException("Cannot open output stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(itemUri, values, null, null)
            } else {
                val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
                if (!dir.exists()) dir.mkdirs()
                val outFile = File(dir, safeName)
                FileOutputStream(outFile).use { out ->
                    out.write(bytes)
                    out.flush()
                }
            }
            runOnUiThread {
                Toast.makeText(
                    this,
                    getString(R.string.export_success, safeName),
                    Toast.LENGTH_LONG
                ).show()
            }
        } catch (_: Exception) {
            runOnUiThread {
                Toast.makeText(this, R.string.export_failed, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (offlineOverlay.visibility == View.VISIBLE) {
                    handleDoubleBackExit()
                    return
                }

                val closeModalScript = """
                    (function() {
                        try {
                            var pm = document.getElementById('promptModal');
                            if (pm && pm.open) {
                                if (typeof closePrompt === 'function') { closePrompt(null); } else { pm.close(); }
                                return 'closed';
                            }
                            var m = document.getElementById('modal');
                            if (m && m.open) {
                                var cb = document.getElementById('closeModal');
                                if (cb) { cb.click(); } else { m.close(); }
                                return 'closed';
                            }
                            var openDialogs = document.querySelectorAll('dialog[open]');
                            if (openDialogs.length > 0) {
                                openDialogs[openDialogs.length - 1].close();
                                return 'closed';
                            }
                            var shown = document.querySelectorAll(
                                '#modalBackdrop.show, #settingsModal.show, .modal-backdrop.show, .modal.show, .drawer.open, [role="dialog"].show'
                            );
                            if (shown.length > 0) {
                                shown.forEach(function(el) {
                                    el.classList.remove('show', 'open');
                                });
                                return 'closed';
                            }
                        } catch (e) {}
                        return 'none';
                    })();
                """.trimIndent()

                webView.evaluateJavascript(closeModalScript) { rawResult ->
                    val cleaned = rawResult?.trim()?.trim('"') ?: "none"
                    if (cleaned == "closed") {
                        return@evaluateJavascript
                    }
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        handleDoubleBackExit()
                    }
                }
            }
        })
    }

    private fun handleDoubleBackExit() {
        val now = System.currentTimeMillis()
        if (now - lastBackPressedAt <= BACK_PRESS_EXIT_WINDOW_MS) {
            finish()
        } else {
            lastBackPressedAt = now
            Toast.makeText(this, R.string.press_back_again, Toast.LENGTH_SHORT).show()
        }
    }

    private fun loadTargetUrl(url: String) {
        hasMainFrameError = false
        webView.settings.cacheMode = resolveCacheMode()
        webView.loadUrl(url)
    }

    private fun retryLoad() {
        offlineOverlay.visibility = View.GONE
        webView.visibility = View.VISIBLE
        hasMainFrameError = false
        webView.settings.cacheMode = resolveCacheMode()
        if (webView.url.isNullOrBlank() || webView.url == "about:blank") {
            webView.loadUrl(currentTargetUrl)
        } else {
            webView.reload()
        }
    }

    private fun showWebContent() {
        offlineOverlay.visibility = View.GONE
        webView.visibility = View.VISIBLE
        dismissSplash()
    }

    private fun showOfflineState() {
        mainHandler.removeCallbacks(splashTimeoutRunnable)
        splashDismissed = true
        splashOverlay.visibility = View.GONE
        webView.visibility = View.INVISIBLE
        offlineOverlay.visibility = View.VISIBLE
    }

    private fun dismissSplash() {
        if (splashDismissed) return
        splashDismissed = true
        mainHandler.removeCallbacks(splashTimeoutRunnable)
        splashOverlay.animate()
            .alpha(0f)
            .setDuration(260L)
            .withEndAction {
                splashOverlay.visibility = View.GONE
                splashOverlay.alpha = 1f
            }
            .start()
    }

    private fun extractTargetUrl(intent: Intent?): String {
        val data = intent?.data ?: return HOME_URL
        val scheme = data.scheme?.lowercase(Locale.US)
        val host = data.host?.lowercase(Locale.US)
        val path = data.path ?: ""
        return if (scheme == "https" && host == ALLOWED_HOST && path.startsWith(ALLOWED_PATH_PREFIX)) {
            data.toString()
        } else {
            HOME_URL
        }
    }

    private fun isInAppHost(host: String): Boolean {
        return host == ALLOWED_HOST ||
            host.endsWith(".tcloudbase.com") ||
            host.endsWith(".qcloud.com") ||
            host.endsWith(".tencentcloudapi.com") ||
            host.endsWith(".tcb-api.tencentcloudapi.com")
    }

    private fun isNetworkAvailable(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return true
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun resolveCacheMode(): Int {
        return if (isNetworkAvailable()) {
            WebSettings.LOAD_DEFAULT
        } else {
            WebSettings.LOAD_CACHE_ELSE_NETWORK
        }
    }

    private fun openExternalUri(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: ActivityNotFoundException) {
            // No handler installed on device; ignore gracefully.
        }
    }

    private fun extractSelectedUris(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != Activity.RESULT_OK || data == null) return null
        val clipData = data.clipData
        if (clipData != null && clipData.itemCount > 0) {
            val list = ArrayList<Uri>(clipData.itemCount)
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { list.add(it) }
            }
            if (list.isNotEmpty()) return list.toTypedArray()
        }
        val single = data.data
        return if (single != null) arrayOf(single) else null
    }

    private fun guessDownloadFileName(
        url: String,
        contentDisposition: String?,
        mimetype: String?
    ): String {
        val dateStamp = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val defaultName = "安隽言一家星光手账备份-$dateStamp.json"
        if (url.startsWith("blob:", ignoreCase = true) || url.startsWith("data:", ignoreCase = true)) {
            return defaultName
        }
        return try {
            URLUtil.guessFileName(url, contentDisposition, mimetype).ifBlank { defaultName }
        } catch (_: Exception) {
            defaultName
        }
    }

    private fun sanitizeFileName(raw: String, mimeType: String): String {
        val cleaned = raw.trim().replace(Regex("[\\\\/:*?\"<>|]"), "_")
        if (cleaned.isNotBlank()) return cleaned
        val dateStamp = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val ext = if (mimeType.contains("json", ignoreCase = true)) "json" else "bin"
        return "安隽言一家星光手账备份-$dateStamp.$ext"
    }

    inner class StarlightJsBridge {
        @JavascriptInterface
        fun saveExportedFile(fileName: String?, mimeType: String?, base64Data: String?) {
            if (base64Data.isNullOrBlank()) {
                notifyExportFailed()
                return
            }
            val bytes = try {
                Base64.decode(base64Data, Base64.DEFAULT)
            } catch (_: Exception) {
                null
            }
            if (bytes == null) {
                notifyExportFailed()
                return
            }
            val resolvedMime = mimeType?.ifBlank { "application/json" } ?: "application/json"
            val resolvedName = fileName?.ifBlank { "" } ?: ""
            saveBytesToDownloads(resolvedName, resolvedMime, bytes)
        }

        @JavascriptInterface
        fun notifyExportFailed() {
            runOnUiThread {
                Toast.makeText(this@MainActivity, R.string.export_failed, Toast.LENGTH_SHORT).show()
            }
        }
    }
}
