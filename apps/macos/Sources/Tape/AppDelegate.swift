import AppKit
import AVFoundation
import ScreenCaptureKit

/// Parsed destination of a `tape://` URL delivered by macOS Launch Services.
enum TapeURLRoute: Equatable {
    case start, stop, toggle, library, connect, setup, doctor, settings
    case recording(String)

    static func parse(_ raw: String) -> TapeURLRoute? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("tape://") else { return nil }
        let rest = String(trimmed.dropFirst("tape://".count))
        if rest.isEmpty { return .toggle }

        let separators = CharacterSet(charactersIn: "/@#?")
        let headEnd = rest.rangeOfCharacter(from: separators)?.lowerBound ?? rest.endIndex
        let head = String(rest[..<headEnd]).lowercased()
        let tail = String(rest[headEnd...])

        switch head {
        case "start": return .start
        case "stop": return .stop
        case "toggle": return .toggle
        case "library": return .library
        case "connect": return .connect
        case "setup": return .setup
        case "doctor": return .doctor
        case "settings": return .settings
        case "latest": return .recording(trimmed)
        case "r":
            guard tail.hasPrefix("/"), tail.count > 1 else { return nil }
            return .recording(trimmed)
        default:
            let isNumber = head.count <= 9 && head.first != "0" && !head.isEmpty && head.allSatisfy(\.isASCII) && head.allSatisfy(\.isNumber)
            let isId = (6...32).contains(head.count) && head.allSatisfy { ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") }
            return (isNumber || isId) ? .recording(trimmed) : nil
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSMenuItemValidation {
    private var item: NSStatusItem!
    /// Sparkle, in release builds only (nil in dev builds).
    private var updates: Updates?
    private let daemon = Daemon()
    private lazy var window = MainWindow(daemonBase: daemon.base)
    private let recorder = Recorder()
    private var hotkey: Hotkey?
    private var current: CreatedRecording?
    private var startedAt: Date?
    private var tick: Timer?
    private var busy = false
    private var lastRef: String?
    private var lastNumber: Int?
    private var navigationGeneration = 0
    private var daemonError: String?
    private var health: Health?
    private var recent: [RecordingSummary] = []
    /// Something recording, transcription or processing needs is missing (permissions, the model, a tool).
    private var setupNeeded = false
    /// The post-stop panel and its targets, as of the last refresh (Settings → Quick dispatch).
    private var appSettings: AppSettings?
    @MainActor private lazy var hud = PostStopHUD(actions: .init(
        copy: { [weak self] rec in
            self?.copy(rec.ref)
            self?.flash(rec.number.map { "Copied #\($0)" } ?? "Copied")
        },
        open: { [weak self] rec in self?.openWindow(path: "/r/\(rec.id)") },
        discard: { [weak self] rec in try await self?.discardStopped(rec) },
        dispatch: { [weak self] rec, target, note in
            guard let self else { return target.name }
            return try await self.daemon.dispatch(id: rec.id, target: target.id, note: note).target
        }
    ))

    private var microphone: Bool {
        get { UserDefaults.standard.object(forKey: "microphone") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "microphone") }
    }

    /// Browser capture: only the tab in front (default) or every open tab.
    private var activeTabOnly: Bool {
        get { UserDefaults.standard.object(forKey: "activeTabOnly") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "activeTabOnly") }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.imagePosition = .imageLeading
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        render()
        window.onToggleRecording = { [weak self] in self?.toggle() }
        window.onDiscardRecording = { [weak self] in self?.discard() }
        window.onRestartRecording = { [weak self] in self?.restart() }
        window.diagnostics = { [weak self] in await self?.diagnosticsText() ?? "" }
        MainMenu.install(window: window)
        hotkey = Hotkey.defaultToggle { [weak self] in self?.toggle() }
        recorder.onStreamError = { [weak self] error in
            DispatchQueue.main.async { self?.fail("Capture stopped: \(error.localizedDescription)") }
        }
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(handleURL(_:reply:)), forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
        updates = Updates(info: Bundle.main.infoDictionary ?? [:], isRecording: { [weak self] in
            guard let self else { return false }
            return self.current != nil || self.busy
        }, waitUntilIdle: { [daemon] in await daemon.waitUntilIdle() })
        updates?.onChange = { [weak self] in self?.render() }
        Task { @MainActor in
            daemonError = await daemon.ensureRunning()
            await refresh()
            // First run, and whenever something is missing later: open on the setup screen,
            // unless a tape:// deep link already navigated the window.
            if setupNeeded && navigationGeneration == 0 { window.show(path: "/setup") }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        daemon.stopChild()
    }

    /// tape://start, tape://stop, tape://toggle, tape://library, tape://connect, tape://setup, tape://doctor, tape://settings,
    /// and recording refs like tape://42, tape://42/slug, tape://42/@0:09, tape://42#12, tape://latest, tape://r/<id>.
    @objc func handleURL(_ event: NSAppleEventDescriptor, reply: NSAppleEventDescriptor) {
        guard let s = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue else { return }
        guard let route = TapeURLRoute.parse(s) else {
            NSLog("Tape: ignoring unrecognized URL: \(s)")
            return
        }
        switch route {
        case .start: if current == nil { toggle() }
        case .stop: if current != nil { toggle() }
        case .toggle: toggle()
        case .library: openWindow(path: "/")
        case .connect: openWindow(path: "/connect")
        case .setup: openWindow(path: "/setup")
        case .doctor: openWindow(path: "/doctor")
        case .settings: openWindow(path: "/settings")
        case .recording(let ref): openRecording(ref: ref)
        }
    }

    // MARK: Recording

    @objc func toggle() {
        guard !busy else { return }
        if current == nil, updates?.gate.relaunching == true {
            fail("Tape is installing an update; it restarts once the last recording is processed.")
            return
        }
        busy = true
        Task { @MainActor in
            defer {
                busy = false
                render()
                // A check or a relaunch into an update may have waited for this recording.
                updates?.gate.recordingEnded()
            }
            if current == nil { await start() } else { await stop() }
        }
    }

    /// Stops the running recording and moves it to the Trash, without copying a ref.
    @objc func discard() {
        guard !busy, current != nil else { return }
        run {
            await self.discardCurrent()
            self.flash("Discarded")
        }
    }

    /// Discards the running recording and starts a new one on the display under the mouse.
    @objc func restart() {
        guard !busy, current != nil else { return }
        run {
            await self.discardCurrent()
            if self.updates?.gate.relaunching == true {
                self.fail("Tape is installing an update; it restarts once the last recording is processed.")
                return
            }
            await self.start()
        }
    }

    /// Runs one recording action at a time, like toggle().
    private func run(_ action: @escaping @MainActor () async -> Void) {
        busy = true
        Task { @MainActor in
            defer {
                busy = false
                render()
                updates?.gate.recordingEnded()
            }
            await action()
        }
    }

    /// The video is finished rather than cancelled, so the take lands whole in the Trash and a slip can be undone from Finder.
    @MainActor private func discardCurrent() async {
        guard let rec = current else { return }
        tick?.invalidate()
        tick = nil
        current = nil
        startedAt = nil
        _ = try? await recorder.stop()
        do {
            try await daemon.stop(id: rec.id, result: nil, discard: true)
            NSSound(named: "Funk")?.play()
        } catch {
            fail(error.localizedDescription)
        }
        await refresh()
    }

    @MainActor private func start() async {
        if let err = await daemon.ensureRunning() {
            fail(err)
            return
        }
        daemonError = nil
        var mic = microphone
        if mic {
            let ok = await AVCaptureDevice.requestAccess(for: .audio)
            if !ok {
                mic = false
                note("Microphone access denied; recording without voice.")
            }
        }
        if !CGPreflightScreenCaptureAccess() {
            CGRequestScreenCaptureAccess()
            fail("Allow Tape in System Settings → Privacy & Security → Screen & System Audio Recording, then quit and reopen Tape.")
            openWindow(path: "/setup")
            return
        }
        do {
            let display = try await Recorder.displayUnderMouse()
            let rec = try await daemon.create(activeTabOnly: activeTabOnly)
            current = rec
            do {
                try await recorder.start(display: display, to: URL(fileURLWithPath: rec.videoPath), microphone: mic)
            } catch {
                try? await daemon.stop(id: rec.id, result: nil, discard: true)
                current = nil
                throw error
            }
            startedAt = Date()
            tick = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.render() }
            NSSound(named: "Tink")?.play()
        } catch {
            fail(error.localizedDescription)
        }
    }

    @MainActor private func stop() async {
        guard let rec = current else { return }
        tick?.invalidate()
        tick = nil
        current = nil
        startedAt = nil
        do {
            let result = try await recorder.stop()
            try await daemon.stop(id: rec.id, result: result)
            let ref = rec.agentRef
            lastRef = ref
            lastNumber = rec.number
            copy(ref)
            NSSound(named: "Pop")?.play()
            flash(rec.number.map { "Copied #\($0)" } ?? "Copied")
            await showHUD(for: rec)
        } catch {
            try? await daemon.stop(id: rec.id, result: nil, discard: true)
            fail(error.localizedDescription)
        }
        await refresh()
    }

    /// The quick-dispatch panel, when Settings turned it on. The ref is already on the clipboard; the panel only adds keys.
    @MainActor private func showHUD(for rec: CreatedRecording) async {
        appSettings = await daemon.settings() ?? appSettings
        guard let settings = appSettings, settings.hudEnabled else { return }
        hud.show(
            recording: HUDRecording(id: rec.id, number: rec.number, ref: rec.agentRef),
            targets: settings.dispatch?.targets ?? [],
            focus: settings.postStopHud?.focusOnStop ?? false
        )
    }

    /// Discard from the panel: the take is stopped (maybe still processing), so it goes to the Trash like Delete in the library.
    @MainActor private func discardStopped(_ rec: HUDRecording) async throws {
        try await daemon.delete(id: rec.id)
        NSSound(named: "Funk")?.play()
        if lastNumber == rec.number, lastRef == rec.ref {
            lastRef = nil
            lastNumber = nil
        }
        flash("Discarded")
        await refresh()
    }

    @objc private func toggleHUD() {
        let enabled = !(appSettings?.hudEnabled ?? false)
        Task { @MainActor in
            do {
                try await daemon.setPostStopHud(enabled: enabled)
                appSettings = await daemon.settings() ?? appSettings
                if !enabled { hud.close() }
            } catch {
                fail("Could not change the quick-dispatch panel: \(error.localizedDescription)")
            }
            render()
        }
    }

    // MARK: Menu

    @MainActor private func refresh() async {
        // Restart the daemon if it died, so library links keep working.
        daemonError = await daemon.ensureRunning()
        health = await daemon.health()
        recent = await daemon.recent()
        let setup = await daemon.setup()
        appSettings = await daemon.settings() ?? appSettings
        setupNeeded = Permissions.missing(microphone: microphone) || setup?.missing == true
        render()
    }

    func menuWillOpen(_ menu: NSMenu) {
        Task { @MainActor in await refresh() }
    }

    private func render() {
        guard let button = item.button else { return }
        if let startedAt {
            let s = Int(Date().timeIntervalSince(startedAt))
            button.image = roll(recording: true)
            button.title = String(format: " %d:%02d", s / 60, s % 60)
        } else if flashText == nil {
            button.image = roll(recording: false)
            button.title = ""
        }

        let menu = item.menu!
        menu.removeAllItems()
        let main = NSMenuItem(title: current == nil ? "Start Recording" : "Stop Recording", action: #selector(toggle), keyEquivalent: "r")
        main.keyEquivalentModifierMask = [.control, .option, .command]
        main.target = self
        menu.addItem(main)
        if current != nil {
            let restartItem = NSMenuItem(title: "Restart Recording", action: #selector(restart), keyEquivalent: "")
            restartItem.target = self
            restartItem.toolTip = "Discard this take and start a new one."
            menu.addItem(restartItem)
            let discardItem = NSMenuItem(title: "Discard Recording", action: #selector(discard), keyEquivalent: "")
            discardItem.target = self
            discardItem.toolTip = "Stop and move it to the Trash."
            menu.addItem(discardItem)
        }
        let mic = NSMenuItem(title: "Record Microphone", action: #selector(toggleMic), keyEquivalent: "")
        mic.state = microphone ? .on : .off
        mic.target = self
        mic.isEnabled = current == nil
        menu.addItem(mic)
        let tabs = NSMenuItem(title: "Capture Active Tab Only", action: #selector(toggleTabs), keyEquivalent: "")
        tabs.state = activeTabOnly ? .on : .off
        tabs.target = self
        tabs.isEnabled = current == nil
        tabs.toolTip = "On: network and console from the browser tab in front. Off: from every open tab."
        menu.addItem(tabs)
        let hudItem = NSMenuItem(title: "Quick Dispatch After Stop", action: #selector(toggleHUD), keyEquivalent: "")
        hudItem.state = appSettings?.hudEnabled == true ? .on : .off
        hudItem.target = self
        hudItem.toolTip = "After a recording stops, show a small panel to copy, open, discard or send it to an agent. Agents are set in Settings."
        menu.addItem(hudItem)
        menu.addItem(.separator())

        if let lastRef {
            let copyItem = NSMenuItem(title: "Copy Last Tape", action: #selector(copyLast), keyEquivalent: "c")
            copyItem.target = self
            copyItem.toolTip = lastRef
            menu.addItem(copyItem)
        }
        if !recent.isEmpty {
            menu.addItem(disabled("Recent"))
            for r in recent {
                let dur = r.durationMs.map { String(format: "%d:%02d", Int($0 / 1000) / 60, Int($0 / 1000) % 60) } ?? r.status
                let prefix = r.number.map { "#\($0)  " } ?? ""
                let title = "\(prefix)\(r.title ?? shortDate(r.createdAt))  ·  \(dur)"
                let mi = NSMenuItem(title: title, action: #selector(openRecent(_:)), keyEquivalent: "")
                mi.representedObject = r
                mi.target = self
                mi.toolTip = "Open in the Tape window; ⌥-click copies \(r.agentRef)"
                menu.addItem(mi)
            }
        }
        let lib = NSMenuItem(title: "Open Library", action: #selector(openLibrary), keyEquivalent: "l")
        lib.target = self
        menu.addItem(lib)
        let connect = NSMenuItem(title: "Connect Agent…", action: #selector(openConnect), keyEquivalent: "")
        connect.target = self
        connect.toolTip = "Add Tape's MCP server to Claude Code, Codex, Cursor and others"
        menu.addItem(connect)
        let doctor = NSMenuItem(title: setupNeeded ? "Finish Setting Up Tape…" : "Doctor…", action: #selector(openDoctor), keyEquivalent: "")
        doctor.target = self
        doctor.toolTip = "Model, permissions, browser extension and agents: what Tape needs and what is missing"
        menu.addItem(doctor)
        let settings = NSMenuItem(title: "Settings…", action: #selector(openSettings), keyEquivalent: ",")
        settings.target = self
        settings.toolTip = "Data retention, and quick dispatch to local agents after a recording stops"
        menu.addItem(settings)
        let diagnostics = NSMenuItem(title: "Copy Diagnostics", action: #selector(copyDiagnostics), keyEquivalent: "")
        diagnostics.target = self
        diagnostics.toolTip = "Versions, permissions, what the doctor checks and the daemon log's last lines, for a bug report. Tokens and your user name are taken out."
        menu.addItem(diagnostics)
        if let updates {
            let check = NSMenuItem(title: updates.available ? "Update Available…" : "Check for Updates…", action: #selector(checkForUpdates), keyEquivalent: "")
            check.target = self
            menu.addItem(check)
        }
        menu.addItem(.separator())

        if let daemonError {
            menu.addItem(disabled("⚠︎ \(daemonError)"))
        } else if let health {
            menu.addItem(disabled(health.extensions.isEmpty ? "Browser extension not connected" : "Browser: \(health.extensions.map(\.name).joined(separator: ", "))"))
            if let checkout = health.checkout {
                // Several worktrees can run Tape; say which one this is (`npm run tape:use` switches).
                let label = [checkout.branch, checkout.commit].compactMap { $0 }.joined(separator: " @ ")
                let row = disabled("Running \(label.isEmpty ? URL(fileURLWithPath: checkout.path).lastPathComponent : label)")
                row.toolTip = checkout.path
                menu.addItem(row)
            }
        }
        if let lastError {
            menu.addItem(disabled("⚠︎ \(lastError)"))
        }
        let quit = NSMenuItem(title: "Quit Tape", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(quit)
    }

    private var lastError: String?
    private var flashText: String?

    private func fail(_ message: String) {
        lastError = message
        NSSound(named: "Basso")?.play()
        flash("Error")
        render()
    }

    private func note(_ message: String) {
        lastError = message
    }

    private var flashGeneration = 0

    /// Shows `text` next to the icon for `seconds`; a later flash replaces it, and only the latest one clears.
    private func flash(_ text: String, seconds: Double = 2) {
        flashText = text
        flashGeneration += 1
        let generation = flashGeneration
        item.button?.title = " \(text)"
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, self.flashGeneration == generation else { return }
            self.flashText = nil
            self.render()
        }
    }

    @objc private func checkForUpdates() {
        updates?.checkForUpdates()
    }

    /// The menu enables items on its own; only Check for Updates needs a rule: not while recording.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        guard menuItem.action == #selector(checkForUpdates) else { return true }
        return current == nil && !busy && updates?.canCheck == true
    }

    @objc private func toggleTabs() {
        activeTabOnly.toggle()
        render()
    }

    @objc private func toggleMic() {
        microphone.toggle()
        render()
    }

    @objc private func copyLast() {
        if let lastRef {
            copy(lastRef)
            flash(lastNumber.map { "Copied #\($0)" } ?? "Copied")
        }
    }

    @objc private func openRecent(_ sender: NSMenuItem) {
        guard let rec = sender.representedObject as? RecordingSummary else { return }
        if NSEvent.modifierFlags.contains(.option) {
            copy(rec.agentRef)
            flash(rec.number.map { "Copied #\($0)" } ?? "Copied")
        } else {
            openWindow(path: "/r/\(rec.id)")
        }
    }

    private func openRecording(ref: String) {
        navigationGeneration += 1
        let gen = navigationGeneration
        Task { @MainActor in
            daemonError = await daemon.ensureRunning()
            guard navigationGeneration == gen else { return }
            if let resolved = await daemon.resolve(ref: ref) {
                guard navigationGeneration == gen else { return }
                window.show(path: resolved.viewerPath, forceReload: true)
            } else {
                guard navigationGeneration == gen else { return }
                fail("Recording not found: \(ref)")
                window.show(path: "/r/unavailable", forceReload: true)
            }
        }
    }

    @objc private func openLibrary() {
        openWindow(path: "/")
    }

    @objc private func openConnect() {
        openWindow(path: "/connect")
    }

    @objc private func openDoctor() {
        openWindow(path: setupNeeded ? "/setup" : "/doctor")
    }

    @objc private func openSettings() {
        openWindow(path: "/settings")
    }

    @objc private func copyDiagnostics() {
        flash("Collecting…", seconds: 30) // up to ~25 s (daemon start, then the request); replaced when done
        Task { @MainActor in
            copy(await diagnosticsText())
            flash("Diagnostics copied")
        }
    }

    @MainActor private func diagnosticsText() async -> String {
        daemonError = await daemon.ensureRunning()
        return await Diagnostics.collect(daemon: daemon, daemonError: daemonError, recordsMicrophone: microphone)
    }

    private func openWindow(path: String) {
        navigationGeneration += 1
        let gen = navigationGeneration
        Task { @MainActor in
            daemonError = await daemon.ensureRunning()
            guard navigationGeneration == gen else { return }
            window.show(path: path)
        }
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let mi = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        mi.isEnabled = false
        return mi
    }

    /// Tape's roll for the menu bar, drawn on the 18 pt grid from the brand file: ring r 4.5 with a 3 pt stroke,
    /// tail 10 × 3 on the baseline. Idle is a template image, so macOS tints it; recording is red with the hub lit.
    private func roll(recording: Bool) -> NSImage {
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
            let color: NSColor = recording ? .systemRed : .black
            color.setStroke()
            color.setFill()
            let ring = NSBezierPath(ovalIn: NSRect(x: 2.5, y: 4, width: 9, height: 9))
            ring.lineWidth = 3
            ring.stroke()
            NSBezierPath(rect: NSRect(x: 7, y: 11.5, width: 10, height: 3)).fill()
            if recording { NSBezierPath(ovalIn: NSRect(x: 5.5, y: 7, width: 3, height: 3)).fill() }
            return true
        }
        img.isTemplate = !recording
        img.accessibilityDescription = recording ? "Tape, recording" : "Tape"
        return img
    }

    private func shortDate(_ iso: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = f.date(from: iso) else { return iso }
        let out = DateFormatter()
        out.dateFormat = "d MMM HH:mm"
        return out.string(from: d)
    }
}
