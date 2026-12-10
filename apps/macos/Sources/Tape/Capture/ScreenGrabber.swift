import AppKit
import ScreenCaptureKit

/// One still picture of the screen.
struct Grab {
    let image: CGImage
    /// Pixels per point of the display it came from.
    let scale: Double
}

enum CaptureError: LocalizedError {
    case noDisplay
    case windowGone

    var errorDescription: String? {
        switch self {
        case .noDisplay: return "No display to capture"
        case .windowGone: return "That window is gone"
        }
    }
}

/// Takes stills with SCScreenshotManager, at the native resolution of the display they come from.
enum ScreenGrabber {
    static func content() async throws -> SCShareableContent {
        try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    }

    /// The display a screen is, among those ScreenCaptureKit lists.
    static func display(for screen: NSScreen, in content: SCShareableContent) throws -> SCDisplay {
        guard let display = content.displays.first(where: { $0.displayID == screen.displayID }) ?? content.displays.first else {
            throw CaptureError.noDisplay
        }
        return display
    }

    /// A display, or the part of it in `rect`: points relative to the display, y growing downward.
    /// Tape's own overlay and thumbnail are left out; its ordinary windows are in the picture like any other.
    static func display(_ display: SCDisplay, rect: CGRect? = nil, content: SCShareableContent) async throws -> Grab {
        let pid = ProcessInfo.processInfo.processIdentifier
        let own = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer != 0 }
        let filter = SCContentFilter(display: display, excludingWindows: own)
        let scale = Double(filter.pointPixelScale)
        let whole = CGRect(x: 0, y: 0, width: display.width, height: display.height)
        let source = rect.map { SelectionGeometry.snapped($0, scale: scale).intersection(whole) } ?? whole
        guard !source.isNull, source.width > 0, source.height > 0 else { throw CaptureError.noDisplay }
        let size = SelectionGeometry.pixelSize(source, scale: scale)
        let config = configuration(width: size.width, height: size.height)
        config.sourceRect = source
        return Grab(image: try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config), scale: scale)
    }

    /// One window by itself, whatever covers it, without its shadow. Its round corners stay see-through.
    static func window(id: CGWindowID, content: SCShareableContent) async throws -> Grab {
        guard let window = content.windows.first(where: { $0.windowID == id }) else { throw CaptureError.windowGone }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = Double(filter.pointPixelScale)
        let size = SelectionGeometry.pixelSize(filter.contentRect, scale: scale)
        let config = configuration(width: size.width, height: size.height)
        config.ignoreShadowsSingleWindow = true
        config.shouldBeOpaque = false
        return Grab(image: try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config), scale: scale)
    }

    private static func configuration(width: Int, height: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.showsCursor = false
        config.captureResolution = .best
        config.scalesToFit = false
        config.colorSpaceName = CGColorSpace.sRGB
        return config
    }
}

extension NSScreen {
    var displayID: CGDirectDisplayID? { deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID }

    /// The screen the mouse is on.
    static var underMouse: NSScreen? {
        let mouse = NSEvent.mouseLocation
        return screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? main
    }

    /// The height of the display with the menu bar: where AppKit's and Quartz's coordinates flip.
    static var primaryHeight: Double { Double(screens.first?.frame.height ?? 0) }
}
