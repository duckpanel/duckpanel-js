package io.duckpanel.rn

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.FrameMetrics
import android.view.ViewTreeObserver
import android.view.Window
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelNativeModule : Module() {
  private var isStarted = false

  override fun definition() = ModuleDefinition {
    Name("DuckpanelNative")
    Events("start", "frames", "hang", "tap")

    Function("version") { -> "1" }
    Function("started") { -> isStarted }
    Function("savedHang") { -> dir()?.let { Hangs.saved(it) } }
    Function("clearHang") { -> dir()?.let { Hangs.clear(it) }; Unit }
    Function("start") { options: Map<String, Any?> ->
      isStarted = true
      measure(options["appStart"] == true, options["frames"] == true)
      hangs(options["hangs"] == true, (options["hangErrorMs"] as? Number)?.toLong() ?: 2000L)
      taps(options["frustration"] == true)
      screenshots(options["screenshots"] == true)
      val context = appContext.reactContext
      if (context == null) emptyList<Map<String, Any?>>() else runCatching { Crashes.start(context, options["captureErrors"] == true) }.getOrElse { emptyList() }
    }
    Function("setContext") { json: String -> runCatching { Crashes.setContext(json) }; Unit }
    Function("crashed") { -> JvmCrashes.crashed }
    Function("markFatal") { -> runCatching { Crashes.markFatal() }; Unit }
    Function("clearRecord") { id: String -> runCatching { Crashes.clear(id) }; Unit }
    Function("clearRecords") { -> runCatching { appContext.reactContext?.let(Crashes::clearAll) }; Unit }
    // Off the main thread: the drawing hops to it within a 1 s deadline, the encoding does not.
    AsyncFunction("screenshot") { mask: Boolean -> runCatching { Screenshots.capture(mask) }.getOrNull() }
    // Off the main thread, within 1 s: logcat's lines, or nothing.
    AsyncFunction("logs") { -> Logs.read() }
    Function("stop") { -> stop() }
    OnDestroy { stop() }
  }

  private fun stop() {
    isStarted = false
    runCatching { Crashes.stop() }
    measure(false, false)
    hangs(false, 0)
    taps(false)
    screenshots(false)
  }

  private fun taps(enabled: Boolean) {
    Handler(Looper.getMainLooper()).post {
      runCatching {
        if (enabled) Taps.enable { sendEvent("tap", it) } else Taps.enable(null)
      }
    }
  }

  private fun screenshots(enabled: Boolean) {
    runCatching {
      val context = appContext.reactContext?.applicationContext
      Handler(Looper.getMainLooper()).post { runCatching { Screenshots.enable(enabled, context) } }
    }
  }

  private fun dir() = runCatching { appContext.reactContext?.noBackupFilesDir }.getOrNull()

  private fun hangs(enabled: Boolean, errorMs: Long) {
    runCatching {
      Hangs.disable()
      val dir = dir()
      if (enabled && dir != null) {
        Hangs.enable(dir, errorMs) { ms, error ->
          runCatching { sendEvent("hang", if (error == null) mapOf("ms" to ms) else mapOf("ms" to ms, "error" to error)) }
        }
      }
    }
  }

  private fun measure(enabled: Boolean, frames: Boolean) {
    runCatching {
      Handler(Looper.getMainLooper()).post {
        runCatching {
          if (frames) {
            Frames.enable { batch ->
              runCatching { sendEvent("frames", mapOf("durations" to batch)) }
            }
          } else {
            Frames.enable(null)
          }
        }
        runCatching {
          if (enabled) {
            AppStarts.enable { ms, kind -> runCatching { sendEvent("start", mapOf("ms" to ms, "kind" to kind)) } }
          } else {
            AppStarts.disable()
          }
        }
      }
    }
  }
}

/**
 * Cold and warm starts for the whole process, on the main thread. [launch] runs when the application
 * is created: it counts visible activities from then on and measures the cold start (process start to
 * the first draw of the first activity), which waits here until JavaScript enables start measuring.
 * Warm starts (back in the foreground to the next draw) are measured only while enabled.
 */
internal object AppStarts : Application.ActivityLifecycleCallbacks {
  private val main = Handler(Looper.getMainLooper())
  private val visible = mutableSetOf<Int>()
  private var launched = false
  private var coldArmed = false
  private var cold: Long? = null
  private var background = false
  private var emit: ((Long, String) -> Unit)? = null
  private var cancelCold: (() -> Unit)? = null
  private var cancelWarm: (() -> Unit)? = null

  fun launch(app: Application) {
    runCatching {
      if (launched) return
      launched = true
      app.registerActivityLifecycleCallbacks(this)
      // A process started for a broadcast or service, not by opening the app, has no cold start.
      val info = ActivityManager.RunningAppProcessInfo()
      ActivityManager.getMyMemoryState(info)
      coldArmed = info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }
  }

  fun enable(emit: (Long, String) -> Unit) {
    this.emit = emit
    val ms = cold ?: return
    cold = null
    emit(ms, "cold")
  }

  fun disable() {
    emit = null
    cancelWarm?.invoke()
    cancelWarm = null
  }

  private fun watch(activity: Activity, from: Long, done: (Long) -> Unit): () -> Unit {
    val view = activity.window.decorView
    var active = true
    val listener = object : ViewTreeObserver.OnDrawListener {
      override fun onDraw() {
        if (!active) return
        active = false
        runCatching { done(SystemClock.uptimeMillis() - from) }
        // Android forbids removing a listener inside onDraw.
        val self = this
        runCatching { main.post { runCatching { view.viewTreeObserver.removeOnDrawListener(self) } } }
      }
    }
    view.viewTreeObserver.addOnDrawListener(listener)
    return {
      active = false
      runCatching { main.post { runCatching { view.viewTreeObserver.removeOnDrawListener(listener) } } }
    }
  }

  override fun onActivityStarted(activity: Activity) {
    runCatching {
      if (!visible.add(System.identityHashCode(activity)) || visible.size != 1) return
      Hangs.visible(true)
      if (coldArmed) {
        coldArmed = false
        cancelCold = watch(activity, Process.getStartUptimeMillis()) { ms ->
          cancelCold = null
          val send = emit
          if (send != null) send(ms, "cold") else cold = ms
        }
      } else if (background) {
        background = false
        if (emit == null) return
        cancelWarm = watch(activity, SystemClock.uptimeMillis()) { ms ->
          cancelWarm = null
          emit?.invoke(ms, "warm")
        }
      }
    }
  }

  override fun onActivityStopped(activity: Activity) {
    runCatching { Taps.pause(activity) }
    Frames.pause(activity)
    runCatching {
      if (!visible.remove(System.identityHashCode(activity)) || visible.isNotEmpty()) return
      Hangs.visible(false)
      // Left before the first frame: neither start is counted.
      cancelCold?.invoke()
      cancelCold = null
      cancelWarm?.invoke()
      cancelWarm = null
      background = !activity.isChangingConfigurations
    }
  }

  override fun onActivityCreated(activity: Activity, state: Bundle?) {}
  override fun onActivityResumed(activity: Activity) {
    runCatching { Taps.resume(activity) }
    Frames.resume(activity)
    runCatching { Screenshots.resume(activity) }
  }

  override fun onActivityPaused(activity: Activity) {
    runCatching { Taps.pause(activity) }
    Frames.pause(activity)
    runCatching { Screenshots.pause(activity) }
  }

  override fun onActivityDestroyed(activity: Activity) {
    runCatching { Taps.pause(activity) }
    Frames.pause(activity)
    runCatching { Screenshots.pause(activity) }
  }
  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
}

// Lifecycle changes run on main. Each window owns a separate worker and batch.
private object Frames {
  private var resumed: Activity? = null
  private var emit: ((List<Double>) -> Unit)? = null
  private var detach: (() -> Unit)? = null

  fun enable(send: ((List<Double>) -> Unit)?) {
    emit = send
    resumed?.let { resume(it) }
  }

  fun pause(activity: Activity) {
    if (activity !== resumed) return
    resumed = null
    detach?.invoke()
    detach = null
  }

  fun resume(activity: Activity) {
    resumed?.let { pause(it) }
    resumed = activity
    val send = emit ?: return
    runCatching {
      val window = activity.window
      val thread = HandlerThread("duckpanel-frames")
      val batch = mutableListOf<Double>()
      var first = true
      val listener = Window.OnFrameMetricsAvailableListener { _, metrics, _ ->
        runCatching {
          if (first) {
            first = false
          } else {
            val ns = metrics.getMetric(FrameMetrics.TOTAL_DURATION)
            if (ns >= 0) batch.add(ns / 1e6)
          }
          Unit
        }
      }
      detach = {
        runCatching { window.removeOnFrameMetricsAvailableListener(listener) }
        runCatching { thread.quit() }
        Unit
      }
      thread.start()
      val handler = Handler(thread.looper)
      window.addOnFrameMetricsAvailableListener(listener, handler)
      handler.postDelayed(object : Runnable {
        override fun run() {
          runCatching {
            if (batch.isNotEmpty()) {
              send(batch.toList())
              batch.clear()
            }
            handler.postDelayed(this, 1000)
          }
        }
      }, 1000)
    }.onFailure {
      detach?.invoke()
      detach = null
    }
  }
}
