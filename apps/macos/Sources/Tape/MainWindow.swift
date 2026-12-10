import AppKit
import WebKit

/// The Tape window: the React UI (apps/ui) served by the daemon, in a WKWebView.
/// While it is open Tape shows in the Dock and ⌘-Tab; closing it leaves only the menu bar icon.
///
/// The page talks to the daemon over HTTP like any browser tab. Only what needs the app goes through
/// `window.webkit.messageHandlers.tape` (see apps/ui/src/native.ts).
final class MainWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    var onToggleRecording: () -> Void = {}
    var onDiscardRecording: () -> Void = {}
    var onRestartRecording: () -> Void = {}
    /// Settings saved a dictation change (#98): the app reads the new shortcut from the daemon.
    var onDictationChanged: () -> Void = {}
    /// Opens the annotation editor on a screenshot: its id and its number.
    var onEditScreenshot: (String, Int?) -> Void = { _, _ in }
    /// The screenshot shortcut for the Settings page: what it is now, typing a new one (the reply is why
    /// it was refused, or nil), and going back to the default.
    var captureHotkey: () -> [String: Any] = { [:] }
    var recordCaptureHotkey: @MainActor () async -> String? = { nil }
    var resetCaptureHotkey: () -> String? = { nil }
    /// The Copy Diagnostics block, as the menu item copies it (AppDelegate).
    var diagnostics: @MainActor () async -> String = { "" }

    private let daemonBase: URL
    private var window: NSWindow?
    private var webView: WKWebView?
    private var titleObservation: NSKeyValueObservation?
    private var historyObservations: [NSKeyValueObservation] = []
    private var dragView: TitlebarDragView?

    init(daemonBase: URL) {
        self.daemonBase = daemonBase
    }

    /// Where the UI comes from. For UI development point it at the Vite dev server:
    /// `defaults write app.tape.recorder uiURL http://localhost:5173` (and `defaults delete app.tape.recorder uiURL` to undo).
    private var uiBase: URL {
        if let s = UserDefaults.standard.string(forKey: "uiURL"), let url = URL(string: s) { return url }
        return daemonBase
    }

    /// Shows the window. `path` navigates to a page (e.g. "/r/<id>?at=9000"); nil keeps the current page.
    func show(path: String? = nil, forceReload: Bool = false) {
        let (window, webView) = ensureWindow()
        if let path, let url = URL(string: path, relativeTo: uiBase)?.absoluteURL {
            if forceReload || webView.url != url { webView.load(URLRequest(url: url)) }
        } else if webView.url == nil {
            webView.load(URLRequest(url: uiBase))
        }
        DockPresence.windowOpened()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    @objc func reload(_ sender: Any?) { webView?.reload() }
    @objc func openSettings(_ sender: Any?) { show(path: "/settings") }
    @objc func goBack(_ sender: Any?) { webView?.goBack() }
    @objc func goForward(_ sender: Any?) { webView?.goForward() }

    private func ensureWindow() -> (NSWindow, WKWebView) {
        if let window, let webView { return (window, webView) }

        let config = WKWebViewConfiguration()
        // The viewer's full screen button calls element.requestFullscreen(), which WebKit leaves off by default.
        config.preferences.isElementFullscreenEnabled = true
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        let marker = WKUserScript(
            // `features` lists the messages added after the first ones, so the page hides what an older app would drop.
            source: "window.tapeNative = Object.freeze({ version: \(jsString(version)), features: Object.freeze([\"discardRecording\", \"restartRecording\", \"editScreenshot\", \"captureHotkey\", \"dictation\"]) });",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(marker)
        // The window lives as long as the app, so the strong reference the controller keeps is fine.
        config.userContentController.add(self, name: "tape")
        // Questions with an answer (permissions for the setup screen): postMessage resolves with the reply.
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "tapeQuery")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isInspectable = true // Safari → Develop → Tape
        webView.allowsBackForwardNavigationGestures = true

        // No visible title bar: the page draws under it and its header takes its place. An empty unified toolbar
        // makes the bar 52 pt tall, the header's height, so the traffic lights sit centred in the header.
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Tape"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.toolbar = NSToolbar(identifier: "TapeTitlebar")
        window.toolbarStyle = .unified
        window.minSize = NSSize(width: 820, height: 560)

        let container = NSView()
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)
        let dragView = TitlebarDragView(webView: webView)
        dragView.frame = container.bounds
        dragView.autoresizingMask = [.width, .height]
        container.addSubview(dragView)
        window.contentView = container
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("TapeMainWindow")

        titleObservation = webView.observe(\.title, options: [.new]) { [weak window] view, _ in
            if let title = view.title, !title.isEmpty { window?.title = title }
        }
        // The header's Back and Forward follow these, whichever way the history moved (button, ⌘[ / ⌘], swipe).
        historyObservations = [
            webView.observe(\.canGoBack) { [weak self] _, _ in self?.reportHistory() },
            webView.observe(\.canGoForward) { [weak self] _, _ in self?.reportHistory() },
        ]
        self.window = window
        self.webView = webView
        self.dragView = dragView
        return (window, webView)
    }

    private var historyState: [String: Bool] {
        ["canGoBack": webView?.canGoBack ?? false, "canGoForward": webView?.canGoForward ?? false]
    }

    /// Tells the page what the window's history allows (HISTORY_EVENT in apps/ui/src/native.ts).
    private func reportHistory() {
        guard let webView, let url = webView.url, isUI(url) else { return }
        let detail = "{ canGoBack: \(webView.canGoBack), canGoForward: \(webView.canGoForward) }"
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('tape:history', { detail: \(detail) }))")
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        // An open screenshot editor keeps Tape in the Dock.
        if let window { DockPresence.windowClosing(window) }
    }

    func windowDidEnterFullScreen(_ notification: Notification) { syncFullScreen() }
    func windowDidExitFullScreen(_ notification: Notification) { syncFullScreen() }

    /// Without traffic lights over it (full screen), the header drops its left inset.
    private func syncFullScreen() {
        let full = window?.styleMask.contains(.fullScreen) == true
        webView?.evaluateJavaScript("document.documentElement.toggleAttribute('data-fullscreen', \(full))")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncFullScreen()
    }

    // MARK: Navigation: the UI's own pages stay in the window, everything else opens in the browser

    private func isUI(_ url: URL) -> Bool {
        url.scheme == uiBase.scheme && url.host == uiBase.host && url.port == uiBase.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if isUI(url) || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" {
            return decisionHandler(.allow)
        }
        if url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    /// target="_blank" links and window.open().
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let html = """
        <!doctype html><meta charset="utf-8"><body style="font:15px -apple-system,system-ui;max-width:520px;margin:80px auto;padding:0 20px;color-scheme:light dark">
        <h1 style="font-size:20px">Cannot reach the Tape UI</h1><p>\(escapeHTML(uiBase.absoluteString)) did not answer: \(escapeHTML(error.localizedDescription)).</p>
        <p>The daemon restarts when you open the Tape menu. Then press ⌘R.</p>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: Bridge

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard origin.host == uiBase.host, origin.port == (uiBase.port ?? 0) || uiBase.port == nil,
              let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "toggleRecording":
            onToggleRecording()
        case "discardRecording":
            onDiscardRecording()
        case "restartRecording":
            onRestartRecording()
        case "dictationChanged":
            onDictationChanged()
        case "editScreenshot":
            guard let id = body["id"] as? String else { return }
            onEditScreenshot(id, body["number"] as? Int)
        case "copy":
            guard let text = body["text"] as? String else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "titlebar":
            let height = body["height"] as? Double ?? 0
            let controls = (body["controls"] as? [[String: Any]] ?? []).map { r in
                NSRect(x: r["x"] as? Double ?? 0, y: r["y"] as? Double ?? 0, width: r["width"] as? Double ?? 0, height: r["height"] as? Double ?? 0)
            }
            dragView?.update(height: CGFloat(height), controls: controls)
        case "openExternal":
            guard let s = body["url"] as? String, let url = URL(string: s), url.scheme == "http" || url.scheme == "https" else { return }
            NSWorkspace.shared.open(url)
        default:
            break
        }
    }

    /// `window.webkit.messageHandlers.tapeQuery` (NativeQuery in apps/ui/src/native.ts).
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard origin.host == uiBase.host, origin.port == (uiBase.port ?? 0) || uiBase.port == nil,
              let body = message.body as? [String: Any], let type = body["type"] as? String else {
            return replyHandler(nil, "refused")
        }
        switch type {
        case "permissions":
            replyHandler(Permissions.current(), nil)
        case "requestPermission":
            let permission = body["permission"] as? String ?? ""
            Task { @MainActor in replyHandler(await Permissions.request(permission), nil) }
        case "reveal":
            guard let path = body["path"] as? String, path.hasPrefix("/"), FileManager.default.fileExists(atPath: path) else {
                return replyHandler(nil, "no such folder")
            }
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            replyHandler(nil, nil)
        case "diagnostics":
            Task { @MainActor in replyHandler(await self.diagnostics(), nil) }
        case "history":
            replyHandler(historyState, nil)
        case "accessibility":
            replyHandler(["accessibility": Accessibility.granted() ? "granted" : "denied"], nil)
        case "requestAccessibility":
            Accessibility.request()
            replyHandler(["accessibility": Accessibility.granted() ? "granted" : "denied"], nil)
        case "captureHotkey":
            replyHandler(captureHotkey(), nil)
        case "recordCaptureHotkey":
            Task { @MainActor in
                if let refused = await self.recordCaptureHotkey() { replyHandler(nil, refused) } else { replyHandler(self.captureHotkey(), nil) }
            }
        case "resetCaptureHotkey":
            if let refused = resetCaptureHotkey() { replyHandler(nil, refused) } else { replyHandler(captureHotkey(), nil) }
        case "relaunch":
            replyHandler(nil, nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { Permissions.relaunch() }
        default:
            replyHandler(nil, "unknown query \(type)")
        }
    }

    private func jsString(_ s: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [s])
        let array = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(array.dropFirst().dropLast())
    }

    private func escapeHTML(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    }
}

/// Lies over the web view and drags the window by the page's header, the way a title bar would. Points outside the
/// header, or on a control in it (reported by the page), fall through to the web view.
final class TitlebarDragView: NSView {
    private weak var webView: WKWebView?
    private var height: CGFloat = 0
    private var controls: [NSRect] = []

    init(webView: WKWebView) {
        self.webView = webView
        super.init(frame: .zero)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true } // top-left origin, like the page's coordinates

    func update(height: CGFloat, controls: [NSRect]) {
        self.height = height
        self.controls = controls
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = convert(point, from: superview)
        guard p.y >= 0, p.y < height, bounds.contains(p), !controls.contains(where: { $0.contains(p) }) else { return nil }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        guard event.clickCount == 2 else { return window?.performDrag(with: event) ?? () }
        // Double-click does what System Settings › Desktop & Dock says for title bars.
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": window?.performMiniaturize(nil)
        case "None": break
        default: window?.performZoom(nil)
        }
    }

    override func scrollWheel(with event: NSEvent) { webView?.scrollWheel(with: event) }
    override func rightMouseDown(with event: NSEvent) { webView?.rightMouseDown(with: event) }
}

/// The menu bar shown at the top of the screen while the window is in front. Without an Edit menu,
/// ⌘C/⌘V/⌘A do nothing in the page's text fields.
enum MainMenu {
    static func install(window: MainWindow) {
        let main = NSMenu()

        let app = NSMenu()
        app.addItem(withTitle: "About Tape", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Settings…", action: #selector(MainWindow.openSettings(_:)), keyEquivalent: ",").target = window
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Tape", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let others = app.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        others.keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Tape", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        add(app, titled: "Tape", to: main)

        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        add(edit, titled: "Edit", to: main)

        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Reload", action: #selector(MainWindow.reload(_:)), keyEquivalent: "r").target = window
        view.addItem(withTitle: "Back", action: #selector(MainWindow.goBack(_:)), keyEquivalent: "[").target = window
        view.addItem(withTitle: "Forward", action: #selector(MainWindow.goForward(_:)), keyEquivalent: "]").target = window
        view.addItem(.separator())
        let full = view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        full.keyEquivalentModifierMask = [.command, .control]
        add(view, titled: "View", to: main)

        let windows = NSMenu(title: "Window")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        add(windows, titled: "Window", to: main)

        NSApp.mainMenu = main
        NSApp.windowsMenu = windows
    }

    private static func add(_ menu: NSMenu, titled title: String, to main: NSMenu) {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.submenu = menu
        main.addItem(item)
    }
}
