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
  private static let reader = LogReader()
  static func prepare() { reader.prepare() }
  static func read(_ done: @escaping ([String]) -> Void) { reader.read(done) }
}

final class LogReader {
  private let queue = DispatchQueue(label: "Duckpanel.Logs", qos: .utility)
  private let now: () -> Date
  private let query: (Date) throws -> AnySequence<LogEntry?>
  private var lines: [(date: Date, message: String, text: String)] = []

  init(now: @escaping () -> Date = Date.init, query: @escaping (Date) throws -> AnySequence<LogEntry?> = systemQuery()) {
    self.now = now
    self.query = query
  }

  private let lock = NSLock()
  private var reading = false
  private var prepared = false

  func prepare() {
    lock.lock()
    defer { lock.unlock() }
    guard !prepared else { return }
    prepared = true
    queue.async { _ = self.refresh() }
  }

  func read(_ done: @escaping ([String]) -> Void) {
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
    queue.async { [self] in
      let lines = refresh()
      lock.lock()
      reading = false
      lock.unlock()
      finish(lines)
    }
    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(1500)) { finish([]) }
  }

  // Only the serial queue touches the store or cached lines. The last line is the cursor.
  private func refresh() -> [String] {
    let cutoff = now().addingTimeInterval(-600)
    lines.removeAll { $0.date < cutoff }
    let cursor = lines.last?.date
    guard let entries = try? query(cursor ?? cutoff) else { return [] }
    let deadline = DispatchTime.now() + 1
    for entry in entries {
      guard DispatchTime.now() < deadline else { break }
      guard let log = entry, log.date >= cutoff, cursor.map({ log.date > $0 }) ?? true,
            !log.subsystem.hasPrefix("com.apple."), log.subsystem != "com.facebook.react.log",
            !lines.contains(where: { $0.date == log.date && $0.message == log.composedMessage })
      else { continue }
      if lines.count == 500 {
        guard log.date >= lines[0].date else { continue }
        lines.removeFirst()
      }
      let previous = lines.lastIndex { $0.date <= log.date } ?? -1
      lines.insert((log.date, log.composedMessage, format(log)), at: previous + 1)
    }
    let latestCutoff = now().addingTimeInterval(-600)
    lines.removeAll { $0.date < latestCutoff }
    return lines.map(\.text)
  }

  private let date: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  private func format(_ log: LogEntry) -> String {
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

private func systemQuery() -> (Date) throws -> AnySequence<LogEntry?> {
  var store: OSLogStore?
  let predicate = NSPredicate(format: "NOT (subsystem BEGINSWITH %@)", "com.apple.")
  return { since in
    if store == nil { store = try OSLogStore(scope: .currentProcessIdentifier) }
    guard let store else { return AnySequence([]) }
    let entries = try store.getEntries(at: store.position(date: since), matching: predicate)
    return AnySequence(entries.lazy.map { entry -> LogEntry? in
      guard let log = entry as? OSLogEntryLog else { return nil }
      return LogEntry(
        date: log.date, level: log.level, subsystem: log.subsystem,
        category: log.category, composedMessage: log.composedMessage)
    })
  }
}

struct LogEntry: Equatable {
  let date: Date
  let level: OSLogEntryLog.Level
  let subsystem: String
  let category: String
  let composedMessage: String
}
