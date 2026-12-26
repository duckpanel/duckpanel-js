import UIKit

@MainActor
final class Taps: NSObject, UIGestureRecognizerDelegate {
  static let shared = Taps()
  private let tap = UITapGestureRecognizer()
  private var emit: (([String: Any]) -> Void)?
  private var target: String?

  private override init() {
    super.init()
    tap.cancelsTouchesInView = false
    tap.delaysTouchesEnded = false
    tap.delegate = self
    tap.addTarget(self, action: #selector(report))
  }

  func start(_ send: @escaping ([String: Any]) -> Void) {
    emit = send
    NotificationCenter.default.addObserver(self, selector: #selector(attach(_:)),
      name: UIWindow.didBecomeKeyNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(attach(_:)),
      name: UIApplication.didBecomeActiveNotification, object: nil)
    attach(nil)
  }

  func stop() {
    NotificationCenter.default.removeObserver(self)
    tap.view?.removeGestureRecognizer(tap)
    emit = nil
    target = nil
  }

  @objc private func attach(_ notification: Notification?) {
    guard let window = Screenshot.window(), tap.view !== window else { return }
    window.addGestureRecognizer(tap)
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                         shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    guard let hit = touch.view else { return false }
    var view: UIView? = hit
    var id: String?
    while let current = view {
      if current is UITextInput || current.duckpanelNativeID == "duckpanel-no-frustration" { return false }
      if id == nil, let value = current.accessibilityIdentifier,
         value.range(of: #"\A[A-Za-z][A-Za-z_-]{0,39}\z"#, options: .regularExpression) != nil {
        id = value
      }
      view = current.superview
    }
    let name = String(describing: type(of: hit)) + (id.map { "#" + $0 } ?? "")
    target = String(name.prefix(120))
    return true
  }

  @objc private func report() {
    guard let window = tap.view, let target else { return }
    let point = tap.location(in: window)
    emit?(["x": point.x, "y": point.y, "width": window.bounds.width,
           "height": window.bounds.height, "target": target])
  }
}
