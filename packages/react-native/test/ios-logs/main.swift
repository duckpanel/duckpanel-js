import Foundation
import OSLog

func check(_ ok: Bool, _ message: String) {
  if !ok { print("FAIL: \(message)"); exit(1) }
}

func read(_ reader: LogReader) -> [String] {
  let done = DispatchSemaphore(value: 0)
  var result = [String]()
  reader.read { result = $0; done.signal() }
  check(done.wait(timeout: .now() + 1.8) == .success, "blocked read")
  return result.map { String($0.split(separator: " ").last!) }
}

var now = Date()
func entry(_ seconds: Int, _ message: String, _ subsystem: String = "app") -> LogEntry {
  LogEntry(date: now.addingTimeInterval(Double(seconds)), level: .info,
           subsystem: subsystem, category: "", composedMessage: message)
}

let started = DispatchSemaphore(value: 0)
let first = entry(-2, "first")
var began = false
let slow = LogReader(now: { now }) { since in
  if since == first.date { return AnySequence([entry(-1, "second")]) }
  check(since == now.addingTimeInterval(-600), "full query window")
  if began {
    Thread.sleep(forTimeInterval: 1)
  } else {
    began = true
    started.signal()
    Thread.sleep(forTimeInterval: 1.2)
  }
  return AnySequence([first])
}
slow.prepare()
started.wait()
Thread.sleep(forTimeInterval: 0.3)
let early = read(slow)
check(early == ["first", "second"], "early report got \(early), expected warm-up + incremental lines")

let stuck = LogReader(now: { now }) { _ in
  DispatchSemaphore(value: 0).wait()
  return AnySequence([])
}
stuck.prepare()
let start = DispatchTime.now()
check(read(stuck).isEmpty, "stuck warm-up")
check(DispatchTime.now() >= start + 1.4 && DispatchTime.now() < start + 1.8, "deadline")
check(read(stuck).isEmpty && DispatchTime.now() < start + 3.3, "second deadline")

var batch = [first]
let reader = LogReader(now: { now }) { _ in AnySequence(batch.map { Optional($0) }) }
check(read(reader) == ["first"], "full query")
batch = [entry(0, "third"), entry(-1, "second"), entry(-1, "second", "other"),
         entry(0, "apple", "com.apple.test"), entry(0, "react", "com.facebook.react.log")]
check(read(reader) == ["first", "second", "third"], "merge, order, duplicates and filters")
now.addTimeInterval(599)
batch = []
check(read(reader) == ["second", "third"], "expiry")
batch = (0...500).map { entry($0 - 500, String($0)) }
check(read(reader) == (1...500).map(String.init), "newest 500")

batch = [entry(0, "one")]
let sameTime = LogReader(now: { now }) { _ in AnySequence(batch.map { Optional($0) }) }
check(read(sameTime) == ["one"], "first message")
batch.append(entry(0, "two"))
let merged = read(sameTime)

var failQuery = false
let unreliable = LogReader(now: { now }) { _ in
  if failQuery { throw CocoaError(.fileReadUnknown) }
  return AnySequence([entry(-599, "old"), entry(0, "recent")])
}
check(read(unreliable) == ["old", "recent"], "cache before query failure")
failQuery = true
now.addTimeInterval(2)
let cached = read(unreliable)
check(merged == ["one", "two"] && cached == ["recent"],
      "same-time merge got \(merged), cached after failure got \(cached)")
