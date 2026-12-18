import CoreGraphics
import Foundation

/// The arithmetic of picking a part of the screen, kept pure so it can be tested.
///
/// Two coordinate systems meet here. AppKit puts the origin at the bottom-left corner of the primary
/// display with y growing upward (NSScreen.frame, NSEvent.mouseLocation). Quartz and ScreenCaptureKit
/// put it at the top-left corner of the primary display with y growing downward (window bounds, the
/// `sourceRect` of a capture, relative to its display).
enum SelectionGeometry {
    /// The rectangle a drag from `a` to `b` spans, kept inside `bounds`.
    static func rect(from a: CGPoint, to b: CGPoint, in bounds: CGRect) -> CGRect {
        let x0 = clamp(min(a.x, b.x), bounds.minX, bounds.maxX), x1 = clamp(max(a.x, b.x), bounds.minX, bounds.maxX)
        let y0 = clamp(min(a.y, b.y), bounds.minY, bounds.maxY), y1 = clamp(max(a.y, b.y), bounds.minY, bounds.maxY)
        return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
    }

    /// `rect` (points) with its edges on whole pixels of a display with `scale` pixels per point.
    static func snapped(_ rect: CGRect, scale: Double) -> CGRect {
        let x0 = (rect.minX * scale).rounded() / scale, x1 = (rect.maxX * scale).rounded() / scale
        let y0 = (rect.minY * scale).rounded() / scale, y1 = (rect.maxY * scale).rounded() / scale
        return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
    }

    /// The pixels a capture of `rect` (points) has at `scale` pixels per point.
    static func pixelSize(_ rect: CGRect, scale: Double) -> (width: Int, height: Int) {
        (max(1, Int((rect.width * scale).rounded())), max(1, Int((rect.height * scale).rounded())))
    }

    /// `rect` moved by (dx, dy) without leaving `bounds`.
    static func moved(_ rect: CGRect, dx: Double, dy: Double, in bounds: CGRect) -> CGRect {
        let x = clamp(rect.minX + dx, bounds.minX, max(bounds.minX, bounds.maxX - rect.width))
        let y = clamp(rect.minY + dy, bounds.minY, max(bounds.minY, bounds.maxY - rect.height))
        return CGRect(x: x, y: y, width: rect.width, height: rect.height)
    }

    /// An AppKit rect on a screen with `screenFrame`, as the rect relative to that display with y
    /// growing downward: what a capture's `sourceRect` takes.
    static func displayRect(_ rect: CGRect, screenFrame: CGRect) -> CGRect {
        CGRect(x: rect.minX - screenFrame.minX, y: screenFrame.maxY - rect.maxY, width: rect.width, height: rect.height)
    }

    /// A Quartz global rect as an AppKit global rect, and back (the conversion is its own inverse).
    /// `primaryHeight` is the height of the display that holds the menu bar.
    static func flipped(_ rect: CGRect, primaryHeight: Double) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    static func flipped(_ point: CGPoint, primaryHeight: Double) -> CGPoint {
        CGPoint(x: point.x, y: primaryHeight - point.y)
    }

    private static func clamp(_ value: Double, _ low: Double, _ high: Double) -> Double { min(max(value, low), high) }
}

/// A window on screen, as the window server lists it. `frame` is in Quartz global coordinates.
struct WindowCandidate: Equatable {
    let id: UInt32
    let frame: CGRect
    let layer: Int
    let alpha: Double
    let ownerPID: Int32
}

enum WindowPicker {
    /// The window a click at `point` (Quartz global) picks: the frontmost ordinary window under it.
    /// `windows` is in front-to-back order. Menus, the Dock, overlays and other windows above the
    /// normal layer are not picked, nor are invisible helper windows.
    static func pick(at point: CGPoint, from windows: [WindowCandidate]) -> WindowCandidate? {
        windows.first { $0.layer == 0 && $0.alpha > 0.01 && $0.frame.width >= 40 && $0.frame.height >= 40 && $0.frame.contains(point) }
    }

    /// The windows on screen, front to back. Asking for bounds and layers needs no permission.
    static func onScreen() -> [WindowCandidate] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] else { return [] }
        return list.compactMap { info in
            guard let id = info[kCGWindowNumber] as? UInt32,
                  let bounds = info[kCGWindowBounds] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
            return WindowCandidate(
                id: id, frame: frame, layer: info[kCGWindowLayer] as? Int ?? 0,
                alpha: info[kCGWindowAlpha] as? Double ?? 1, ownerPID: info[kCGWindowOwnerPID] as? Int32 ?? 0)
        }
    }
}
