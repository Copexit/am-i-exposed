package exposed.ami.extras

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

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
}

/** Own provider class: the app already declares androidx FileProvider, and one class may appear once in a manifest. */
class ExtrasShareProvider : FileProvider()
