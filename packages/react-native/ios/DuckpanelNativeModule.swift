import ExpoModulesCore
import UIKit

public class DuckpanelNativeModule: Module {
  private var isStarted = false
  private var starts: AppStarts?

  public func definition() -> ModuleDefinition {
    Name("DuckpanelNative")
    Events("start")

    Function("version") { "1" }
    Function("started") { self.isStarted }
    Function("start") { (options: [String: Any]) in
      self.isStarted = true
      let enabled = options["appStart"] as? Bool == true
      DispatchQueue.main.async {
        self.starts?.stop()
        self.starts = enabled ? AppStarts { [weak self] ms, kind in
          self?.sendEvent("start", ["ms": ms, "kind": kind])
        } : nil
      }
    }
    Function("stop") { self.stop() }
    OnDestroy { self.stop() }
  }

  private func stop() {
    isStarted = false
    DispatchQueue.main.async {
      self.starts?.stop()
      self.starts = nil
    }
  }
}

@MainActor private final class AppStarts: NSObject {
  private static var checkedLaunch = false
  private let emit: (Double, String) -> Void
  private var link: CADisplayLink?
  private var pending: (Double, String)?

  init(emit: @escaping (Double, String) -> Void) {
    self.emit = emit
    super.init()
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(foreground), name: UIApplication.willEnterForegroundNotification, object: nil)
    center.addObserver(self, selector: #selector(active), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(cancel), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(cancel), name: UIApplication.didEnterBackgroundNotification, object: nil)

    guard !Self.checkedLaunch else { return }
    Self.checkedLaunch = true
    guard UIApplication.shared.applicationState == .inactive,
          ProcessInfo.processInfo.environment["ActivePrewarm"] != "1" else { return }
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    var info = kinfo_proc()
    var size = MemoryLayout.size(ofValue: info)
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size else { return }
    let time = info.kp_proc.p_starttime
    guard time.tv_sec > 0 else { return }
    let age = Date().timeIntervalSince1970 - (Double(time.tv_sec) + Double(time.tv_usec) / 1_000_000)
    if age >= 0 { pending = (CACurrentMediaTime() - age, "cold") }
  }

  @objc private func foreground() {
    pending = (CACurrentMediaTime(), "warm")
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
    if let (time, kind) = start { emit((CACurrentMediaTime() - time) * 1000, kind) }
  }

  @objc private func cancel() {
    link?.invalidate()
    link = nil
    pending = nil
  }

  func stop() {
    cancel()
    NotificationCenter.default.removeObserver(self)
  }
}
