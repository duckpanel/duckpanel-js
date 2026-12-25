package io.duckpanel.testhooks

import android.content.Context
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.animation.AlphaAnimation
import android.widget.FrameLayout
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import dev.duckpanel.fixture.hooks.FixtureCrash
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelTestHooksModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("DuckpanelTestHooks")
    OnCreate { FixtureCrash.chain() }

    // An uncaught Kotlin exception on another thread; returns once the crash has started.
    Function("exitForTest") { -> FixtureCrash.bypass() }
    Function("throwForTest") { -> FixtureCrash.crash() }

    // One line in this process's log, under the fixture's own tag.
    Function("logForTest") { message: String -> android.util.Log.i("DuckpanelFixture", message); Unit }

    Function("blockFrameForTest") { ->
      runCatching {
        Handler(Looper.getMainLooper()).post {
          runCatching {
            val view = appContext.currentActivity?.window?.decorView ?: return@post
            // Draw once first, then block inside a frame that will actually render.
            view.postOnAnimation {
              runCatching {
                view.invalidate()
                view.postOnAnimation {
                  runCatching {
                    view.invalidate()
                    SystemClock.sleep(720)
                  }
                }
              }
            }
          }
        }
      }
      Unit
    }

    // Never returns: the process dies of SIGSEGV or SIGABRT.
    Function("crashForTest") { kind: String ->
      if (kind == "abort") Crashes.abort() else Crashes.segv()
    }

    // Screenshot checks: each one changes the resumed window so that masking cannot be proven, then undoes it.
    // 20,001 hidden views in one visible group: more views than a screenshot walks.
    AsyncFunction("addLayersForTest") { count: Int ->
      val root = decor() ?: return@AsyncFunction 0
      val group = FrameLayout(root.context)
      repeat(count) { group.addView(View(root.context).apply { visibility = View.GONE }) }
      root.addView(group, FrameLayout.LayoutParams(1, 1))
      added.add(group)
      count(root)
    }.runOnQueue(Queues.MAIN)

    // A leaf view of a class the screenshot does not know, over the given window rect (in dp), in red.
    AsyncFunction("addUnknownLayerForTest") { x: Double, y: Double, width: Double, height: Double ->
      val root = decor() ?: return@AsyncFunction false
      val density = root.resources.displayMetrics.density
      val origin = IntArray(2).also { root.getLocationInWindow(it) }
      val unknown = FixtureView(root.context).apply { setBackgroundColor(Color.RED) }
      root.addView(unknown, FrameLayout.LayoutParams((width * density).toInt(), (height * density).toInt()).apply {
        leftMargin = (x * density).toInt() - origin[0]
        topMargin = (y * density).toInt() - origin[1]
      })
      added.add(unknown)
      true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("removeLayersForTest") { ->
      added.forEach { (it.parent as? ViewGroup)?.removeView(it) }
      added.clear()
      decor()?.let { count(it) } ?: 0
    }.runOnQueue(Queues.MAIN)

    // FLAG_SECURE on the resumed window, set or cleared; answers whether it is set.
    AsyncFunction("secureForTest") { on: Boolean ->
      val window = appContext.currentActivity?.window ?: return@AsyncFunction false
      if (on) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0
    }.runOnQueue(Queues.MAIN)

    // A one-minute view animation that changes nothing, on the window's content, or cleared; answers whether one runs.
    AsyncFunction("animateForTest") { on: Boolean ->
      val content = appContext.currentActivity?.findViewById<View>(android.R.id.content) ?: return@AsyncFunction false
      if (on) content.startAnimation(AlphaAnimation(1f, 1f).apply { duration = 60_000 }) else content.clearAnimation()
      content.animation?.hasEnded() == false
    }.runOnQueue(Queues.MAIN)

    // Keeps the main thread busy for `ms`, past the screenshot's 1 s deadline.
    Function("blockMainForTest") { ms: Double ->
      runCatching { Handler(Looper.getMainLooper()).post { SystemClock.sleep(ms.toLong()) } }
      Unit
    }

    Function("hangForTest") { ->
      runCatching { Handler(Looper.getMainLooper()).post { Thread.sleep(3000) } }
      Unit
    }
  }
}

private val added = mutableListOf<View>()

private class FixtureView(context: Context) : View(context)

private fun DuckpanelTestHooksModule.decor(): FrameLayout? = appContext.currentActivity?.window?.decorView as? FrameLayout

private fun count(view: View): Int =
  1 + if (view is ViewGroup) (0 until view.childCount).sumOf { count(view.getChildAt(it)) } else 0

internal object Crashes {
  init {
    System.loadLibrary("duckpanel_test_hooks")
  }

  @JvmStatic external fun segv()

  @JvmStatic external fun abort()
}
