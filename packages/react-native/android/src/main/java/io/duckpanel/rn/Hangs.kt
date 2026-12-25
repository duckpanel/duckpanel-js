package io.duckpanel.rn

import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The UI-thread watchdog. While an activity is visible a thread posts a tick to the main looper
 * every 100 ms. A tick that runs late is a hang: its duration goes to JavaScript when the main
 * thread recovers. Once a hang reaches `errorMs` the main thread's stack is saved to disk, so a run
 * killed during the hang leaves it for the next launch; on recovery it goes to JavaScript with the
 * duration and the file is removed. Nothing is measured under a debugger.
 */
internal object Hangs {
  private val main = Handler(Looper.getMainLooper())
  private var emit: ((Long, String?) -> Unit)? = null
  private var errorMs = 2000L
  private var file: File? = null
  private var generation = 0
  private var foreground = false
  private var pending: Long? = null
  private var sampled = false
  private var held: String? = null

  fun saved(dir: File): String? = runCatching { File(dir, FILE).takeIf { it.exists() }?.readText() }.getOrNull()

  fun clear(dir: File) {
    runCatching { File(dir, FILE).delete() }
  }

  @Synchronized fun enable(dir: File, errorMs: Long, emit: (Long, String?) -> Unit) {
    this.file = File(dir, FILE)
    this.errorMs = errorMs
    this.emit = emit
    if (foreground) run()
  }

  @Synchronized fun disable() {
    stopThread()
    emit = null
  }

  /** From the activity callbacks: the first visible activity started, or the last one stopped. */
  @Synchronized fun visible(shown: Boolean) {
    foreground = shown
    if (shown && emit != null) run() else stopThread()
  }

  private fun run() {
    stopThread()
    val current = generation
    Thread({
      try {
        while (check(current)) Thread.sleep(100)
      } catch (_: InterruptedException) {
        // Stopped between ticks.
      }
    }, "duckpanel-watchdog").apply { isDaemon = true }.start()
  }

  private fun stopThread() {
    generation++
    pending = null
    discard()
  }

  private fun discard() {
    if (held == null) return
    held = null
    runCatching { file?.delete() }
  }

  @Synchronized private fun check(current: Int): Boolean {
    if (generation != current) return false
    runCatching {
      if (Debug.isDebuggerConnected()) {
        pending = null
        discard()
        return true
      }
      val now = SystemClock.uptimeMillis()
      val tick = pending
      if (tick == null) {
        pending = now
        sampled = false
        main.post { runCatching { deliver(current, now) } }
      } else if (!sampled && now - tick >= errorMs) {
        sampled = true
        held = stack()?.also { json ->
          runCatching {
            val target = file ?: return@runCatching
            val temp = File(target.path + ".tmp")
            temp.writeText(json)
            temp.renameTo(target)
          }
        }
      }
    }
    return true
  }

  private fun deliver(current: Int, postedAt: Long) {
    val (send, error) = synchronized(this) {
      if (generation != current || pending != postedAt) return
      pending = null
      val error = held
      held = null
      (emit ?: return) to error
    }
    val lag = SystemClock.uptimeMillis() - postedAt
    if (lag >= 250) send(lag, error)
    if (error != null) runCatching { file?.delete() }
  }

  /** The main thread's stack as JSON `$frames`: one text frame per JVM frame. */
  private fun stack(): String? {
    val frames = textFrames(Looper.getMainLooper().thread.stackTrace)
    if (frames.length() == 0) return null
    return JSONObject().put("\$frames", frames).put("time", System.currentTimeMillis()).toString()
  }

  private const val FILE = "duckpanel-hang.json"
}

private val platformPrefixes = listOf(
  "java.", "javax.", "jdk.", "kotlin.", "sun.", "android.", "androidx.", "com.android.", "dalvik.",
  "libcore.", "kotlinx.", "io.duckpanel.", "com.facebook.", "expo.",
)

/** JVM frames as JSON text frames, at most 100. */
internal fun textFrames(elements: Array<StackTraceElement>) = JSONArray().apply {
  for (element in elements.take(100)) {
    val name = element.className
    put(JSONObject().apply {
      put("function", "$name.${element.methodName}".take(1024))
      element.fileName?.let { put("file", it.take(1024)) }
      if (element.lineNumber >= 0) put("line", element.lineNumber)
      put("in_app", platformPrefixes.none { name.startsWith(it) })
    })
  }
}
