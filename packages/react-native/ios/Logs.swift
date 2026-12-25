import Foundation
import OSLog

/**
 The app's own recent unified log for a report's log attachment: this process's entries of the last 10 minutes, not
 Apple's (`com.apple.*`) and not React Native's copy of the JS console (`com.facebook.react.log`, whose lines the
 console wrapper already holds), the newest 500, oldest first. Read off the caller's thread: the entries for up to
 1 s once the store has them (opening it alone can take a second or more), and nothing when the whole read is not done
 within 1.5 s, the attachment's own wait for it. Never throws.
 */
enum Logs {
  private static let lock = NSLock()
  private static var reading = false
  private static var prepared = false

  /**
   The first query of the store in a process takes much longer than the next ones (seconds on a busy device), long
   enough to miss the read's deadline at the first report. One query at start, off the main thread, whose entries are
   not read, makes that report's read quick. Once per process.
   */
  static func prepare() {
    lock.lock()
    let first = !prepared
    prepared = true
    lock.unlock()
    guard first else { return }
    DispatchQueue.global(qos: .utility).async {
      guard let store = try? OSLogStore(scope: .currentProcessIdentifier) else { return }
      _ = try? store.getEntries(at: store.position(date: Date().addingTimeInterval(-600)), matching: predicate)
    }
  }

  static func read(_ done: @escaping ([String]) -> Void) {
    // A read still stuck in the store from an earlier report: nothing, rather than a second one.
    lock.lock()
    let busy = reading
    reading = true
    lock.unlock()
    if busy { return done([]) }

    let once = NSLock()
    var finished = false
    func finish(_ lines: [String]) {
      once.lock()
      let first = !finished
      finished = true
      once.unlock()
      if first { done(lines) }
    }
    DispatchQueue.global(qos: .userInitiated).async {
      let lines = readLog()
      lock.lock()
      reading = false
      lock.unlock()
      finish(lines)
    }
    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(1500)) { finish([]) }
  }
}

private let reactConsole = "com.facebook.react.log"
private let predicate = NSPredicate(format: "NOT (subsystem BEGINSWITH %@)", "com.apple.")

func readLog(store: () throws -> OSLogStore = { try OSLogStore(scope: .currentProcessIdentifier) })
  -> [String]
{
  guard let store = try? store() else { return [] }
  let start = store.position(date: Date().addingTimeInterval(-600))
  guard let entries = try? store.getEntries(at: start, matching: predicate) else {
    return []
  }
  return readLog(
    entries: entries.lazy.map { entry -> LogEntry? in
      guard let log = entry as? OSLogEntryLog, log.subsystem != reactConsole else { return nil }
      return LogEntry(
        date: log.date, level: log.level, subsystem: log.subsystem,
        category: log.category, composedMessage: log.composedMessage)
    })
}

struct LogEntry: Equatable {
  let date: Date
  let level: OSLogEntryLog.Level
  let subsystem: String
  let category: String
  let composedMessage: String
}

func readLog(entries: some Sequence<LogEntry?>) -> [String] {
  let deadline = DispatchTime.now() + 1
  var newest = [LogEntry]()
  for entry in entries {
    guard DispatchTime.now() < deadline else { break }
    guard let log = entry else { continue }
    guard !newest.contains(log) else { continue }
    if newest.count == 500 {
      guard log.date >= newest[0].date else { continue }
      newest.removeFirst()
    }
    let previous = newest.lastIndex { $0.date <= log.date } ?? -1
    newest.insert(log, at: previous + 1)
  }

  let date = ISO8601DateFormatter()
  date.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return newest.map { log in
    let level: String
    switch log.level {
    case .debug: level = "debug"
    case .info: level = "info"
    case .notice: level = "notice"
    case .error: level = "error"
    case .fault: level = "fault"
    default: level = "undefined"
    }
    let source = log.subsystem.isEmpty ? "" : "\(log.subsystem)[\(log.category)] "
    let message = log.composedMessage.split(
      omittingEmptySubsequences: false, whereSeparator: \.isNewline
    ).joined(separator: " ")
    return "\(date.string(from: log.date)) \(level) \(source)\(message)"
  }
}
