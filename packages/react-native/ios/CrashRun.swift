import Foundation

struct CrashRun: Codable, Sendable {
  var version: String
  var build: String
  var os: String
  var boot: String
  var debugger: Bool?
  var foreground = false
  var ended = false
  static let region = 16 * 1024

  /** One JSON line each for context and optional run state, space-padded, ending in a newline at the end of the region. */
  static func header(_ json: Data, _ run: CrashRun?) -> Data? {
    guard json.count < region else { return nil }
    var data = json
    if let run, let state = try? JSONEncoder().encode(run), json.count + state.count + 1 < region {
      data.append(10)
      data.append(state)
    }
    data.append(Data(repeating: 0x20, count: region - 1 - data.count))
    data.append(10)
    return data
  }

  static func read(_ data: Data) -> ([String: Any], CrashRun?) {
    let lines = data.prefix(region).split(separator: 10, maxSplits: 1)
    let context = lines.first.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    let run = lines.count == 2 ? try? JSONDecoder().decode(CrashRun.self, from: lines[1]) : nil
    return (context ?? [:], run)
  }

  static func start(_ bundle: Bundle) -> CrashRun {
    CrashRun(
      version: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
      build: bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
      os: kernel("kern.osversion"), boot: kernel("kern.bootsessionuuid"), debugger: traced())
  }

  private static func kernel(_ key: String) -> String {
    var bytes = [UInt8](repeating: 0, count: 256)
    var size = bytes.count
    guard sysctlbyname(key, &bytes, &size, nil, 0) == 0 else { return "" }
    return String(bytes: bytes.prefix(size).prefix { $0 != 0 }, encoding: .utf8) ?? ""
  }

  private static func traced() -> Bool? {
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    var info = kinfo_proc()
    var size = MemoryLayout.size(ofValue: info)
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout.size(ofValue: info)
    else { return nil }
    return info.kp_proc.p_flag & P_TRACED != 0
  }

  func oom(current: CrashRun, simulator: Bool, onMac: Bool, hang: Bool) -> [String: Any]? {
    guard !simulator, !onMac, !hang, foreground, !ended, debugger == false,
      [\CrashRun.version, \.build, \.os, \.boot].allSatisfy({
        !self[keyPath: $0].isEmpty && self[keyPath: $0] == current[keyPath: $0]
      })
    else { return nil }
    return [
      "$error_type": "OutOfMemory", "$error_message": "", "$mechanism": "oom", "$probable": true,
      "$handled": false, "$fatal": true, "$frames": [], "$trail": [],
    ]
  }
}
