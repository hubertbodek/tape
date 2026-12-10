import AppKit
import ApplicationServices
import AVFoundation
import Carbon.HIToolbox

/// Push-to-talk dictation (#98): the shortcut records the microphone, the daemon transcribes it with the local Whisper
/// model, and the text goes into the app in front. Pasting needs Accessibility (to press ⌘V for the person); without
/// it the text is copied and the pill says so. Nothing is kept: the audio is deleted once sent, and the text lives
/// only in memory for Copy Last Dictation. Used on the main thread only, like AppDelegate.
final class Dictation {
    private let daemon: Daemon
    private let recorder = DictationRecorder()
    private let hud = DictationHUD()
    private var machine = DictationMachine(mode: .hold)
    private var hotkey: Hotkey?
    private var escape: [Hotkey] = []
    /// The clipboard from before the last paste and its pending restore, while that restore has not run.
    private var pendingRestore: (snapshot: PasteboardSnapshot, ours: Int, work: DispatchWorkItem)?
    private(set) var settings: DictationSettings?
    private(set) var shortcut: DictationShortcut?
    /// Why the shortcut does not work, for the menu.
    private(set) var problem: String?
    private(set) var lastText: String?
    /// Bumped by every finish and cancel, so a transcript that arrives after Esc is dropped.
    private var generation = 0
    /// The app that had focus when listening began: the text is pasted only into it.
    private var target: pid_t?

    /// A screen recording is running or starting: its microphone stream and a dictation's would collide.
    var screenRecordingActive: () -> Bool = { false }
    /// The menu shows the shortcut, the problem and Copy Last Dictation.
    var onChange: () -> Void = {}

    init(daemon: Daemon) {
        self.daemon = daemon
    }

    var isActive: Bool { machine.isActive }

    /// Registers the shortcut the settings name (again only when they changed, or when it failed before).
    func apply(_ next: DictationSettings) {
        if next == settings, problem == nil, (hotkey != nil) == next.enabled { return }
        if machine.isActive { cancel(flash: false) }
        settings = next
        machine.mode = DictationMachine.Mode(rawValue: next.mode) ?? .hold
        hotkey = nil
        problem = nil
        shortcut = nil
        if next.enabled {
            let chosen = DictationShortcut.parse(next.hotkey) ?? DictationShortcut.presets[0]
            shortcut = chosen
            hotkey = Hotkey(keyCode: chosen.keyCode, modifiers: chosen.modifiers,
                            onPress: { [weak self] in self?.pressed() },
                            onRelease: { [weak self] in self?.released() })
            if hotkey == nil { problem = "\(chosen.label) is taken by another app; pick another shortcut in Settings" }
        }
        onChange()
    }

    // MARK: Shortcut

    private func pressed() {
        switch machine.press(at: ProcessInfo.processInfo.systemUptime) {
        case .start: begin()
        case .finish: finish()
        case .cancel, .none: break
        }
    }

    private func released() {
        let action = machine.release(at: ProcessInfo.processInfo.systemUptime)
        if action == .finish { return finish() }
        if case .listening(_, latched: true) = machine.state, machine.mode == .hold, let shortcut {
            hud.show(.latched(shortcut.label))
        }
    }

    private func begin() {
        if screenRecordingActive() {
            machine.reset()
            hud.flash("Recording in progress; dictate after it stops", error: true, seconds: 2.4)
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            break
        case .notDetermined:
            machine.reset()
            let label = shortcut?.label ?? "the shortcut"
            Task { @MainActor in
                let ok = await AVCaptureDevice.requestAccess(for: .audio)
                self.hud.flash(ok ? "Microphone allowed. Press \(label) to dictate" : "Tape needs the microphone to dictate", error: !ok, seconds: 3)
            }
            return
        default:
            machine.reset()
            hud.flash("Allow the microphone for Tape in System Settings", error: true, seconds: 3)
            Permissions.openSettings("microphone")
            return
        }
        target = NSWorkspace.shared.frontmostApplication?.processIdentifier
        // Loads the model while the person speaks, so the text is back soon after they stop.
        Task { await daemon.warmDictation() }
        do {
            try recorder.start { [weak self] level in
                DispatchQueue.main.async { self?.hud.level(level) }
            }
        } catch {
            machine.reset()
            hud.flash("Could not listen: \(error.localizedDescription)", error: true, seconds: 3)
            return
        }
        // Carbon matches modifiers exactly: Esc alone, and Esc with any of the shortcut's modifiers still held.
        var held: Set<Int> = [0]
        for mask in [controlKey, optionKey, shiftKey, cmdKey] where (shortcut?.modifiers ?? 0) & mask != 0 {
            held.formUnion(held.map { $0 | mask })
        }
        escape = held.compactMap {
            Hotkey(keyCode: kVK_Escape, modifiers: $0, onPress: { [weak self] in self?.cancel(flash: true) })
        }
        if machine.mode == .toggle, let shortcut { hud.show(.latched(shortcut.label)) } else { hud.show(.listening) }
        onChange()
    }

    private func finish() {
        generation += 1
        let current = generation
        let take: DictationTake
        do {
            take = try recorder.stop()
        } catch {
            done()
            hud.hide()
            return
        }
        // A muted or missing microphone records digital silence: nothing for Whisper to hear.
        if take.seconds < 0.25 || take.peak < 0.2 {
            try? FileManager.default.removeItem(at: take.url)
            done()
            hud.flash(take.seconds < 0.25 ? "Too short to transcribe" : "No sound from the microphone", error: true)
            return
        }
        hud.show(.transcribing)
        Task { @MainActor in
            let audio = try? Data(contentsOf: take.url)
            try? FileManager.default.removeItem(at: take.url)
            do {
                guard let audio else { throw DictationError.notRecording }
                if let err = await daemon.ensureRunning() {
                    throw NSError(domain: "Tape", code: 0, userInfo: [NSLocalizedDescriptionKey: err])
                }
                let result = try await daemon.dictate(wav: audio)
                guard current == generation else { return }
                done()
                deliver(result)
            } catch {
                guard current == generation else { return }
                done()
                hud.flash(error.localizedDescription, error: true, seconds: 3)
            }
        }
    }

    /// Esc while listening or transcribing: nothing is pasted, and the audio is gone.
    func cancel(flash: Bool) {
        guard machine.cancel() == .cancel else { return }
        generation += 1
        if recorder.isRecording { recorder.cancel() }
        done()
        if flash { hud.flash("Cancelled", seconds: 0.8) } else { hud.hide() }
    }

    private func done() {
        machine.reset()
        escape = []
        onChange()
    }

    // MARK: Insert

    /// Quitting within a second of a paste: the earlier clipboard comes back now, not never.
    func flushPendingRestore() {
        guard let pending = pendingRestore else { return }
        pending.work.cancel()
        pendingRestore = nil
        _ = restoreAfterPaste(pending.snapshot, on: NSPasteboard.general, ours: pending.ours)
    }

    private func deliver(_ result: DictationResult) {
        let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            hud.flash("No speech heard", error: true)
            return
        }
        lastText = text
        onChange()
        let canPaste = result.autoPaste && AXIsProcessTrusted()
        // Focus moved while Whisper ran: ⌘V would land in another app, so the text is only copied.
        if canPaste, NSWorkspace.shared.frontmostApplication?.processIdentifier == target {
            let pasteboard = NSPasteboard.general
            // A paste within a second of the last one: the clipboard still holds that dictation, so the person's own
            // contents are the ones saved then.
            let pending = pendingRestore.flatMap { pasteboard.changeCount == $0.ours ? $0.snapshot : nil }
            pendingRestore?.work.cancel()
            let snapshot = pending ?? PasteboardSnapshot.take(pasteboard)
            let ours = placeForPaste(text, on: pasteboard)
            hud.hide()
            Paste.commandV()
            // Apps read the pasteboard when they handle ⌘V, some a moment later; the earlier contents come back after.
            let work = DispatchWorkItem { [weak self] in
                self?.pendingRestore = nil
                _ = restoreAfterPaste(snapshot, on: pasteboard, ours: ours)
            }
            pendingRestore = (snapshot, ours, work)
            DispatchQueue.main.asyncAfter(deadline: .now() + Paste.restoreDelay, execute: work)
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            let hint = result.autoPaste && !canPaste
            hud.flash(hint ? "Copied. Press ⌘V (allow Accessibility in Settings to paste)" : "Copied. Press ⌘V", seconds: hint ? 3 : 1.6)
        }
    }
}

/// The synthetic ⌘V, which needs Accessibility.
enum Paste {
    static let restoreDelay: TimeInterval = 1.0

    static func commandV() {
        let source = CGEventSource(stateID: .combinedSessionState)
        let key = keyCode(for: "v")
        let down = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: true)
        let up = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: false)
        down?.flags = .maskCommand
        up?.flags = .maskCommand
        down?.post(tap: .cghidEventTap)
        up?.post(tap: .cghidEventTap)
    }

    /// The key that types `character` with ⌘ held in the current layout (Dvorak moves V), else ANSI V's position.
    static func keyCode(for character: Character) -> CGKeyCode {
        let fallback = CGKeyCode(kVK_ANSI_V)
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return fallback }
        let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
        let wanted = Array(String(character).utf16)
        return data.withUnsafeBytes { bytes -> CGKeyCode in
            guard let layout = bytes.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return fallback }
            for code in 0 ..< 128 {
                var dead: UInt32 = 0
                var length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDisplay), UInt32((cmdKey >> 8) & 0xFF),
                                            UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &length, &chars)
                if status == noErr, length == wanted.count, Array(chars.prefix(length)) == wanted { return CGKeyCode(code) }
            }
            return fallback
        }
    }
}

/// The optional Accessibility permission, asked for only when the person turns on pasting in Settings.
enum Accessibility {
    static func granted() -> Bool { AXIsProcessTrusted() }

    /// The system prompt (first time) and the System Settings pane, where Tape's switch is.
    static func request() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        if !AXIsProcessTrustedWithOptions(options),
           let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }
}
