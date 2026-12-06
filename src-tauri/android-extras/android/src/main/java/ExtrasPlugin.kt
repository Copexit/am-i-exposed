package exposed.ami.extras

import android.app.Activity
import android.content.Context
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import android.webkit.WebView
import androidx.biometric.BiometricManager.Authenticators
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.net.Authenticator
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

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
    /** socks5:// or socks5h:// [user:pass@]host:port, as configured in the app; absent: direct */
    var proxy: String? = null
}

@InvokeArg
class ClipArgs {
    /** What the app copied: compared here, never returned to the page */
    var expected: String = ""
}

/** Only this repository's release files are downloaded. */
private const val RELEASES = "https://github.com/Copexit/am-i-exposed/releases/download/"

@InvokeArg
class PromptArgs {
    /** Prompt title, in the app's language */
    var title: String = "am-i.exposed"
}

@InvokeArg
class ProtectArgs {
    var on: Boolean = false
    var title: String = "am-i.exposed"
}

/** Encrypted store key: SharedPreferences name, Keystore alias prefix */
private const val STORE_PREFS = "ami-store"
private const val STORE_ALIAS = "ami-store-"
/** After a prompt, an auth-bound Keystore key can be used this long */
private const val AUTH_VALIDITY_S = 15

@TauriPlugin
class ExtrasPlugin(private val activity: Activity) : Plugin(activity) {

    // ---------- Encrypted store key and app lock ----------
    // The store key (32 random bytes, used by SQLCipher in Rust) is kept wrapped
    // (AES-GCM) by an Android Keystore key. With the app lock on, that Keystore key
    // needs biometric or device credential authentication from the last 15 s.

    private fun prefs() = activity.getSharedPreferences(STORE_PREFS, Context.MODE_PRIVATE)

    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun newWrappingKey(alias: String, auth: Boolean): SecretKey {
        val b = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
        if (auth) {
            b.setUserAuthenticationRequired(true)
            // A new fingerprint must not destroy the key (and the data with it)
            b.setInvalidatedByBiometricEnrollment(false)
            if (Build.VERSION.SDK_INT >= 30) {
                b.setUserAuthenticationParameters(AUTH_VALIDITY_S, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
            } else {
                @Suppress("DEPRECATION") b.setUserAuthenticationValidityDurationSeconds(AUTH_VALIDITY_S)
            }
        }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(b.build())
        return gen.generateKey()
    }

    /** Wraps the store key with a new Keystore key; the old one is deleted only once this is saved. */
    private fun wrap(storeKey: ByteArray, auth: Boolean) {
        val p = prefs()
        val old = p.getString("alias", null)
        val alias = STORE_ALIAS + System.currentTimeMillis()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        try {
            cipher.init(Cipher.ENCRYPT_MODE, newWrappingKey(alias, auth))
            val ct = cipher.doFinal(storeKey)
            val ok = p.edit()
                .putString("alias", alias)
                .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .putString("key", Base64.encodeToString(ct, Base64.NO_WRAP))
                .commit()
            if (!ok) throw java.io.IOException("Could not save the store key")
        } catch (e: Exception) {
            keystore().deleteEntry(alias)
            throw e
        }
        if (old != null) keystore().deleteEntry(old)
    }

    /** The store key; null when none was made yet. Throws UserNotAuthenticatedException while locked. */
    private fun unwrapKey(): ByteArray? {
        val p = prefs()
        val alias = p.getString("alias", null) ?: return null
        val key = keystore().getKey(alias, null) as? SecretKey ?: throw IllegalStateException("store key lost")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, Base64.decode(p.getString("iv", ""), Base64.NO_WRAP)))
        return cipher.doFinal(Base64.decode(p.getString("key", ""), Base64.NO_WRAP))
    }

    /** Biometric (strong) or device credential prompt; `onOk` runs on success, errors reject the invoke. */
    private fun prompt(invoke: Invoke, title: String, onOk: () -> Unit) {
        // BIOMETRIC_STRONG | DEVICE_CREDENTIAL is not supported on Android 9-10
        val allowed = if (Build.VERSION.SDK_INT >= 30) Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL
        else Authenticators.BIOMETRIC_WEAK or Authenticators.DEVICE_CREDENTIAL
        activity.runOnUiThread {
            val fa = activity as? FragmentActivity
            if (fa == null) {
                invoke.reject("unavailable")
                return@runOnUiThread
            }
            if (androidx.biometric.BiometricManager.from(activity).canAuthenticate(allowed) != androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS) {
                invoke.reject("no-credential")
                return@runOnUiThread
            }
            val info = BiometricPrompt.PromptInfo.Builder().setTitle(title).setAllowedAuthenticators(allowed).build()
            BiometricPrompt(fa, ContextCompat.getMainExecutor(activity), object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    try {
                        onOk()
                    } catch (e: Exception) {
                        invoke.reject(e.message ?: "failed")
                    }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    invoke.reject("auth")
                }
            }).authenticate(info)
        }
    }

    private fun resolveKey(invoke: Invoke, key: ByteArray) {
        val ret = JSObject()
        ret.put("key", key.joinToString("") { "%02x".format(it) })
        invoke.resolve(ret)
    }

    /** The store key (hex), made on first use; prompts first when the app lock protects it. */
    @Command
    fun unwrap(invoke: Invoke) {
        val args = invoke.parseArgs(PromptArgs::class.java)
        try {
            val key = unwrapKey() ?: ByteArray(32).also {
                SecureRandom().nextBytes(it)
                wrap(it, false)
            }
            resolveKey(invoke, key)
        } catch (e: UserNotAuthenticatedException) {
            prompt(invoke, args.title) { resolveKey(invoke, unwrapKey() ?: throw IllegalStateException("no store key")) }
        } catch (e: Exception) {
            // KeyPermanentlyInvalidatedException (screen lock removed) and the like: the data is gone
            invoke.reject("invalidated")
        }
    }

    /** App lock: a prompt, nothing else. */
    @Command
    fun authenticate(invoke: Invoke) {
        val args = invoke.parseArgs(PromptArgs::class.java)
        prompt(invoke, args.title) { invoke.resolve() }
    }

    /** App lock on or off: after a prompt, rewraps the store key with a Keystore key that needs (or not) authentication. */
    @Command
    fun protect(invoke: Invoke) {
        val args = invoke.parseArgs(ProtectArgs::class.java)
        prompt(invoke, args.title) {
            val key = unwrapKey() ?: throw IllegalStateException("no store key")
            wrap(key, args.on)
            invoke.resolve()
        }
    }

    /** Wipe all data: the Keystore key and the wrapped store key. */
    @Command
    fun wipe(invoke: Invoke) {
        val ks = keystore()
        for (alias in ks.aliases().toList()) if (alias.startsWith(STORE_ALIAS)) ks.deleteEntry(alias)
        prefs().edit().clear().commit()
        invoke.resolve()
    }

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
    /** Bytes of the update download so far, and its size (-1 unknown), for the progress bar. */
    @Volatile private var dlDone = 0L
    @Volatile private var dlTotal = -1L

    @Command
    fun progress(invoke: Invoke) {
        val ret = JSObject()
        ret.put("done", dlDone)
        ret.put("total", dlTotal)
        invoke.resolve(ret)
    }

    @Command
    fun download(invoke: Invoke) {
        val args = invoke.parseArgs(DownloadArgs::class.java)
        if (!args.url.startsWith(RELEASES) || !Regex("^[0-9a-fA-F]{64}$").matches(args.sha256)) {
            invoke.reject("Invalid update source")
            return
        }
        Thread {
            val file = updateFile()
            dlDone = 0L
            dlTotal = -1L
            try {
                file.parentFile?.mkdirs()
                file.delete()
                val proxy = args.proxy?.let {
                    val u = Uri.parse(it)
                    // Built-in Tor: user:pass@ (RFC 1929), answered by Java's SOCKS client
                    // through the default Authenticator, only for this proxy host and port
                    val info = u.userInfo?.split(":", limit = 2)
                    if (info?.size == 2) {
                        val pw = PasswordAuthentication(info[0], info[1].toCharArray())
                        Authenticator.setDefault(object : Authenticator() {
                            override fun getPasswordAuthentication() =
                                if (requestingProtocol == "SOCKS5" && requestingHost == u.host && requestingPort == u.port) pw else null
                        })
                    }
                    Proxy(Proxy.Type.SOCKS, InetSocketAddress.createUnresolved(u.host, u.port))
                } ?: Proxy.NO_PROXY
                // Redirects (github.com to its download host) are followed through the same proxy
                val conn = URL(args.url).openConnection(proxy) as HttpURLConnection
                conn.connectTimeout = 30_000
                conn.readTimeout = 60_000
                val digest = MessageDigest.getInstance("SHA-256")
                try {
                    if (conn.responseCode != 200) throw java.io.IOException("HTTP ${conn.responseCode}")
                    dlTotal = conn.contentLengthLong
                    conn.inputStream.use { input ->
                        file.outputStream().use { out ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                digest.update(buf, 0, n)
                                out.write(buf, 0, n)
                                dlDone += n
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
        // INSTALL_PACKAGE, not VIEW: only the system installer takes it, so no "open with" chooser
        // listing other apps that claim .apk files
        @Suppress("DEPRECATION")
        val intent = Intent(Intent.ACTION_INSTALL_PACKAGE)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        ret.put("needsPermission", false)
        activity.runOnUiThread {
            activity.startActivity(intent)
            invoke.resolve(ret)
        }
    }

    /** bitcoin: link from the activity alias (exposed.ami.app.BitcoinUriHandler), until the page takes it */
    private var pendingLink: String? = null

    override fun load(webView: WebView) {
        super.load(webView)
        takeLink(activity.intent)
    }

    override fun onNewIntent(intent: Intent) {
        takeLink(intent)
    }

    private fun takeLink(intent: Intent?) {
        val data = intent?.data ?: return
        if (intent.action == Intent.ACTION_VIEW && data.scheme.equals("bitcoin", ignoreCase = true)) {
            pendingLink = data.toString()
        }
    }

    /** The pending bitcoin: link, once (null when none). */
    @Command
    fun link(invoke: Invoke) {
        val ret = JSObject()
        ret.put("url", pendingLink)
        pendingLink = null
        invoke.resolve(ret)
    }

    /**
     * Settings switch for bitcoin: links. The intent filter lives on an activity alias
     * that the manifest declares disabled, so the app never registers for them unasked.
     */
    @Command
    fun linkhandler(invoke: Invoke) {
        val args = invoke.parseArgs(SecureArgs::class.java)
        val state = if (args.on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        activity.packageManager.setComponentEnabledSetting(
            ComponentName(activity.packageName, "exposed.ami.app.BitcoinUriHandler"),
            state,
            PackageManager.DONT_KILL_APP,
        )
        invoke.resolve()
    }

    /**
     * Clears the clipboard if it still holds what the app copied (compared here, like the
     * desktop's clipboard_clear_if). Only while the app is in front: Android allows
     * clipboard access to the focused app only.
     */
    @Command
    fun clipclear(invoke: Invoke) {
        val args = invoke.parseArgs(ClipArgs::class.java)
        val ret = JSObject()
        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val current = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
        val same = args.expected.isNotEmpty() && current == args.expected
        if (same) {
            if (Build.VERSION.SDK_INT >= 28) cm.clearPrimaryClip() else cm.setPrimaryClip(ClipData.newPlainText("", ""))
        }
        ret.put("cleared", same)
        invoke.resolve(ret)
    }
}

/** Own provider class: the app already declares androidx FileProvider, and one class may appear once in a manifest. */
class ExtrasShareProvider : FileProvider()
