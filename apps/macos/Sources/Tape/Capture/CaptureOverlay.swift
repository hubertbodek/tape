import AppKit
import Carbon.HIToolbox

/// What the user picked on the overlay.
enum CapturePick {
    /// A rectangle on a screen, in AppKit global coordinates.
    case area(CGRect, screen: NSScreen)
    case window(CGWindowID)
}

/// The picker for an area or a window: one see-through panel over every screen, above full-screen apps.
/// It never activates Tape, so the app in front stays in front and looks it in the picture.
/// Drag picks an area, a click picks the window under the mouse, Space switches between the two, Escape cancels.
@MainActor final class CaptureOverlay {
    private var panels: [OverlayPanel] = []
    private var escape: Hotkey?
    private var continuation: CheckedContinuation<CapturePick?, Never>?
    private var windows: [WindowCandidate] = []
    private(set) var mode: CaptureMode = .area

    var isOpen: Bool { continuation != nil }

    /// Shows the overlay and returns what was picked, or nil when the user cancelled.
    func pick(_ mode: CaptureMode) async -> CapturePick? {
        guard continuation == nil else { return nil }
        self.mode = mode == .window ? .window : .area
        windows = WindowPicker.onScreen()
        // The key panel gets Escape; this catches it even when no panel could become key.
        escape = Hotkey(keyCode: kVK_Escape, modifiers: 0) { [weak self] in self?.finish(nil) }
        let mouse = NSEvent.mouseLocation
        for screen in NSScreen.screens {
            let panel = OverlayPanel(screen: screen, overlay: self)
            panels.append(panel)
            panel.orderFrontRegardless()
            if NSMouseInRect(mouse, screen.frame, false) { panel.makeKey() }
        }
        refresh()
        return await withCheckedContinuation { continuation = $0 }
    }

    func finish(_ pick: CapturePick?) {
        guard let continuation else { return }
        self.continuation = nil
        escape = nil
        for panel in panels { panel.orderOut(nil) }
        panels = []
        continuation.resume(returning: pick)
    }

    func toggleMode() {
        mode = mode == .area ? .window : .area
        if mode == .window { windows = WindowPicker.onScreen() }
        refresh()
    }

    /// The window under `point` (AppKit global), as its id and its frame in AppKit global coordinates.
    func window(at point: CGPoint) -> (id: CGWindowID, frame: CGRect)? {
        let height = NSScreen.primaryHeight
        guard let hit = WindowPicker.pick(at: SelectionGeometry.flipped(point, primaryHeight: height), from: windows) else { return nil }
        return (hit.id, SelectionGeometry.flipped(hit.frame, primaryHeight: height))
    }

    private func refresh() {
        for panel in panels { panel.contentView?.needsDisplay = true }
    }
}

private final class OverlayPanel: NSPanel {
    init(screen: NSScreen, overlay: CaptureOverlay) {
        super.init(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()))
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        acceptsMouseMovedEvents = true
        animationBehavior = .none
        let view = OverlayView(screen: screen, overlay: overlay)
        contentView = view
        setFrame(screen.frame, display: false)
        initialFirstResponder = view
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private final class OverlayView: NSView {
    private let screen: NSScreen
    private weak var overlay: CaptureOverlay?
    private var anchor: CGPoint?
    private var selection: CGRect?
    private var hover: CGPoint?

    init(screen: NSScreen, overlay: CaptureOverlay) {
        self.screen = screen
        self.overlay = overlay
        super.init(frame: CGRect(origin: .zero, size: screen.frame.size))
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseMoved, .mouseEnteredAndExited, .inVisibleRect], owner: self))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .crosshair)
    }

    // MARK: Mouse

    override func mouseEntered(with event: NSEvent) {
        window?.makeKey()
        mouseMoved(with: event)
    }

    override func mouseExited(with event: NSEvent) {
        hover = nil
        needsDisplay = true
    }

    override func mouseMoved(with event: NSEvent) {
        NSCursor.crosshair.set()
        hover = convert(event.locationInWindow, from: nil)
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        guard let overlay else { return }
        let point = convert(event.locationInWindow, from: nil)
        if overlay.mode == .window {
            if let hit = overlay.window(at: global(point)) { overlay.finish(.window(hit.id)) }
            return
        }
        anchor = point
        selection = nil
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard let anchor else { return }
        hover = nil
        selection = SelectionGeometry.rect(from: anchor, to: convert(event.locationInWindow, from: nil), in: bounds)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard anchor != nil else { return }
        anchor = nil
        defer {
            selection = nil
            needsDisplay = true
        }
        // A click without a drag picks nothing: the overlay stays up.
        guard let selection, selection.width >= 3, selection.height >= 3 else { return }
        overlay?.finish(.area(selection.offsetBy(dx: screen.frame.minX, dy: screen.frame.minY), screen: screen))
    }

    override func rightMouseDown(with event: NSEvent) {
        overlay?.finish(nil)
    }

    // MARK: Keys

    override func keyDown(with event: NSEvent) {
        switch Int(event.keyCode) {
        case kVK_Escape: overlay?.finish(nil)
        case kVK_Space where anchor == nil:
            overlay?.toggleMode()
            hover = window.map { convert($0.mouseLocationOutsideOfEventStream, from: nil) }
        default: break // swallowed: no beep, and nothing reaches the app underneath
        }
    }

    private func global(_ point: CGPoint) -> CGPoint {
        CGPoint(x: point.x + screen.frame.minX, y: point.y + screen.frame.minY)
    }

    // MARK: Drawing

    override func draw(_ dirtyRect: NSRect) {
        guard let overlay, let context = NSGraphicsContext.current?.cgContext else { return }
        let dim = NSColor.black.withAlphaComponent(0.28)
        var hole: CGRect?
        if overlay.mode == .window, let hover, let hit = overlay.window(at: global(hover)) {
            hole = hit.frame.offsetBy(dx: -screen.frame.minX, dy: -screen.frame.minY).intersection(bounds)
        } else if overlay.mode == .area {
            hole = selection
        }

        // Dim everything but what would be captured.
        context.saveGState()
        context.addRect(bounds)
        if let hole, !hole.isNull { context.addRect(hole) }
        context.setFillColor(dim.cgColor)
        context.fillPath(using: .evenOdd)
        context.restoreGState()

        if let hole, !hole.isNull {
            if overlay.mode == .window {
                NSColor.controlAccentColor.withAlphaComponent(0.18).setFill()
                hole.fill()
                NSColor.controlAccentColor.setStroke()
                let border = NSBezierPath(rect: hole.insetBy(dx: 1, dy: 1))
                border.lineWidth = 2
                border.stroke()
            } else {
                NSColor.white.setStroke()
                let border = NSBezierPath(rect: hole.insetBy(dx: -0.5, dy: -0.5))
                border.lineWidth = 1
                border.stroke()
                let scale = screen.backingScaleFactor
                let size = SelectionGeometry.pixelSize(SelectionGeometry.snapped(hole, scale: scale), scale: scale)
                label("\(size.width) × \(size.height)", near: hole)
            }
        } else if overlay.mode == .area, let hover {
            // Guides through the mouse, so the corner of an area can be placed to the pixel.
            NSColor.white.withAlphaComponent(0.55).setFill()
            CGRect(x: 0, y: hover.y, width: bounds.width, height: 1 / screen.backingScaleFactor).fill()
            CGRect(x: hover.x, y: 0, width: 1 / screen.backingScaleFactor, height: bounds.height).fill()
        }

        if anchor == nil {
            hint(overlay.mode == .window
                ? "Click a window  ·  Space: pick an area  ·  Esc: cancel"
                : "Drag to pick an area  ·  Space: pick a window  ·  Esc: cancel")
        }
    }

    private static let textAttributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.white,
    ]

    /// The size of the area, under its bottom-right corner, or inside it at the screen's edge.
    private func label(_ text: String, near rect: CGRect) {
        let string = NSAttributedString(string: text, attributes: Self.textAttributes)
        let size = string.size()
        let box = CGSize(width: size.width + 12, height: size.height + 6)
        var origin = CGPoint(x: rect.maxX - box.width, y: rect.minY - box.height - 6)
        if origin.y < 4 { origin.y = rect.minY + 6 }
        origin.x = max(4, min(origin.x, bounds.maxX - box.width - 4))
        pill(CGRect(origin: origin, size: box))
        string.draw(at: CGPoint(x: origin.x + 6, y: origin.y + 3))
    }

    private func hint(_ text: String) {
        let string = NSAttributedString(string: text, attributes: Self.textAttributes)
        let size = string.size()
        let box = CGRect(x: bounds.midX - size.width / 2 - 14, y: 56, width: size.width + 28, height: size.height + 14)
        pill(box)
        string.draw(at: CGPoint(x: box.minX + 14, y: box.minY + 7))
    }

    private func pill(_ rect: CGRect) {
        NSColor.black.withAlphaComponent(0.72).setFill()
        NSBezierPath(roundedRect: rect, xRadius: rect.height / 2, yRadius: rect.height / 2).fill()
    }
}
