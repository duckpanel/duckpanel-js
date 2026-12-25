package dev.duckpanel.fixture.hooks

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * An uncaught Kotlin exception for the device runner, from a package the SDK counts as the app's.
 * [chain] runs before the SDK starts, so its handler comes after the SDK's: once the SDK's handler
 * has run it holds the dying thread for 3 s, long enough for JavaScript to try to send.
 */
object FixtureCrash {
  private val started = CountDownLatch(1)
  @Volatile private var chained = false
  @Volatile private var slow = false

  private var original: Thread.UncaughtExceptionHandler? = null

  @Synchronized fun chain() {
    if (chained) return
    chained = true
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    original = previous
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      if (slow) {
        started.countDown()
        Thread.sleep(3000)
      }
      previous?.uncaughtException(thread, error)
    }
  }

  /** Throws on a new thread and returns once the SDK's handler has run, so the crash has started. */
  fun crash() {
    slow = true
    Thread({ fail() }, "fixture-crash").start()
    started.await(5, TimeUnit.SECONDS)
  }

  // Deliver directly to the pre-SDK handler so only Android records the crash.
  fun bypass() {
    Thread({ fail() }, "fixture-exit").apply {
      uncaughtExceptionHandler = original
      start()
    }
  }

  private fun fail(): Nothing = throw IllegalStateException("duckpanel test JVM crash")
}
