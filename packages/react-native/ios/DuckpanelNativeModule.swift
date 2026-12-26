import ExpoModulesCore
import UIKit

public class DuckpanelNativeModule: Module {
  private var isStarted = false

  public func definition() -> ModuleDefinition {
    Name("DuckpanelNative")
    Events("start", "frames", "hang", "tap")

    Function("version") { "1" }
    Function("started") { self.isStarted }
    Function("savedHang") { Hangs.saved() }
    Function("clearHang") { Hangs.clear() }
    Function("setContext") { (json: String) in Crashes.shared.setContext(json) }
    Function("crashed") { Crashes.crashed }
    Function("markFatal") { Crashes.shared.markFatal() }
    Function("clearRecord") { (id: String) in Crashes.shared.clear(id) }
    Function("clearRecords") { Crashes.shared.clearAll() }
    Function("start") { (options: [String: Any]) -> [[String: Any]] in
      self.isStarted = true
      let taps = options["frustration"] as? Bool == true
      let frames = options["frames"] as? Bool == true
      let enabled = options["appStart"] as? Bool == true
      let hangs = options["hangs"] as? Bool == true
      let errorMs = options["hangErrorMs"] as? Double ?? 2000
      DispatchQueue.main.async {
        Taps.shared.stop()
        if taps {
          Taps.shared.start { [weak self] event in self?.sendEvent("tap", event) }
        }
        Frames.shared.stop()
        Hangs.shared.stop()
        if hangs {
          Hangs.shared.start(errorMs: errorMs) { [weak self] ms, error in
            var event: [String: Any] = ["ms": ms]
            if let error { event["error"] = error }
            self?.sendEvent("hang", event)
          }
        }
        if frames {
          Frames.shared.start { [weak self] batch in
            self?.sendEvent("frames", ["durations": batch])
          }
        }
        if enabled {
          AppStarts.shared.enable { [weak self] ms, kind in
            self?.sendEvent("start", ["ms": ms, "kind": kind])
          }
        } else {
          AppStarts.shared.disable()
        }
      }
      return Crashes.shared.start(capture: options["captureErrors"] as? Bool == true)
    }
    // Off the main thread: the drawing hops to it within a 1 s deadline, the encoding does not.
    AsyncFunction("screenshot") { (mask: Bool) -> [Data]? in Screenshot.capture(mask: mask) }
    // Off the main thread, within 1 s: what was read by then, or nothing.
    AsyncFunction("logs") { (promise: Promise) in Logs.read { promise.resolve($0) } }
    Function("prepareLogs") { Logs.prepare() }
    Function("stop") { self.stop() }
    OnDestroy { self.stop() }
  }

  private func stop() {
    isStarted = false
    Crashes.shared.stop()
    DispatchQueue.main.async {
      Taps.shared.stop()
      Frames.shared.stop()
      Hangs.shared.stop()
      AppStarts.shared.disable()
    }
  }
}

/** Arms the cold start measurement when the app finishes launching, long before JavaScript runs. */
public class DuckpanelAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    AppStarts.shared.launch(application)
    return true
  }
}

/**
 Cold and warm starts, on the main thread. `launch` runs at launch: the cold start (process start to
 the first display link tick after becoming active) waits here until JavaScript enables start measuring.
 Warm starts (entering the foreground to the next tick) are measured only while enabled.
 */
@MainActor final class AppStarts: NSObject {
  static let shared = AppStarts()
  private var launched = false
  private var observing = false
  private var emit: ((Double, String) -> Void)?
  private var cold: Double?
  private var pending: (Double, String)?
  private var link: CADisplayLink?

  func launch(_ application: UIApplication) {
    guard !launched else { return }
    launched = true
    // Already active or prewarmed by the system: not a cold start. Under the scene life cycle the app
    // is still in the background state here, so `.inactive` cannot be required.
    guard application.applicationState != .active,
          ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" else { return }
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    var info = kinfo_proc()
    var size = MemoryLayout.size(ofValue: info)
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size else { return }
    let time = info.kp_proc.p_starttime
    guard time.tv_sec > 0 else { return }
    let age = Date().timeIntervalSince1970 - (Double(time.tv_sec) + Double(time.tv_usec) / 1_000_000)
    guard age >= 0 else { return }
    pending = (CACurrentMediaTime() - age, "cold")
    observe()
  }

  func enable(_ emit: @escaping (Double, String) -> Void) {
    self.emit = emit
    observe()
    if let ms = cold {
      cold = nil
      emit(ms, "cold")
    }
  }

  func disable() {
    emit = nil
    if pending?.1 == "warm" { cancel() }
    if pending == nil { unobserve() }
  }

  private func observe() {
    guard !observing else { return }
    observing = true
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(foreground), name: UIApplication.willEnterForegroundNotification, object: nil)
    center.addObserver(self, selector: #selector(active), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(cancel), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(cancel), name: UIApplication.didEnterBackgroundNotification, object: nil)
  }

  private func unobserve() {
    guard observing else { return }
    observing = false
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func foreground() {
    if emit != nil, pending?.1 != "cold" { pending = (CACurrentMediaTime(), "warm") }
  }

  @objc private func active() {
    guard pending != nil, link == nil else { return }
    let display = CADisplayLink(target: self, selector: #selector(tick))
    link = display
    display.add(to: .main, forMode: .common)
  }

  @objc private func tick() {
    let start = pending
    cancel()
    guard let (time, kind) = start else { return }
    let ms = (CACurrentMediaTime() - time) * 1000
    if let emit { emit(ms, kind) } else if kind == "cold" { cold = ms }
  }

  @objc private func cancel() {
    link?.invalidate()
    link = nil
    pending = nil
    if emit == nil { unobserve() }
  }
}

@MainActor private final class Frames: NSObject {
  static let shared = Frames()
  private var emit: (([Double]) -> Void)?
  private var link: CADisplayLink?
  private var previous: CFTimeInterval?
  private var lastBatch: CFTimeInterval = 0
  private var batch: [Double] = []

  func start(_ emit: @escaping ([Double]) -> Void) {
    self.emit = emit
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(resume), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(pause), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(pause), name: UIApplication.didEnterBackgroundNotification, object: nil)
    if UIApplication.shared.applicationState == .active { resume() }
  }

  func stop() {
    NotificationCenter.default.removeObserver(self)
    pause()
    emit = nil
  }

  @objc private func pause() {
    link?.invalidate()
    link = nil
    previous = nil
    batch.removeAll()
  }

  @objc private func resume() {
    guard link == nil, emit != nil else { return }
    lastBatch = CACurrentMediaTime()
    let display = CADisplayLink(target: self, selector: #selector(tick))
    link = display
    display.add(to: .main, forMode: .common)
  }

  @objc private func tick() {
    let now = CACurrentMediaTime()
    defer { previous = now }
    guard let previous else { return }
    batch.append((now - previous) * 1000)
    if now - lastBatch >= 1 {
      lastBatch = now
      emit?(batch)
      batch.removeAll(keepingCapacity: true)
    }
  }
}
