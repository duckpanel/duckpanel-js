// From the package root: cat ios/CrashRun.swift test/oom.swift | swift -
import Foundation

let current = CrashRun(version: "1", build: "2", os: "3", boot: "4", debugger: false)
var previous = current
previous.foreground = true
func report(_ run: CrashRun, simulator: Bool = false, mac: Bool = false, hang: Bool = false) -> [String: Any]? {
  run.oom(current: current, simulator: simulator, onMac: mac, hang: hang)
}
let fields = report(previous)!
assert(fields["$mechanism"] as? String == "oom")
assert(fields["$error_type"] as? String == "OutOfMemory")
assert(fields["$probable"] as? Bool == true)
assert(fields["$fatal"] as? Bool == true)
assert(fields["$handled"] as? Bool == false)
assert(report(current) == nil)
assert(report(previous, simulator: true) == nil)
assert(report(previous, mac: true) == nil)
assert(report(previous, hang: true) == nil)
for key in [\CrashRun.version, \.build, \.os, \.boot] {
  var changed = previous
  changed[keyPath: key] = "other"
  assert(report(changed) == nil)
  changed[keyPath: key] = ""
  assert(changed.oom(current: changed, simulator: false, onMac: false, hang: false) == nil)
}
previous.ended = true
assert(report(previous) == nil)
previous.ended = false
previous.debugger = true
assert(report(previous) == nil)
previous.debugger = nil
assert(report(previous) == nil)

let context = Data(#"{"$release":"old","$app_version":"1","$session_id":"id","$screen_name":"Cart","$trail":[{}]}"#.utf8)
let header = CrashRun.header(context, current)!
assert(header.count == 16384)
let (saved, run) = CrashRun.read(header + Data("signal".utf8))
assert(run?.boot == current.boot)
assert(saved["$release"] as? String == "old")
assert(saved["$app_version"] as? String == "1")
assert(saved["$session_id"] as? String == "id")
assert(saved["$screen_name"] as? String == "Cart")
assert((saved["$trail"] as? [Any])?.count == 1)
let (legacy, missing) = CrashRun.read(CrashRun.header(context, nil)!)
assert(missing == nil && legacy["$release"] as? String == "old")
print("OOM checks passed")
