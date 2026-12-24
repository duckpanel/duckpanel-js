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
  private var starts: AppStarts? = null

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
          starts?.stop()
          starts = null
          if (enabled) {
            val app = appContext.reactContext?.applicationContext as? Application ?: return@post
            val observer = AppStarts(app) { ms, kind ->
              sendEvent("start", mapOf("ms" to ms, "kind" to kind))
            }
            starts = observer
            observer.start(appContext.currentActivity)
          }
        }
      }
    }
  }
}

private class AppStarts(
  private val app: Application,
  private val emit: (Long, String) -> Unit
) : Application.ActivityLifecycleCallbacks {
  companion object {
    private var checkedLaunch = false
  }

  private val main = Handler(Looper.getMainLooper())
  private val visible = mutableSetOf<Activity>()
  private var awaitingActivity = false
  private var background = false
  private var cancel: (() -> Unit)? = null

  fun start(activity: Activity?) {
    app.registerActivityLifecycleCallbacks(this)
    if (activity != null) visible.add(activity)
    if (checkedLaunch) return
    checkedLaunch = true
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    if (info.importance != ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) return
    awaitingActivity = activity == null
    if (activity != null && !activity.window.decorView.isLaidOut) {
      watch(activity, Process.getStartUptimeMillis(), "cold")
    }
  }

  private fun watch(activity: Activity, from: Long, kind: String) {
    val view = activity.window.decorView
    var active = true
    val listener = object : ViewTreeObserver.OnDrawListener {
      override fun onDraw() {
        if (!active) return
        runCatching {
          val now = SystemClock.uptimeMillis()
          cancel?.invoke()
          emit(now - from, kind)
        }
      }
    }
    view.viewTreeObserver.addOnDrawListener(listener)
    cancel = {
      active = false
      cancel = null
      // Android forbids removing a listener inside onDraw.
      runCatching { main.post { runCatching { view.viewTreeObserver.removeOnDrawListener(listener) } } }
      Unit
    }
  }

  override fun onActivityStarted(activity: Activity) {
    runCatching {
      if (visible.add(activity) && visible.size == 1) {
        if (awaitingActivity) {
          awaitingActivity = false
          watch(activity, Process.getStartUptimeMillis(), "cold")
        } else if (background) {
          background = false
          watch(activity, SystemClock.uptimeMillis(), "warm")
        }
      }
    }
  }

  override fun onActivityStopped(activity: Activity) {
    runCatching {
      if (visible.remove(activity) && visible.isEmpty()) {
        cancel?.invoke()
        background = !activity.isChangingConfigurations
      }
    }
  }

  fun stop() {
    cancel?.invoke()
    runCatching { app.unregisterActivityLifecycleCallbacks(this) }
    visible.clear()
  }

  override fun onActivityCreated(activity: Activity, state: Bundle?) {}
  override fun onActivityResumed(activity: Activity) {}
  override fun onActivityPaused(activity: Activity) {}
  override fun onActivityDestroyed(activity: Activity) {}
  override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
}
