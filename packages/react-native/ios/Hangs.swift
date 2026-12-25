import Foundation
import UIKit

/**
 The UI-thread watchdog. While the app is active a thread posts a tick to the main queue every
 100 ms. A tick that runs late is a hang: its duration goes to JavaScript when the main thread
 recovers. Once a hang reaches `errorMs` the main thread's stack is sampled and saved to disk,
 so a run killed during the hang leaves it for the next launch; on recovery it goes to JavaScript
 with the duration and the file is removed. Nothing is measured under a debugger.
 */
final class Hangs: NSObject, @unchecked Sendable {
  static let shared = Hangs()
  static let file: URL? = {
    guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
    else { return nil }
    return dir.appendingPathComponent("duckpanel-hang.json")
  }()

  private let lock = NSLock()
  private var emit: ((Double, String?) -> Void)?
  private var errorMs = 2000.0
  private var generation = 0
  private var pending: Double?
  private var sampled = false
  private var held: String?

  static func saved() -> String? {
    guard let file else { return nil }
    return try? String(contentsOf: file, encoding: .utf8)
  }

  static func clear() {
    guard let file else { return }
    try? FileManager.default.removeItem(at: file)
  }

  /** On the main thread. */
  func start(errorMs: Double, emit: @escaping (Double, String?) -> Void) {
    stop()
    DPMainCapture()
    lock.withLock {
      self.errorMs = errorMs
      self.emit = emit
    }
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(resume), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(pause), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(pause), name: UIApplication.didEnterBackgroundNotification, object: nil)
    if UIApplication.shared.applicationState == .active { resume() }
  }

  /** On the main thread. */
  func stop() {
    NotificationCenter.default.removeObserver(self)
    pause()
    lock.withLock { emit = nil }
  }

  @objc private func resume() {
    let current: Int? = lock.withLock {
      guard emit != nil else { return nil }
      generation += 1
      pending = nil
      return generation
    }
    guard let current else { return }
    let thread = Thread { [weak self] in
      while true {
        Thread.sleep(forTimeInterval: 0.1)
        guard let self, self.check(current) else { return }
      }
    }
    thread.name = "duckpanel-watchdog"
    thread.start()
  }

  @objc private func pause() {
    let discard: Bool = lock.withLock {
      generation += 1
      pending = nil
      defer { held = nil }
      return held != nil
    }
    if discard { Self.clear() }
  }

  /** On the watchdog thread: false once this thread's generation is over. */
  private func check(_ current: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard generation == current else { return false }
    let now = CACurrentMediaTime() * 1000
    if Self.traced() {
      pending = nil
      if held != nil {
        held = nil
        Self.clear()
      }
      return true
    }
    if let pending {
      if !sampled && now - pending >= errorMs {
        sampled = true
        held = Self.sample()
        if let held, let file = Self.file {
          try? FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
          try? held.write(to: file, atomically: true, encoding: .utf8)
        }
      }
      return true
    }
    pending = now
    sampled = false
    DispatchQueue.main.async { [weak self] in
      self?.deliver(current, postedAt: now)
    }
    return true
  }

  private func deliver(_ current: Int, postedAt: Double) {
    let result: (((Double, String?) -> Void), String?)? = lock.withLock {
      guard generation == current, pending == postedAt, let emit else { return nil }
      pending = nil
      defer { held = nil }
      return (emit, held)
    }
    guard let (emit, error) = result else { return }
    let lag = CACurrentMediaTime() * 1000 - postedAt
    if lag >= 250 { emit(lag, error) }
    if error != nil { Self.clear() }
  }

  private static func traced() -> Bool {
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.size
    return sysctl(&mib, 4, &info, &size, nil, 0) == 0 && info.kp_proc.p_flag & P_TRACED != 0
  }

  /** The main thread's stack as JSON `$frames` and `$modules`, or nil. */
  private static func sample() -> String? {
    var addresses = [UInt](repeating: 0, count: 100)
    let count = Int(DPSampleMain(&addresses, 100))
    guard count > 0 else { return nil }
    DPImagesStart()
    let (frames, modules) = report(addresses: Array(addresses.prefix(count)))
    let time = Int64(Date().timeIntervalSince1970 * 1000)
    guard !frames.isEmpty,
      let data = try? JSONSerialization.data(withJSONObject: ["$frames": frames, "$modules": modules, "time": time])
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private static func report(addresses: [UInt]) -> (frames: [[String: Any]], modules: [[String: Any]]) {
    var frames: [[String: Any]] = []
    var modules: [[String: Any]] = []
    var indexes: [Int32: Int] = [:]
    var bytes = 2
    for address in addresses {
      let index = DPImageFind(address)
      guard var image = DPImageAt(index)?.pointee else { continue }
      let name = withUnsafeBytes(of: &image.name) {
        String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self)
      }
      let inApp = Crashes.inApp(image.inApp, name)
      let module = indexes[index] ?? modules.count
      if module == modules.count {
        guard module < 50 else { continue }
        let entry = [
          "name": name, "base": hex(image.base),
          "debug_id": UUID(uuid: image.uuid).uuidString.lowercased(),
          "arch": String(cString: image.arch),
        ]
        guard let size = try? JSONSerialization.data(withJSONObject: entry).count,
          size <= 512, bytes + size + (module == 0 ? 0 : 1) <= 16384
        else { continue }
        bytes += size + (module == 0 ? 0 : 1)
        indexes[index] = module
        modules.append(entry)
      }
      var frame: [String: Any] = [
        "kind": "native", "addr": hex(address), "module": module, "in_app": inApp,
      ]
      if !inApp, let name = function(at: address) {
        frame["function"] = name
      }
      frames.append(frame)
      if frames.count == 100 { break }
    }
    return (frames, modules)
  }

  static func function(at address: UInt) -> String? {
    var info = Dl_info()
    guard let pointer = UnsafeRawPointer(bitPattern: address), dladdr(pointer, &info) != 0,
      let name = info.dli_sname
    else { return nil }
    return String(cString: name)
  }

  private static func hex(_ value: UInt) -> String { "0x" + String(value, radix: 16) }
}
