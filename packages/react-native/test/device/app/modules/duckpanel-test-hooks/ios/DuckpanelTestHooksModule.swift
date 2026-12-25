import ExpoModulesCore
import Foundation

/** Signalled by the fixture's exception handler, which runs after the SDK's. */
private let crashStarted = DispatchSemaphore(value: 0)

public class DuckpanelTestHooksModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DuckpanelTestHooks")
    // Chained before the SDK's handler, so it runs after it: the crashing process stays alive 3 s,
    // long enough for JavaScript to try sending.
    OnCreate {
      NSSetUncaughtExceptionHandler { _ in
        crashStarted.signal()
        Thread.sleep(forTimeInterval: 3)
      }
    }

    Function("blockFrameForTest") {
      DispatchQueue.main.async { Thread.sleep(forTimeInterval: 0.72) }
    }

    Function("hangForTest") {
      DispatchQueue.main.async { usleep(3_000_000) }
    }

    // Never returns: the process dies of SIGSEGV or SIGABRT, two calls deep in the app.
    Function("crashForTest") { (kind: String) in
      if kind == "abort" { FixtureCrash.stop() } else { FixtureCrash.segv() }
    }

    // An uncaught NSException on the main thread; returns once the crash has started.
    Function("throwForTest") {
      DispatchQueue.main.async { FixtureCrash.raise() }
      _ = crashStarted.wait(timeout: .now() + 5)
    }
  }
}

enum FixtureCrash {
  @inline(never) static func fault(_ target: UnsafeMutablePointer<Int32>) {
    target.pointee = 1
  }

  @inline(never) static func segv() {
    fault(UnsafeMutablePointer(bitPattern: 8)!)
    print("not reached")
  }

  @inline(never) static func stop() {
    abort()
  }

  @inline(never) static func raise() {
    NSException(
      name: NSExceptionName("DuckpanelTestException"), reason: "duckpanel test NSException", userInfo: nil
    ).raise()
  }
}
