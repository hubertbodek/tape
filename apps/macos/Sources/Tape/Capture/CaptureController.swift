import AppKit
import Carbon.HIToolbox
import ScreenCaptureKit

/// Takes a screenshot from start to end: the picker, the still, the upload to the daemon (which
/// numbers it and asks the browser for the page's recent errors), then the thumbnail in the corner.
@MainActor final class CaptureController {
    /// Browser context from the tab in front only (the same switch as for recordings).
    var activeTabOnly: () -> Bool = { true }
    /// A screenshot was stored.
    var onCaptured: (CreatedScreenshot) -> Void = { _ in }
    var onFailure: (String) -> Void = { _ in }
    /// macOS has not allowed Tape to see the screen.
    var onNeedsPermission: () -> Void = {}
    var onCopyRef: (Shot) -> Void = { _ in }
    var onEdit: (Shot) -> Void = { _ in }

    private let daemon: Daemon
    private let overlay = CaptureOverlay()
    private let thumbnail = CaptureThumbnail()
    private var busy = false

    init(daemon: Daemon) {
        self.daemon = daemon
        thumbnail.onEdit = { [weak self] in self?.onEdit($0) }
        thumbnail.onCopyRef = { [weak self] in self?.onCopyRef($0) }
    }

    /// Starts a screenshot. Asking again while the picker is up puts it away.
    func capture(_ mode: CaptureMode) {
        if overlay.isOpen { return overlay.finish(nil) }
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await run(mode)
            } catch {
                onFailure(error.localizedDescription)
            }
        }
    }

    func dismissThumbnail() { thumbnail.dismiss() }

    private func run(_ mode: CaptureMode) async throws {
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            return onNeedsPermission()
        }
        if let problem = await daemon.ensureRunning() { return onFailure(problem) }
        // Before anything of Tape's shows: the picker must not change who is in front.
        var app = Self.appName(NSWorkspace.shared.frontmostApplication)
        var screen = NSScreen.underMouse
        thumbnail.dismiss()

        let grab: Grab
        var taken = mode
        switch mode {
        case .screen:
            let content = try await ScreenGrabber.content()
            guard let screen else { throw CaptureError.noDisplay }
            grab = try await ScreenGrabber.display(try ScreenGrabber.display(for: screen, in: content), content: content)
        case .area, .window:
            guard let pick = await overlay.pick(mode) else { return }
            // Listed after the picker is gone, so it is not in the picture.
            let content = try await ScreenGrabber.content()
            switch pick {
            case let .area(rect, on):
                screen = on
                taken = .area
                let display = try ScreenGrabber.display(for: on, in: content)
                grab = try await ScreenGrabber.display(display, rect: SelectionGeometry.displayRect(rect, screenFrame: on.frame), content: content)
            case let .window(id):
                taken = .window
                // The context comes from the window's own app, which may not be the one in front.
                if let owner = content.windows.first(where: { $0.windowID == id })?.owningApplication {
                    app = Self.appName(NSRunningApplication(processIdentifier: owner.processID)) ?? app
                }
                grab = try await ScreenGrabber.window(id: id, content: content)
            }
        }
        let capturedAtMs = Date().timeIntervalSince1970 * 1000
        NSSound(named: "Tink")?.play()

        let image = grab.image, scale = grab.scale
        guard let png = await Task.detached(priority: .userInitiated, operation: { PNG.encode(image, scale: scale) }).value else {
            throw EditorError.render
        }
        let created = try await daemon.createScreenshot(
            png: png, mode: taken, scale: scale, activeTabOnly: activeTabOnly(), app: app, capturedAtMs: capturedAtMs)
        onCaptured(created)
        thumbnail.show(Shot(id: created.id, number: created.number, ref: created.agentRef, image: image, png: png), on: screen)
    }

    /// The app's name as its bundle is called: "Google Chrome" for /Applications/Google Chrome.app, also
    /// for a helper inside it. The daemon names a browser the same way, from its executable's path.
    nonisolated static func appName(_ app: NSRunningApplication?) -> String? {
        guard let app else { return nil }
        return appName(path: (app.bundleURL ?? app.executableURL)?.path, process: app.localizedName ?? app.executableURL?.lastPathComponent)
    }

    /// An app that is no bundle (a program started from a terminal) goes by its process name. No browser
    /// runs that way, and with a name the daemon asks no browser; without one it would ask them all.
    nonisolated static func appName(path: String?, process: String?) -> String? {
        if let path, let name = appName(path: path) { return name }
        guard let process, !process.isEmpty else { return nil }
        return process
    }

    nonisolated static func appName(path: String) -> String? {
        guard let bundle = path.split(separator: "/").first(where: { $0.hasSuffix(".app") }) else { return nil }
        let name = String(bundle.dropLast(".app".count))
        return name.isEmpty ? nil : name
    }
}

/// Waits for the next shortcut typed in Tape's window, for the Settings page. Escape, a click or
/// switching to another window cancels.
@MainActor final class ShortcutRecorder {
    private var monitors: [Any] = []
    private var observer: NSObjectProtocol?
    private var continuation: CheckedContinuation<KeyCombo?, Never>?

    /// The combo typed, or nil when cancelled.
    func record() async -> KeyCombo? {
        finish(nil)
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            if let keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown, handler: { [weak self] event in
                guard let self else { return event }
                if Int(event.keyCode) == kVK_Escape {
                    self.finish(nil)
                } else if let combo = KeyCombo(keyCode: Int(event.keyCode), flags: event.modifierFlags, characters: event.charactersIgnoringModifiers) {
                    self.finish(combo)
                }
                return nil // the page must not see the keys of the shortcut
            }) { monitors.append(keys) }
            if let clicks = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown], handler: { [weak self] event in
                self?.finish(nil)
                return event
            }) { monitors.append(clicks) }
            observer = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.finish(nil) }
            }
        }
    }

    func finish(_ combo: KeyCombo?) {
        for monitor in monitors { NSEvent.removeMonitor(monitor) }
        monitors = []
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        continuation?.resume(returning: combo)
        continuation = nil
    }
}
