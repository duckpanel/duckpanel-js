package io.duckpanel.rn

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo as Info
import android.content.Context
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

internal object ExitRecords {
  fun read(context: Context, pid: Int, start: Long, fields: JSONObject): Pair<JSONObject, Long>? {
    if (Build.VERSION.SDK_INT < 30) return null
    val process = Application.getProcessName()
    return context.getSystemService(ActivityManager::class.java)
      .getHistoricalProcessExitReasons(null, 0, 16)
      .filter { it.pid == pid && it.processName == process && it.timestamp >= start }
      .maxByOrNull { it.timestamp }
      ?.record(fields)
  }

  @android.annotation.TargetApi(30)
  private fun Info.record(fields: JSONObject): Pair<JSONObject, Long>? {
    val name =
      when (reason) {
        Info.REASON_ANR -> "ANR"
        Info.REASON_LOW_MEMORY -> "LOW_MEMORY"
        Info.REASON_CRASH -> "CRASH"
        Info.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
        Info.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
        Info.REASON_INITIALIZATION_FAILURE -> "INITIALIZATION_FAILURE"
        else -> return null
      }
    val message = description.orEmpty().ifEmpty { name }
    val mechanism = when (reason) {
      Info.REASON_ANR -> "anr"
      Info.REASON_LOW_MEMORY -> {
        if (importance > ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE) return null
        "oom"
      }
      else -> "exit"
    }
    fields.put("\$mechanism", mechanism)
    fields.put("\$error_type", if (mechanism == "oom") "OutOfMemory" else name)
    fields.put("\$error_message", message)
    fields.put("\$fatal", true)
    fields.put("\$frames", if (mechanism == "anr") textFrames(mainStack().toTypedArray()) else JSONArray())
    return fields to timestamp
  }

  @android.annotation.TargetApi(30)
  private fun Info.mainStack(): List<StackTraceElement> =
    runCatching {
      val bytes = ByteArray(512 * 1024)
      var size = 0
      traceInputStream?.use { stream ->
        while (size < bytes.size) {
          val count = stream.read(bytes, size, bytes.size - size)
          if (count <= 0) break
          size += count
        }
      }
      bytes
        .decodeToString(0, size)
        .lineSequence()
        .dropWhile { !it.startsWith("\"main\"") }
        .drop(1)
        .takeWhile { it.isNotBlank() }
        .map { it.trim() }
        .filter { it.startsWith("at ") }
        .take(100)
        .map(::frame)
        .toList()
    }.getOrDefault(emptyList())

  private fun frame(line: String): StackTraceElement {
    val call = line.removePrefix("at ").substringBefore('(')
    require('.' in call && '(' in line && line.endsWith(')'))
    val owner = call.substringBeforeLast('.')
    val method = call.substringAfterLast('.')
    val source = line.substringAfter('(').dropLast(1)
    return when (source) {
      "Native Method" -> StackTraceElement(owner, method, null, -2)
      "Unknown Source" -> StackTraceElement(owner, method, null, -1)
      else -> StackTraceElement(owner, method, source.substringBeforeLast(':'), source.substringAfterLast(':').toInt())
    }
  }
}
