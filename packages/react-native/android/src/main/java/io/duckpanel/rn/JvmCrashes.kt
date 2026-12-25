package io.duckpanel.rn

import org.json.JSONObject
import java.io.File
import java.util.concurrent.CancellationException

/**
 * Uncaught JVM exceptions. A default handler, chained to the one before it, writes `<pid>.jvm`
 * (the exception, its time and the crash context JavaScript pushed) before the previous handler
 * runs, and marks the crash as started: from then on JavaScript builds and sends nothing.
 * A cancellation is passed on without a record.
 */
internal object JvmCrashes {
  @Volatile var crashed = false
    private set
  @Volatile private var file: File? = null
  @Volatile private var context: ByteArray? = null
  private var handler: Thread.UncaughtExceptionHandler? = null
  private var previous: Thread.UncaughtExceptionHandler? = null

  @Synchronized fun install(file: File) {
    this.file = file
    if (handler != null) return
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    val handler = Thread.UncaughtExceptionHandler { thread, error ->
      try {
        val target = this.file
        if (target != null && error !is CancellationException) {
          crashed = true
          runCatching { write(target, error) }
        }
      } finally {
        previous?.uncaughtException(thread, error)
      }
    }
    this.previous = previous
    this.handler = handler
    Thread.setDefaultUncaughtExceptionHandler(handler)
  }

  /** A crash JavaScript saw started: from now on JavaScript builds and sends nothing. */
  fun crashing() {
    crashed = true
  }

  fun setContext(bytes: ByteArray?) {
    context = bytes
  }

  /** Stops recording. The handler is taken out only while it is still the default: another may have chained onto it. */
  @Synchronized fun uninstall() {
    file = null
    if (handler != null && Thread.getDefaultUncaughtExceptionHandler() === handler) {
      Thread.setDefaultUncaughtExceptionHandler(previous)
      handler = null
      previous = null
    }
  }

  private fun write(target: File, error: Throwable) {
    val record = JSONObject()
      .put("v", 1)
      .put("time", System.currentTimeMillis())
      .put("type", error.javaClass.simpleName.ifEmpty { error.javaClass.name })
      .put("message", error.message.orEmpty().take(8192))
      .put("frames", textFrames(error.stackTrace))
    context?.let { bytes -> runCatching { record.put("context", JSONObject(String(bytes))) } }
    val temp = File(target.path + ".tmp")
    temp.writeText(record.toString())
    temp.renameTo(target)
  }

  /** A record as report fields, with the crashed run's context, or null when unreadable. */
  fun read(file: File, contextKeys: List<String>): Pair<JSONObject, Long?>? {
    if (file.length() !in 1..1048576) return null
    val record = JSONObject(file.readText())
    if (record.optInt("v") != 1) return null
    val context = record.optJSONObject("context") ?: JSONObject()
    val fields = JSONObject().apply {
      for (key in contextKeys) context.opt(key)?.let { put(key, it) }
      put("\$error_type", record.getString("type"))
      put("\$error_message", record.optString("message"))
      put("\$mechanism", "exception")
      put("\$fatal", true)
      put("\$frames", record.getJSONArray("frames"))
    }
    return fields to (record.opt("time") as? Number)?.toLong()
  }
}
