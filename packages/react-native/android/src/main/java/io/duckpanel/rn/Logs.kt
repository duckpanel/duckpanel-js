package io.duckpanel.rn

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The app's own recent log for a report's log attachment: logcat's last 500 lines for this process, within 1 s,
 * each as `<ISO time> <level> <tag>: <message>`. React Native's copy of the JS console (tag `ReactNativeJS`, whose
 * lines the console wrapper already holds) is left out. Empty when logcat fails or misses the deadline. Never throws.
 */
internal object Logs {
  fun read(): List<String> =
    runCatching { readLog { ProcessBuilder(it).start() }?.let(::formatLog) }.getOrNull() ?: emptyList()
}

internal fun readLog(runLogcat: (List<String>) -> Process): List<String>? {
  val process = AtomicReference<Process>()
  val task =
    FutureTask {
      val child = runLogcat(listOf("logcat", "-d", "-t", "500", "-v", "threadtime", "-v", "epoch",
        "--pid=${android.os.Process.myPid()}"))
      process.set(child)
      try {
        if (Thread.currentThread().isInterrupted) return@FutureTask null
        val lines = child.inputStream.bufferedReader().use { it.readLines() }
        lines.takeIf { child.waitFor() == 0 }
      } finally {
        child.destroy()
      }
    }
  return try {
    Thread(task, "duckpanel-log").apply {
      isDaemon = true
      start()
    }
    task.get(1000, TimeUnit.MILLISECONDS)
  } catch (failure: Throwable) {
    task.cancel(true)
    runCatching { process.get()?.destroy() }.getOrDefault(Unit)
    if (failure is InterruptedException) Thread.currentThread().interrupt()
    null
  }
}

// `threadtime` with `epoch`: seconds.fraction, pid, tid, priority, tag, then the message after ": ".
private val LINE = Regex("""^\s*(\d+)\.(\d+)\s+\d+\s+\d+\s+([VDIWEFAS])\s+(.*?)\s*: ?(.*)$""")
private const val REACT_CONSOLE = "ReactNativeJS"

internal fun formatLog(lines: List<String>): List<String> {
  val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
  return lines.mapNotNull { line ->
    // logcat's own "--------- beginning of main" dividers are not the app's output.
    if (line.startsWith("--------- ")) return@mapNotNull null
    val match = LINE.find(line) ?: return@mapNotNull line
    val (seconds, fraction, priority, tag, message) = match.destructured
    if (tag == REACT_CONSOLE) return@mapNotNull null
    val ms = seconds.toLong() * 1000 + fraction.padEnd(3, '0').take(3).toLong()
    val level = when (priority) {
      "V" -> "verbose"
      "D" -> "debug"
      "I" -> "info"
      "W" -> "warn"
      "E" -> "error"
      else -> "fatal"
    }
    "${iso.format(Date(ms))} $level $tag: $message"
  }
}
