import Foundation

/**
 Signals and uncaught NSExceptions. While installed, each run has a record file `<id>.fatal`: a fixed
 region holding the crash context JavaScript last pushed (that run's release, app version, session,
 screen and trail), then whatever the handlers write when the run crashes. At the next start a record
 with a crash becomes a report with that run's context and the time of the crash; one without is
 deleted. A record stays until JavaScript has queued its report.
 */
final class Crashes: @unchecked Sendable {
  static let shared = Crashes()
  private static let region = 16 * 1024
  private static let contextKeys = ["$release", "$app_version", "$session_id", "$screen_name", "$trail"]

  private let lock = NSLock()
  private var writer: OpaquePointer?
  private var descriptor: Int32 = -1
  private var context = Data("{}".utf8)

  private static let dir: URL? = FileManager.default.urls(
    for: .applicationSupportDirectory, in: .userDomainMask
  ).first?.appendingPathComponent("duckpanel-crashes")

  /**
   Only the app's own code is in-app: not the system's images, nor the React Native, Hermes and Expo
   frameworks every app ships inside its bundle.
   */
  static func inApp(_ bundled: Bool, _ name: String) -> Bool {
    let lower = name.lowercased()
    return bundled && !["react", "hermes", "expo", "folly", "yoga", "rct"].contains { lower.hasPrefix($0) }
  }

  /** Whether an uncaught NSException has started in this process. */
  static var crashed: Bool { DPExceptionStarted() != 0 }

  /** Starts this run and returns earlier runs' crashes as `{ id, fields, time }`. */
  func start(capture: Bool) -> [[String: Any]] {
    lock.withLock {
      stopLocked()
      guard var dir = Self.dir else { return [] }
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? dir.setResourceValues(values)
      var records: [[String: Any]] = []
      let files = (try? FileManager.default.contentsOfDirectory(
        at: dir, includingPropertiesForKeys: nil)) ?? []
      for url in files where url.pathExtension == "fatal" {
        if capture, let record = Self.recover(url) {
          records.append(record)
        } else {
          try? FileManager.default.removeItem(at: url)
        }
      }
      if capture { install(dir) }
      return records
    }
  }

  func setContext(_ json: String) {
    lock.withLock {
      context = Data(json.utf8)
      // Once an exception has started, its record is written: the file's time stays the crash's.
      guard descriptor >= 0, !Self.crashed, let header = Self.header(context) else { return }
      // The handlers write after the region, at the descriptor's own offset.
      _ = header.withUnsafeBytes { pwrite(descriptor, $0.baseAddress, $0.count, 0) }
    }
  }

  func stop() {
    lock.withLock { stopLocked() }
  }

  /** The report about an earlier run is queued: its record goes. */
  func clear(_ id: String) {
    guard UUID(uuidString: id) != nil, let dir = Self.dir else { return }
    try? FileManager.default.removeItem(at: dir.appendingPathComponent(id + ".fatal"))
  }

  /** The person opted out: every record goes, this run's too. */
  func clearAll() {
    lock.withLock {
      context = Data("{}".utf8)
      guard let dir = Self.dir else { return }
      let files = (try? FileManager.default.contentsOfDirectory(
        at: dir, includingPropertiesForKeys: nil)) ?? []
      for url in files where url.pathExtension == "fatal" {
        try? FileManager.default.removeItem(at: url)
      }
    }
  }

  private func install(_ dir: URL) {
    let url = dir.appendingPathComponent(UUID().uuidString.lowercased() + ".fatal")
    let fd = open(url.path, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { return }
    let header = Self.header(context) ?? Self.header(Data("{}".utf8))!
    guard header.withUnsafeBytes({ write(fd, $0.baseAddress, $0.count) }) == header.count,
      let handle = DPInstall(fd, nil, nil)
    else {
      close(fd)
      unlink(url.path)
      return
    }
    descriptor = fd
    writer = handle
  }

  private func stopLocked() {
    guard let writer else { return }
    // Closes the descriptor once no handler is using it.
    DPRemove(writer)
    self.writer = nil
    descriptor = -1
  }

  /** The context JSON, space-padded, ending in a newline at the end of the region. */
  private static func header(_ json: Data) -> Data? {
    guard json.count < region else { return nil }
    var data = json
    data.append(Data(repeating: 0x20, count: region - 1 - json.count))
    data.append(10)
    return data
  }

  private static func recover(_ url: URL) -> [String: Any]? {
    guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
      size > region, size <= 1024 * 1024,
      let data = try? Data(contentsOf: url)
    else { return nil }
    let id = url.deletingPathExtension().lastPathComponent
    let context =
      (try? JSONSerialization.jsonObject(with: data.prefix(region))) as? [String: Any] ?? [:]
    let fields = data.dropFirst(region).split(separator: 0, omittingEmptySubsequences: false)
    guard fields.count >= 3, fields.contains(where: { !$0.isEmpty }) else { return nil }
    let signal = fields[0] == Data([0xff]) + Data("SIG".utf8)
    let offset = signal ? 1 : 0
    var report: [String: Any] = [:]
    for key in contextKeys { if let value = context[key], !(value is NSNull) { report[key] = value } }
    report["$error_type"] = String(decoding: fields[offset], as: UTF8.self)
    report["$error_message"] = String(decoding: fields[offset + 1], as: UTF8.self)
    report["$mechanism"] = signal ? "signal" : "exception"
    report["$fatal"] = true
    // The handlers' own trail ring is never filled: the trail comes from the context.
    if signal {
      recoverStack(fields.dropFirst(3).dropLast(), into: &report)
    } else {
      let frames = fields.dropFirst(2).dropLast().compactMap {
        frame(String(decoding: $0, as: UTF8.self))
      }
      report["$frames"] = Array(frames.drop { $0["in_app"] as? Bool != true })
    }
    var record: [String: Any] = ["id": id, "fields": report]
    // The handler's write is the file's last.
    if let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?
      .contentModificationDate
    {
      record["time"] = (modified.timeIntervalSince1970 * 1000).rounded()
    }
    return record
  }

  private static func recoverStack(_ fields: ArraySlice<Data>, into report: inout [String: Any]) {
    DPImagesStart()
    var modules: [[String: Any]] = []
    var frames: [[String: Any]] = []
    var locations: [(base: UInt, app: Bool, loaded: DPImage?)] = []
    for field in fields where field.first == UInt8(ascii: "M") {
      let parts = String(decoding: field.dropFirst(), as: UTF8.self).split(
        separator: ":", maxSplits: 4)
      guard parts.count == 5, let base = UInt(parts[0], radix: 16), parts[1].count == 32 else {
        break
      }
      var id = String(parts[1])
      for offset in [20, 16, 12, 8] {
        id.insert("-", at: id.index(id.startIndex, offsetBy: offset))
      }
      guard let uuid = UUID(uuidString: id) else { break }
      let app = inApp(parts[3] == "1", String(parts[4]))
      let loaded =
        app
        ? nil
        : (0..<DPImageCount()).lazy.compactMap { DPImageAt($0)?.pointee }.first {
          UUID(uuid: $0.uuid) == uuid
        }
      locations.append((base, app, loaded))
      modules.append([
        "name": String(parts[4]), "arch": String(parts[2]), "debug_id": id,
        "base": "0x" + String(base, radix: 16),
      ])
    }
    for field in fields where field.first == UInt8(ascii: "F") {
      let parts = String(decoding: field.dropFirst(), as: UTF8.self).split(separator: ":")
      guard parts.count == 2, let addr = UInt(parts[0], radix: 16),
        let index = Int(parts[1], radix: 16), locations.indices.contains(index)
      else { continue }
      let location = locations[index]
      var frame: [String: Any] = [
        "kind": "native", "addr": "0x" + String(addr, radix: 16), "module": index,
        "in_app": location.app,
      ]
      if let image = location.loaded, image.textEnd > image.base, addr >= location.base,
        addr - location.base < image.textEnd - image.base
      {
        frame["function"] = Hangs.function(at: image.base + (addr - location.base))
      }
      frames.append(frame)
    }
    report["$frames"] = frames
    report["$modules"] = modules
  }

  /** One line of `callStackSymbols` as a text frame. */
  private static func frame(_ symbol: String) -> [String: Any]? {
    let pieces = symbol.components(separatedBy: " 0x")
    guard pieces.count >= 2 else { return nil }
    let image =
      pieces[0].split(maxSplits: 1, whereSeparator: { $0.isWhitespace }).last.map(String.init)?
      .trimmingCharacters(in: .whitespaces) ?? ""
    let function =
      pieces[1].split(maxSplits: 1, whereSeparator: { $0.isWhitespace }).dropFirst().first.map(
        String.init)?.components(separatedBy: " + ").first ?? "unknown"
    let system = [
      "CoreFoundation", "Foundation", "UIKitCore", "AppKit", "SwiftUI", "lib", "dyld",
      "CoreGraphics",
    ].contains { image.hasPrefix($0) }
    return ["function": function, "file": image, "in_app": !system && inApp(true, image)]
  }
}
