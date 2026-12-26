import ImageIO
import QuartzCore
import UIKit

/** What a view marked with a reserved `nativeID` asks of a screenshot. */
enum CaptureMarker { case noCapture, masked, unmasked }

extension UIView {
  /**
   React Native keeps a component's `nativeID` on its native view: `nativeId` on the new architecture's
   component views, `nativeID` on the old one's. Read through the getter only where the view has one.
   */
  @MainActor var duckpanelNativeID: String? {
    for key in ["nativeId", "nativeID"] where responds(to: NSSelectorFromString(key)) {
      return value(forKey: key) as? String
    }
    return nil
  }

  @MainActor var duckpanelCapture: CaptureMarker? {
    switch duckpanelNativeID {
      case "duckpanel-no-capture": return .noCapture
      case "duckpanel-mask": return .masked
      case "duckpanel-unmask": return .unmasked
      default: return nil
    }
  }
}

private final class Reply<T>: @unchecked Sendable {
  var value: T?
  let ready = DispatchSemaphore(value: 0)
}

/**
 The key window, drawn with `CALayer.render(in:)`. With masking, every layer with contents, every text layer,
 every text input and web view, and every unknown leaf layer is covered with a solid block before encoding,
 except inside a view marked unmasked. Nothing is returned when masking cannot be proven: no window, a
 no-capture view shown, more than 20,000 layers, a rect that is not finite (or that overflowed), or a main thread busy past the
 deadline.
 */
enum Screenshot {
  /** The key window of the scene in the foreground, if any. */
  @MainActor static func window() -> UIView? {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive && $0.keyWindow != nil }?.keyWindow
  }

  /** JPEG at quality 0.7 and, when that is above 300 KiB, also at 0.4. */
  static func capture(mask: Bool, timeout: TimeInterval = 1) -> [Data]? {
    let deadline = DispatchTime.now() + timeout
    let image: CGImage? = onMain(deadline: deadline) {
      guard let root = window(), !blocked(root) else { return nil }
      return bitmap(root, scale: root.traitCollection.displayScale, mask: mask)
    }
    guard let image, let first = jpeg(image, quality: 0.7) else { return nil }
    if first.count <= 307_200 { return [first] }
    return jpeg(image, quality: 0.4).map { [first, $0] } ?? [first]
  }

  private static func onMain<T>(deadline: DispatchTime, _ work: @escaping @MainActor () -> T?) -> T? {
    if Thread.isMainThread {
      var value: T?
      DPAttempt { value = MainActor.assumeIsolated { work() } }
      return value
    }
    let reply = Reply<T>()
    DispatchQueue.main.async {
      guard .now() < deadline else { return }
      DPAttempt { reply.value = MainActor.assumeIsolated { work() } }
      reply.ready.signal()
    }
    return reply.ready.wait(timeout: deadline) == .success ? reply.value : nil
  }

  @MainActor static func blocked(_ root: UIView) -> Bool {
    var pending = [root]
    while let view = pending.popLast() {
      guard !view.isHidden, view.alpha > 0 else { continue }
      if view.duckpanelCapture == .noCapture { return true }
      pending += view.subviews
    }
    return false
  }

  static func jpeg(_ image: CGImage, quality: Double) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }

  @MainActor static func bitmap(_ view: UIView, scale: CGFloat, mask: Bool) -> CGImage? {
    let root = view.layer
    let bounds = root.bounds
    let factor = min(scale, 1280 / max(bounds.width, bounds.height))
    guard !bounds.isEmpty, !bounds.isInfinite, factor > 0, factor.isFinite,
      let context = CGContext(
        data: nil, width: Int(min(1280, ceil(bounds.width * factor))),
        height: Int(min(1280, ceil(bounds.height * factor))), bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    context.translateBy(x: 0, y: CGFloat(context.height))
    context.scaleBy(x: 1, y: -1)
    context.scaleBy(x: factor, y: factor)
    context.translateBy(x: -bounds.minX, y: -bounds.minY)
    var hidden: [CGRect] = []
    var safe: [CGRect] = []
    if mask {
      var views = [view]
      let web: AnyClass? = NSClassFromString("WKWebView")
      while let item = views.popLast() {
        guard !item.isHidden else { continue }
        views += item.subviews
        let text = item is UITextField || item is UITextView || item is UISearchBar
        let marker = item.duckpanelCapture
        guard marker != nil || text || web.map({ item.isKind(of: $0) }) == true else { continue }
        let rect = item.convert(item.bounds, to: view)
        guard rect.isUsable else { return nil }
        if marker == .unmasked { safe.append(rect) } else { hidden.append(rect) }
      }
      let known: [CALayer.Type] = [
        CALayer.self, CAShapeLayer.self, CAGradientLayer.self, CATransformLayer.self,
        CAReplicatorLayer.self, CAScrollLayer.self,
      ]
      var layers = [root]
      var count = 0
      while let layer = layers.popLast() {
        count += 1
        guard count <= 20000 else { return nil }
        guard !layer.isHidden, layer.opacity >= 0.01 else { continue }
        let children = layer.sublayers ?? []
        if layer.bounds.isEmpty {
          if !layer.masksToBounds { layers += children }
          continue
        }
        layers += children
        if layer.contents != nil || layer is CATextLayer
          || (children.isEmpty
            && (layer.needsDisplay() || !known.contains(where: { type(of: layer) == $0 })))
        {
          let rect = layer.convert(layer.bounds, to: root)
          guard rect.isUsable else { return nil }
          hidden.append(rect)
        }
      }
    }
    root.render(in: context)
    context.setFillColor(gray: 0, alpha: 1)
    context.setShouldAntialias(false)
    for rect in hidden where !safe.contains(where: { $0.contains(rect) }) {
      context.fill(rect.insetBy(dx: -1, dy: -1).intersection(bounds))
    }
    return context.makeImage()
  }
}

extension CGRect {
  /** Core Animation turns a rect that overflows into the infinite rect, whose corners are finite: bad as well. */
  fileprivate var isUsable: Bool {
    !isNull && !isInfinite && minX.isFinite && minY.isFinite && maxX.isFinite && maxY.isFinite
  }
}
