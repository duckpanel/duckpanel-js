package io.duckpanel.testhooks

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelTestHooksModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("DuckpanelTestHooks")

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

    Function("hangForTest") { ->
      runCatching { Handler(Looper.getMainLooper()).post { Thread.sleep(3000) } }
      Unit
    }
  }
}
