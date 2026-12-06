package exposed.ami.extras

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URL
import java.security.MessageDigest

@InvokeArg
class ShareArgs {
    /** File content, base64; absent: share only the text */
    var data: String? = null
    var filename: String = "am-i-exposed"
    var mime: String = "text/plain"
    var text: String? = null
}

@InvokeArg
class SecureArgs {
    var on: Boolean = false
}

@InvokeArg
class DownloadArgs {
    var url: String = ""
    /** Expected SHA-256 (hex), from the release's SHA256SUMS */
    var sha256: String = ""
    /** socks5:// or socks5h:// host:port, as configured in the app; absent: direct */
    var proxy: String? = null
}

/** Only this repository's release files are downloaded. */
private const val RELEASES = "https://github.com/Copexit/am-i-exposed/releases/download/"

@TauriPlugin
class ExtrasPlugin(private val activity: Activity) : Plugin(activity) {

    /** System share sheet. A file goes through the cache and a read grant to the picked app only. */
    @Command
    fun share(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        val intent = Intent(Intent.ACTION_SEND)
        val data = args.data
        if (data != null) {
            val dir = File(activity.cacheDir, "share")
            // One shared file at a time: nothing piles up in the cache
            dir.deleteRecursively()
            dir.mkdirs()
            val name = File(args.filename).name.ifEmpty { "am-i-exposed" }
            val file = File(dir, name)
            file.writeBytes(Base64.decode(data, Base64.DEFAULT))
            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".extras.share", file)
            intent.type = args.mime
            intent.putExtra(Intent.EXTRA_STREAM, uri)
            intent.clipData = ClipData.newRawUri(name, uri)
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } else {
            intent.type = "text/plain"
        }
        args.text?.let { intent.putExtra(Intent.EXTRA_TEXT, it) }
        activity.runOnUiThread {
            activity.startActivity(Intent.createChooser(intent, null))
            invoke.resolve()
        }
    }

    /** Privacy screen: blank in recent apps and no screenshots or screen recording. */
    @Command
    fun secure(invoke: Invoke) {
        val args = invoke.parseArgs(SecureArgs::class.java)
        activity.runOnUiThread {
            if (args.on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            invoke.resolve()
        }
    }

    /** Light confirmation tick (copy, sheet dismissed). Follows the system haptics setting; no permission. */
    @Command
    fun tick(invoke: Invoke) {
        activity.runOnUiThread {
            val effect = if (android.os.Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.KEYBOARD_TAP
            activity.window.decorView.performHapticFeedback(effect)
            invoke.resolve()
        }
    }

    private fun updateFile() = File(File(activity.cacheDir, "update"), "am-i-exposed-update.apk")

    /**
     * Package that installed the app (a store hides the in-app update check). Also drops a
     * leftover update APK: at startup it is either installed or abandoned.
     */
    @Command
    fun installer(invoke: Invoke) {
        updateFile().delete()
        val pm = activity.packageManager
        val name = try {
            if (Build.VERSION.SDK_INT >= 30) pm.getInstallSourceInfo(activity.packageName).installingPackageName
            else @Suppress("DEPRECATION") pm.getInstallerPackageName(activity.packageName)
        } catch (e: Exception) {
            null
        }
        val ret = JSObject()
        ret.put("installer", name ?: "")
        invoke.resolve(ret)
    }

    /**
     * Downloads the update APK into the cache, through the app's SOCKS proxy when one is set
     * (the host name is resolved by the proxy, as with socks5h), and keeps it only if its
     * SHA-256 matches. Streamed to disk: the APK never passes through the webview.
     */
    @Command
    fun download(invoke: Invoke) {
        val args = invoke.parseArgs(DownloadArgs::class.java)
        if (!args.url.startsWith(RELEASES) || !Regex("^[0-9a-fA-F]{64}$").matches(args.sha256)) {
            invoke.reject("Invalid update source")
            return
        }
        Thread {
            val file = updateFile()
            try {
                file.parentFile?.mkdirs()
                file.delete()
                val proxy = args.proxy?.let {
                    val u = Uri.parse(it)
                    Proxy(Proxy.Type.SOCKS, InetSocketAddress.createUnresolved(u.host, u.port))
                } ?: Proxy.NO_PROXY
                // Redirects (github.com to its download host) are followed through the same proxy
                val conn = URL(args.url).openConnection(proxy) as HttpURLConnection
                conn.connectTimeout = 30_000
                conn.readTimeout = 60_000
                val digest = MessageDigest.getInstance("SHA-256")
                try {
                    if (conn.responseCode != 200) throw java.io.IOException("HTTP ${conn.responseCode}")
                    conn.inputStream.use { input ->
                        file.outputStream().use { out ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                digest.update(buf, 0, n)
                                out.write(buf, 0, n)
                            }
                        }
                    }
                } finally {
                    conn.disconnect()
                }
                val hex = digest.digest().joinToString("") { "%02x".format(it) }
                if (!hex.equals(args.sha256, ignoreCase = true)) {
                    file.delete()
                    invoke.reject("SHA-256 mismatch")
                    return@Thread
                }
                invoke.resolve()
            } catch (e: Exception) {
                file.delete()
                invoke.reject(e.message ?: "Download failed")
            }
        }.start()
    }

    /**
     * Hands the downloaded APK to the system package installer, which refuses it unless it
     * is signed with the installed app's key. Without the "install unknown apps" permission,
     * opens that settings screen instead and reports needsPermission.
     */
    @Command
    fun install(invoke: Invoke) {
        val file = updateFile()
        if (!file.exists()) {
            invoke.reject("No downloaded update")
            return
        }
        val ret = JSObject()
        if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
            ret.put("needsPermission", true)
            activity.runOnUiThread {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.packageName)))
                invoke.resolve(ret)
            }
            return
        }
        val uri = FileProvider.getUriForFile(activity, activity.packageName + ".extras.share", file)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        ret.put("needsPermission", false)
        activity.runOnUiThread {
            activity.startActivity(intent)
            invoke.resolve(ret)
        }
    }
}

/** Own provider class: the app already declares androidx FileProvider, and one class may appear once in a manifest. */
class ExtrasShareProvider : FileProvider()
