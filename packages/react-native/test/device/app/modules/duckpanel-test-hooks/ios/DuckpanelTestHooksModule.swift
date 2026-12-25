import ExpoModulesCore
import Foundation
import OSLog
import UIKit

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

    // One line in this process's unified log, under the fixture's own subsystem.
    Function("logForTest") { (message: String) in
      Logger(subsystem: "dev.duckpanel.fixture", category: "fixture").notice("\(message, privacy: .public)")
    }

    AsyncFunction("measureLogStoreForTest") { () -> [[Int]] in
      let marker = "duckpanel log timing marker"
      Logger(subsystem: "dev.duckpanel.fixture", category: "fixture").notice("\(marker, privacy: .public)")
      let predicate = NSPredicate(format: "NOT (subsystem BEGINSWITH %@)", "com.apple.")
      func milliseconds() -> Int { Int(DispatchTime.now().uptimeNanoseconds / 1_000_000) }

      // Compact rows for a single event: open, getEntries, iteration, count, marker found.
      // A failed stage and any stages it prevented are recorded as -1.
      var shared: OSLogStore?
      func measure(seconds: TimeInterval, reuse: Bool = false) -> [Int] {
        let start = milliseconds()
        guard let store = shared ?? (try? OSLogStore(scope: .currentProcessIdentifier)) else {
          return [-1, -1, -1, -1, -1]
        }
        let open = milliseconds() - start
        if reuse { shared = store }
        let position = store.position(date: Date().addingTimeInterval(-seconds))
        let before = milliseconds()
        guard let entries = try? store.getEntries(at: position, matching: predicate) else {
          return [open, -1, -1, -1, -1]
        }
        let got = milliseconds()
        var count = 0
        var found = false
        for entry in entries {
          count += 1
          if let log = entry as? OSLogEntryLog, log.composedMessage == marker { found = true }
        }
        return [open, got - before, milliseconds() - got, count, found ? 1 : 0]
      }

      var rows = [measure(seconds: 600)]
      for _ in 1...5 { rows.append(measure(seconds: 600)) }
      for _ in 1...5 { rows.append(measure(seconds: 10)) }
      for _ in 1...5 { rows.append(measure(seconds: 600, reuse: true)) }
      return rows
    }

    // How long this process's unified log takes to open and read, with no deadline: for the runner's log.
    AsyncFunction("logStoreTimingForTest") { () -> String in
      let started = Date()
      guard let store = try? OSLogStore(scope: .currentProcessIdentifier) else { return "store failed" }
      let opened = Date()
      let predicate = NSPredicate(format: "NOT (subsystem BEGINSWITH %@)", "com.apple.")
      guard let entries = try? store.getEntries(at: store.position(date: Date().addingTimeInterval(-600)), matching: predicate)
      else { return "getEntries failed" }
      let got = Date()
      var count = 0
      var fixture = false
      for entry in entries {
        count += 1
        if let log = entry as? OSLogEntryLog, log.composedMessage.contains("duckpanel fixture native line") { fixture = true }
      }
      let ms = { (from: Date, to: Date) in Int(to.timeIntervalSince(from) * 1000) }
      return "open \(ms(started, opened)) ms, getEntries \(ms(opened, got)) ms, iterate \(ms(got, Date())) ms, "
        + "\(count) entries, fixture line \(fixture)"
    }

    Function("blockFrameForTest") {
      DispatchQueue.main.async { Thread.sleep(forTimeInterval: 0.72) }
    }

    // Screenshot checks: each one changes the key window so that masking cannot be proven, then undoes it.
    AsyncFunction("addLayersForTest") { (count: Int) -> Int in
      MainActor.assumeIsolated {
        guard let layer = FixtureShots.window()?.layer else { return 0 }
        for _ in 0..<count {
          let extra = CALayer()
          layer.addSublayer(extra)
          FixtureShots.added.append(extra)
        }
        return FixtureShots.count(layer)
      }
    }.runOnQueue(.main)

    // A text layer whose rect in the window overflows: two nested scales of 1e200. Core Animation gives the
    // infinite rect for it.
    AsyncFunction("addBadRectForTest") { () -> Bool in
      MainActor.assumeIsolated {
        guard let layer = FixtureShots.window()?.layer else { return false }
        let outer = CALayer()
        outer.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        outer.transform = CATransform3DMakeScale(1e200, 1e200, 1)
        let inner = CATextLayer()
        inner.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        inner.transform = CATransform3DMakeScale(1e200, 1e200, 1)
        outer.addSublayer(inner)
        layer.addSublayer(outer)
        FixtureShots.added.append(outer)
        return inner.convert(inner.bounds, to: layer).isInfinite
      }
    }.runOnQueue(.main)

    // A leaf layer of a class the screenshot does not know, over the given window rect, in red.
    AsyncFunction("addUnknownLayerForTest") { (x: Double, y: Double, width: Double, height: Double) -> Bool in
      MainActor.assumeIsolated {
        guard let layer = FixtureShots.window()?.layer else { return false }
        let unknown = FixtureLayer()
        unknown.frame = CGRect(x: x, y: y, width: width, height: height)
        unknown.backgroundColor = UIColor.red.cgColor
        layer.addSublayer(unknown)
        FixtureShots.added.append(unknown)
        return true
      }
    }.runOnQueue(.main)

    AsyncFunction("removeLayersForTest") { () -> Int in
      MainActor.assumeIsolated {
        for layer in FixtureShots.added { layer.removeFromSuperlayer() }
        FixtureShots.added.removeAll()
        return FixtureShots.window().map { FixtureShots.count($0.layer) } ?? 0
      }
    }.runOnQueue(.main)

    // Keeps the main thread busy for `ms`, past the screenshot's 1 s deadline.
    Function("blockMainForTest") { (ms: Double) in
      DispatchQueue.main.async { Thread.sleep(forTimeInterval: ms / 1000) }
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

private final class FixtureLayer: CALayer {}

@MainActor enum FixtureShots {
  static var added: [CALayer] = []

  static func window() -> UIWindow? {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive && $0.keyWindow != nil }?.keyWindow
  }

  static func count(_ layer: CALayer) -> Int {
    1 + (layer.sublayers ?? []).reduce(0) { $0 + count($1) }
  }
}
