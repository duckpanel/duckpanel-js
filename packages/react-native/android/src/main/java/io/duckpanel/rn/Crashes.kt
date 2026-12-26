package io.duckpanel.rn

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Debug
import android.os.Process
import android.system.Os
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * Native crashes. Each run writes `run.json` (its pid, start time and the release, app version and
 * session JavaScript last pushed) and, while installed, the signal handler's record `<pid>.crash`.
 * At the next start the previous run's record becomes a report with that run's context. On API 31+
 * Android's own record of the same death (pid, tid and signal match) gives the frames and modules;
 * when only Android has a record, it is reported with the run file's context. An uncaught JVM
 * exception leaves `<pid>.jvm` ([JvmCrashes]), reported when there is no native record of the run.
 * A JS fatal whose report JavaScript saved leaves `<pid>.js`: that run's death is already reported, so
 * none of its records (ours, Android's crash record or its exit record) is sent.
 */
internal object Crashes {
  private val runKeys = listOf("\$environment", "\$release", "\$app_version", "\$session_id", "\$groups")
  private val contextKeys = runKeys + listOf("\$screen_name", "\$trail")
  private val recordKinds = setOf("crash", "jvm", "js")
  private var dir: File? = null
  private var started = 0L
  private var debugger = false
  private var written: String? = null
  private var lastContext: ByteArray? = null

  private class Run(val pid: Int, val start: Long, val debugger: Boolean, val fields: JSONObject)

  /** Starts this run and returns the previous run's crash, if any, as `{ id, fields, time }`. */
  @Synchronized fun start(context: Context, capture: Boolean): List<Map<String, Any?>> {
    val dir = File(context.noBackupFilesDir, "duckpanel-crashes").also { it.mkdirs() }
    this.dir = dir
    val pid = Process.myPid()
    val current = File(dir, "$pid.crash")
    val currentJvm = File(dir, "$pid.jvm")
    val previous = runCatching { previousRun(dir) }.getOrNull()?.takeIf { it.pid != pid }
    started = System.currentTimeMillis()
    debugger = Debug.isDebuggerConnected()
    write(dir, JSONObject())
    val reported = previous != null && File(dir, "${previous.pid}.js").exists()
    val kept = previous?.takeIf { capture && !reported }?.let { listOf(File(dir, "${it.pid}.crash"), File(dir, "${it.pid}.jvm")) }.orEmpty()
    val keep = setOf(current, currentJvm) + kept
    dir.listFiles()?.forEach { if (it.extension in recordKinds && it !in keep) it.delete() }
    val records = mutableListOf<Map<String, Any?>>()
    if (capture && previous != null && !reported) {
      val crash = runCatching { nativeCrash(context, File(dir, "${previous.pid}.crash"), previous.pid) }.getOrNull()
        ?: if (previous.debugger) null else runCatching { systemCrash(context, previous) }.getOrNull()
      val report = crash?.let { fields(it) to it.time } ?: runCatching {
        JvmCrashes.read(File(dir, "${previous.pid}.jvm"), contextKeys)
      }.getOrNull() ?: if (previous.debugger) null else runCatching {
        ExitRecords.read(context, previous.pid, previous.start, previous.fields)
      }.getOrNull()
      report?.let { (fields, time) ->
        records.add(mapOf("id" to previous.pid.toString(), "fields" to plain(fields), "time" to time))
      }
    }
    if (capture) {
      JvmCrashes.install(currentJvm)
      if (NativeCrashes.install(current.path)) lastContext?.let(NativeCrashes::setContext)
    }
    return records
  }

  @Synchronized fun setContext(json: String) {
    val bytes = json.toByteArray()
    lastContext = bytes
    JvmCrashes.setContext(bytes)
    NativeCrashes.setContext(bytes)
    val dir = dir ?: return
    runCatching {
      val context = JSONObject(json)
      val fields = runFields(context)
      if (fields.toString() != written) write(dir, fields)
    }
  }

  /** JavaScript saved a JS fatal's report: nothing more is sent from this process, and the next start drops this run's records. */
  fun markFatal() {
    JvmCrashes.crashing()
    runCatching { dir?.let { File(it, "${Process.myPid()}.js").createNewFile() } }
  }

  @Synchronized fun stop() {
    JvmCrashes.uninstall()
    NativeCrashes.uninstall()
  }

  /** The report about the previous run is queued: its record goes. */
  @Synchronized fun clear(id: String) {
    val pid = id.toIntOrNull() ?: return
    dir?.let {
      File(it, "$pid.crash").delete()
      File(it, "$pid.jvm").delete()
    }
  }

  /** The person opted out: every record and the run file go. */
  @Synchronized fun clearAll(context: Context) {
    lastContext = null
    JvmCrashes.setContext(null)
    written = null
    File(context.noBackupFilesDir, "duckpanel-crashes").listFiles()?.forEach { it.delete() }
  }

  private fun write(dir: File, fields: JSONObject) {
    runCatching {
      val run = JSONObject(fields.toString())
        .put("v", 1).put("pid", Process.myPid()).put("start", started).put("debugger", debugger)
      val temp = File(dir, "run.json.tmp")
      temp.writeText(run.toString())
      check(temp.renameTo(File(dir, "run.json")))
      written = fields.toString()
    }
  }

  private fun previousRun(dir: File): Run? {
    val file = File(dir, "run.json")
    if (file.length() !in 1..65536) return null
    val run = JSONObject(file.readText())
    if (run.optInt("v") != 1) return null
    val pid = run.getInt("pid")
    val start = run.getLong("start")
    if (pid <= 0 || start <= 0) return null
    return Run(pid, start, run.optBoolean("debugger"), runFields(run))
  }

  private fun runFields(source: JSONObject) = JSONObject().apply {
    for (key in runKeys) {
      val value = if (key == "\$groups") source.optJSONObject(key) else source.opt(key) as? String
      if (value != null) put(key, value)
    }
  }

  private fun nativeCrash(context: Context, file: File, previousPid: Int): NativeCrash? {
    val info = context.applicationInfo
    val sourceDir = info.sourceDir.orEmpty()
    val nativeLibraryDir = info.nativeLibraryDir.orEmpty()
    val record = NativeRecord(sourceDir, nativeLibraryDir, inode = { runCatching { Os.stat(it).st_ino }.getOrNull() })
      .read(file, previousPid) ?: return null
    val crash = record.crash
    // Android's own record (API 31+) has the deeper stack; it is used only when it is the same death as ours.
    return runCatching {
      val (_, trace) = nativeTrace(context, previousPid) ?: return crash
      val system = Tombstone.read(trace, sourceDir, nativeLibraryDir) ?: return crash
      if (system.pid != previousPid || system.tid != record.tid || system.signal != record.signal) return crash
      NativeCrash(crash.type, system.message(crash.message), system.frames, system.modules, crash.context, crash.time)
    }.getOrDefault(crash)
  }

  // Our handler left no record (it did not run, or was not installed): Android's record alone, with the run file's context.
  private fun systemCrash(context: Context, previous: Run): NativeCrash? {
    val (time, trace) = nativeTrace(context, previous.pid, previous.start) ?: return null
    val info = context.applicationInfo
    val system = Tombstone.read(trace, info.sourceDir.orEmpty(), info.nativeLibraryDir.orEmpty()) ?: return null
    if (system.pid != previous.pid) return null
    val (type, message) = signalError(system.signal, system.code) ?: return null
    return NativeCrash(type, system.message(message), system.frames, system.modules, previous.fields, time)
  }

  // The time and tombstone of the newest native crash of `pid` at or after `start` (API 31+); null when missing or over 8 MiB.
  private fun nativeTrace(context: Context, pid: Int, start: Long = Long.MIN_VALUE): Pair<Long, ByteArray>? {
    if (Build.VERSION.SDK_INT < 31) return null
    val process = Application.getProcessName()
    val info = context.getSystemService(ActivityManager::class.java)
      .getHistoricalProcessExitReasons(null, 0, 16)
      .filter { it.pid == pid && it.processName == process && it.reason == ApplicationExitInfo.REASON_CRASH_NATIVE && it.timestamp >= start }
      .maxByOrNull { it.timestamp } ?: return null
    return info.traceInputStream?.use { stream ->
      val limit = 8 * 1024 * 1024
      val out = ByteArrayOutputStream()
      val chunk = ByteArray(64 * 1024)
      while (out.size() <= limit) {
        val count = stream.read(chunk, 0, minOf(chunk.size, limit + 1 - out.size()))
        if (count < 0) break
        out.write(chunk, 0, count)
      }
      out.takeIf { it.size() <= limit }?.let { info.timestamp to it.toByteArray() }
    }
  }

  private fun fields(crash: NativeCrash) = JSONObject().apply {
    for (key in contextKeys) crash.context.opt(key)?.let { put(key, it) }
    put("\$error_type", crash.type)
    put("\$error_message", crash.message)
    put("\$mechanism", "signal")
    put("\$fatal", true)
    put("\$frames", crash.frames)
    put("\$modules", crash.modules)
  }

  /** JSON as the maps, lists and numbers an Expo function can return. */
  private fun plain(value: Any?): Any? = when (value) {
    is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
    is JSONArray -> List(value.length()) { plain(value.get(it)) }
    JSONObject.NULL -> null
    is Number -> value.toDouble()
    else -> value
  }
}
