package io.duckpanel.rn

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.ViewTreeObserver
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelNativeModule : Module() {
  private var isStarted = false

  override fun definition() = ModuleDefinition {
    Name("DuckpanelNative")
    Events("start")

    Function("version") { -> "1" }
    Function("started") { -> isStarted }
    Function("start") { options: Map<String, Any?> ->
      isStarted = true
      measure(options["appStart"] == true)
    }
    Function("stop") { -> stop() }
    OnDestroy { stop() }
  }

  private fun stop() {
    isStarted = false
    measure(false)
  }

  private fun measure(enabled: Boolean) {
    runCatching {
      Handler(Looper.getMainLooper()).post {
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
    runCatching {
      if (!visible.remove(System.identityHashCode(activity)) || visible.isNotEmpty()) return
      // Left before the first frame: neither start is counted.
      cancelCold?.invoke()
      cancelCold = null
      cancelWarm?.invoke()
      cancelWarm = null
      background = !activity.isChangingConfigurations
    }
  }

  override fun onActivityCreated(activity: Activity, state: Bundle?) {}
  override fun onActivityResumed(activity: Activity) {}
  override fun onActivityPaused(activity: Activity) {}
  override fun onActivityDestroyed(activity: Activity) {}
  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
}
