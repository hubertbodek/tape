import AppKit
import WebKit

/// The Tape window: the React UI (apps/ui) served by the daemon, in a WKWebView.
/// While it is open Tape shows in the Dock and ⌘-Tab; closing it leaves only the menu bar icon.
///
/// The page talks to the daemon over HTTP like any browser tab. Only what needs the app goes through
/// `window.webkit.messageHandlers.tape` (see apps/ui/src/native.ts).
final class MainWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var onToggleRecording: () -> Void = {}

    private let daemonBase: URL
    private var window: NSWindow?
    private var webView: WKWebView?
    private var titleObservation: NSKeyValueObservation?

    init(daemonBase: URL) {
        self.daemonBase = daemonBase
    }

    /// Where the UI comes from. For UI development point it at the Vite dev server:
    /// `defaults write app.tape.recorder uiURL http://localhost:5173` (and `defaults delete app.tape.recorder uiURL` to undo).
    private var uiBase: URL {
        if let s = UserDefaults.standard.string(forKey: "uiURL"), let url = URL(string: s) { return url }
        return daemonBase
    }

    /// Shows the window. `path` navigates to a page (e.g. "/r/<id>"); nil keeps the current page.
    func show(path: String? = nil) {
        let (window, webView) = ensureWindow()
        if let path, let url = URL(string: path, relativeTo: uiBase)?.absoluteURL {
            if webView.url != url { webView.load(URLRequest(url: url)) }
        } else if webView.url == nil {
            webView.load(URLRequest(url: uiBase))
        }
        NSApp.setActivationPolicy(.regular)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    @objc func reload(_ sender: Any?) { webView?.reload() }
    @objc func goBack(_ sender: Any?) { webView?.goBack() }
    @objc func goForward(_ sender: Any?) { webView?.goForward() }

    private func ensureWindow() -> (NSWindow, WKWebView) {
        if let window, let webView { return (window, webView) }

        let config = WKWebViewConfiguration()
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        let marker = WKUserScript(
            source: "window.tapeNative = Object.freeze({ version: \(jsString(version)) });",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(marker)
        // The window lives as long as the app, so the strong reference the controller keeps is fine.
        config.userContentController.add(self, name: "tape")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isInspectable = true // Safari → Develop → Tape
        webView.allowsBackForwardNavigationGestures = true

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Tape"
        window.minSize = NSSize(width: 820, height: 560)
        window.contentView = webView
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("TapeMainWindow")

        titleObservation = webView.observe(\.title, options: [.new]) { [weak window] view, _ in
            if let title = view.title, !title.isEmpty { window?.title = title }
        }
        self.window = window
        self.webView = webView
        return (window, webView)
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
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
        case "copy":
            guard let text = body["text"] as? String else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "openExternal":
            guard let s = body["url"] as? String, let url = URL(string: s), url.scheme == "http" || url.scheme == "https" else { return }
            NSWorkspace.shared.open(url)
        default:
            break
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

/// The menu bar shown at the top of the screen while the window is in front. Without an Edit menu,
/// ⌘C/⌘V/⌘A do nothing in the page's text fields.
enum MainMenu {
    static func install(window: MainWindow) {
        let main = NSMenu()

        let app = NSMenu()
        app.addItem(withTitle: "About Tape", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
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
