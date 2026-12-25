package io.duckpanel.testhooks

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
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

    Function("hangForTest") { ->
      runCatching { Handler(Looper.getMainLooper()).post { Thread.sleep(3000) } }
      Unit
    }
  }
}

internal object Crashes {
  init {
    System.loadLibrary("duckpanel_test_hooks")
  }

  @JvmStatic external fun segv()

  @JvmStatic external fun abort()
}
