import AppKit

// The quick-dispatch panel (#90): after a recording stops (and its ref is already on the clipboard), a small panel
// under the menu bar offers one key to copy the ref again, open it, discard it, or send it to a local agent set up in
// Settings → Quick dispatch. It is a non-activating panel: it never takes the keyboard from the app in front unless
// the person clicks it or turned on "Take the keyboard" in Settings. Left alone it goes away after a few seconds.

/// The recording the panel is about.
struct HUDRecording: Equatable {
    let id: String
    let number: Int?
    let ref: String
}

/// A dispatch target as the panel shows it (GET /api/settings → dispatch.targets; the command stays in the daemon).
struct HUDTarget: Equatable, Decodable {
    let id: String
    let name: String
}

enum HUDAction: Equatable {
    case copy, open, discard, dismiss
    /// Put the cursor in the note field, or take it out (back to single-key actions).
    case editNote, endNote
    /// Send to the target at this index (key 1 is index 0).
    case dispatch(Int)
}

/// Which key does what. Pure, so the tests can check it without a window.
enum HUDKeys {
    static let returnKey: UInt16 = 36
    static let keypadEnter: UInt16 = 76
    static let escape: UInt16 = 53
    static let delete: UInt16 = 51
    static let forwardDelete: UInt16 = 117
    static let tab: UInt16 = 48

    /// - Parameters:
    ///   - characters: the key's characters ignoring modifiers.
    ///   - command: ⌘ is down (⌘1… dispatches even while typing a note).
    ///   - editingNote: the note field has the cursor, so plain keys type into it.
    static func action(characters: String, keyCode: UInt16, command: Bool, editingNote: Bool, targetCount: Int) -> HUDAction? {
        if let digit = Int(characters), (1 ... 9).contains(digit), characters.count == 1 {
            if editingNote && !command { return nil }
            return digit <= targetCount ? .dispatch(digit - 1) : nil
        }
        if editingNote {
            switch keyCode {
            case returnKey, keypadEnter, escape: return .endNote
            default: return nil
            }
        }
        if command { return characters.lowercased() == "c" ? .copy : nil }
        switch keyCode {
        case returnKey, keypadEnter: return .copy
        case escape: return .dismiss
        case delete, forwardDelete: return .discard
        case tab: return targetCount > 0 ? .editNote : nil
        default: break
        }
        switch characters.lowercased() {
        case "o": return .open
        case "n": return targetCount > 0 ? .editNote : nil
        default: return nil
        }
    }
}

/// When the panel goes away: after `lifetime` on its own, never while something holds it (the pointer over it, a
/// note being typed, a dispatch on its way), and not at once when the hold ends.
struct HUDDismissal {
    enum Hold: Hashable { case hover, note, busy }

    static let lifetime: TimeInterval = 5
    /// What is left at least once a hold ends, so the panel does not vanish the moment the pointer leaves.
    static let afterHold: TimeInterval = 1.5

    private(set) var holds: Set<Hold> = []
    /// When it closes; nil while held.
    private(set) var deadline: Date?
    private var left: TimeInterval

    init(start: Date, lifetime: TimeInterval = HUDDismissal.lifetime) {
        left = lifetime
        deadline = start.addingTimeInterval(lifetime)
    }

    mutating func hold(_ hold: Hold, at now: Date) {
        if holds.isEmpty, let deadline { left = max(0, deadline.timeIntervalSince(now)) }
        deadline = nil
        holds.insert(hold)
    }

    mutating func release(_ hold: Hold, at now: Date) {
        guard holds.remove(hold) != nil, holds.isEmpty else { return }
        deadline = now.addingTimeInterval(max(left, Self.afterHold))
    }

    /// Closes `seconds` from now (or once the holds end), for a result the person should see first.
    mutating func close(after seconds: TimeInterval, at now: Date) {
        left = seconds
        if holds.isEmpty { deadline = now.addingTimeInterval(seconds) }
    }

    func expired(at now: Date) -> Bool {
        guard holds.isEmpty, let deadline else { return false }
        return now >= deadline
    }
}

/// A panel that can take the keyboard without activating Tape, so the app in front stays in front.
private final class HUDPanel: NSPanel {
    var onKey: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func keyDown(with event: NSEvent) {
        if onKey?(event) != true { super.keyDown(with: event) }
    }

    /// ⌘1… reaches here even while the note field has the cursor.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.contains(.command), onKey?(event) == true { return true }
        return super.performKeyEquivalent(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        // Esc with nothing focused; keyDown handles it first in practice.
    }
}

/// Reports the pointer entering and leaving, whether or not Tape is active.
private final class HUDContentView: NSVisualEffectView {
    var onHover: ((Bool) -> Void)?
    private var area: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area { removeTrackingArea(area) }
        let next = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(next)
        area = next
    }

    override func mouseEntered(with event: NSEvent) { onHover?(true) }
    override func mouseExited(with event: NSEvent) { onHover?(false) }
    override var acceptsFirstResponder: Bool { true }
}

/// Clicks work on the first try, though the panel is not key yet.
private final class HUDButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class PostStopHUD: NSObject, NSTextFieldDelegate {
    struct Actions {
        var copy: (HUDRecording) -> Void
        var open: (HUDRecording) -> Void
        var discard: (HUDRecording) async throws -> Void
        /// Resolves with the target's name once its command started.
        var dispatch: (HUDRecording, HUDTarget, String) async throws -> String
    }

    private let actions: Actions
    private var panel: HUDPanel?
    private var recording: HUDRecording?
    private var targets: [HUDTarget] = []
    private var dismissal = HUDDismissal(start: Date())
    private var timer: Timer?
    private var note: NSTextField?
    private var status: NSTextField?
    private var buttons: [NSButton] = []

    init(actions: Actions) {
        self.actions = actions
    }

    var isShown: Bool { panel != nil }

    /// Shows the panel for `recording`, replacing one still up. `focus` takes the keyboard at once.
    func show(recording: HUDRecording, targets: [HUDTarget], focus: Bool) {
        close()
        self.recording = recording
        self.targets = Array(targets.prefix(9))
        let panel = makePanel(recording: recording)
        self.panel = panel
        dismissal = HUDDismissal(start: Date())
        place(panel)
        panel.orderFrontRegardless()
        if focus { panel.makeKey() }
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if self.dismissal.expired(at: Date()) { self.close() }
            }
        }
    }

    func close() {
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
        panel = nil
        note = nil
        status = nil
        buttons = []
        recording = nil
    }

    // MARK: Actions

    private func perform(_ action: HUDAction) {
        guard let recording, let panel else { return }
        switch action {
        case .copy:
            actions.copy(recording)
            close()
        case .open:
            actions.open(recording)
            close()
        case .dismiss:
            close()
        case .editNote:
            if let note { panel.makeKey(); panel.makeFirstResponder(note) }
        case .endNote:
            panel.makeFirstResponder(panel.contentView)
        case .discard:
            run("Discarding…") { [actions] in
                try await actions.discard(recording)
                return ("Discarded #\(recording.number.map(String.init) ?? recording.id)", 1)
            }
        case .dispatch(let index):
            guard targets.indices.contains(index) else { return }
            let target = targets[index]
            let text = note?.stringValue ?? ""
            run("Sending to \(target.name)…") { [actions] in
                let name = try await actions.dispatch(recording, target, text)
                return ("Sent to \(name)", 1.5)
            }
        }
    }

    /// Runs a daemon call with the buttons off, then shows how it went: a result briefly, an error long enough to read.
    private func run(_ working: String, _ job: @escaping () async throws -> (String, TimeInterval)) {
        guard dismissal.holds.contains(.busy) == false else { return }
        dismissal.hold(.busy, at: Date())
        setStatus(working, error: false)
        buttons.forEach { $0.isEnabled = false }
        Task { @MainActor in
            let panel = self.panel
            do {
                let (message, seconds) = try await job()
                guard self.panel === panel else { return }
                setStatus(message, error: false)
                dismissal.close(after: seconds, at: Date())
            } catch {
                guard self.panel === panel else { return }
                setStatus(error.localizedDescription, error: true)
                buttons.forEach { $0.isEnabled = true }
                dismissal.close(after: 8, at: Date())
            }
            dismissal.release(.busy, at: Date())
        }
    }

    private func setStatus(_ text: String, error: Bool) {
        guard let status else { return }
        status.stringValue = text
        status.textColor = error ? .systemRed : .secondaryLabelColor
        status.isHidden = false
        panel.map(place)
    }

    private func handle(_ event: NSEvent) -> Bool {
        let editing = panel?.firstResponder is NSTextView
        guard let action = HUDKeys.action(
            characters: event.charactersIgnoringModifiers ?? "",
            keyCode: event.keyCode,
            command: event.modifierFlags.contains(.command),
            editingNote: editing,
            targetCount: targets.count
        ) else { return false }
        perform(action)
        return true
    }

    // MARK: Note field

    func controlTextDidBeginEditing(_ obj: Notification) {
        dismissal.hold(.note, at: Date())
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        // A note typed and left there keeps the panel up; an empty one lets it go.
        if note?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false { dismissal.release(.note, at: Date()) }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) || commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            perform(.endNote)
            return true
        }
        return false
    }

    // MARK: Layout

    private func makePanel(recording: HUDRecording) -> HUDPanel {
        let panel = HUDPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 120), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        // After isFloatingPanel, which sets the level back to .floating.
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.setAccessibilityLabel("Tape quick dispatch")
        panel.onKey = { [weak self] event in self?.handle(event) ?? false }

        let content = HUDContentView()
        content.material = .hudWindow
        content.blendingMode = .behindWindow
        content.state = .active
        // A layer corner radius does not clip a behind-window blur (the corners stay square); a mask does, shadow included.
        content.maskImage = .roundedMask(radius: 12)
        content.onHover = { [weak self] inside in
            guard let self else { return }
            if inside { self.dismissal.hold(.hover, at: Date()) } else { self.dismissal.release(.hover, at: Date()) }
        }

        let heading = label(recording.number.map { "Copied #\($0)" } ?? "Copied", size: 13, weight: .semibold)
        let ref = label(recording.ref, size: 11, weight: .regular, mono: true)
        ref.textColor = .secondaryLabelColor
        ref.lineBreakMode = .byTruncatingMiddle
        let closeButton = button("✕", key: nil) { [weak self] in self?.perform(.dismiss) }
        closeButton.isBordered = false
        closeButton.setAccessibilityLabel("Close")
        let top = NSStackView(views: [heading, ref, NSView(), closeButton])
        top.spacing = 6
        top.setHuggingPriority(.defaultLow, for: .horizontal)
        ref.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        var rows: [NSView] = [top]
        buttons = []
        if !targets.isEmpty {
            let field = NSTextField()
            field.placeholderString = "Note for the agent (optional, N)"
            field.font = .systemFont(ofSize: 12)
            field.delegate = self
            field.focusRingType = .none
            field.setAccessibilityLabel("Note for the agent")
            note = field
            rows.append(field)
        }
        let quick = NSStackView(views: [
            button("Copy", key: "⏎") { [weak self] in self?.perform(.copy) },
            button("Open", key: "O") { [weak self] in self?.perform(.open) },
            button("Discard", key: "⌫") { [weak self] in self?.perform(.discard) },
        ])
        quick.spacing = 6
        rows.append(quick)
        var line: [NSView] = []
        for (i, target) in targets.enumerated() {
            line.append(button(target.name, key: "\(i + 1)") { [weak self] in self?.perform(.dispatch(i)) })
            if line.count == 3 || i == targets.count - 1 {
                let row = NSStackView(views: line)
                row.spacing = 6
                rows.append(row)
                line = []
            }
        }
        let status = label("", size: 11, weight: .regular)
        status.isHidden = true
        status.lineBreakMode = .byWordWrapping
        status.maximumNumberOfLines = 4
        status.preferredMaxLayoutWidth = 316
        self.status = status
        rows.append(status)

        let stack = NSStackView(views: rows)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 10, left: 12, bottom: 12, right: 12)
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            stack.widthAnchor.constraint(equalToConstant: 340),
            top.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -24),
        ])
        if let note { note.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -24).isActive = true }
        panel.contentView = content
        return panel
    }

    /// Top right of the screen under the pointer, below the menu bar, sized to what it shows.
    private func place(_ panel: NSPanel) {
        guard let content = panel.contentView else { return }
        content.layoutSubtreeIfNeeded()
        let size = content.fittingSize
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        guard let frame = screen?.visibleFrame else { return }
        panel.setFrame(NSRect(x: frame.maxX - size.width - 12, y: frame.maxY - size.height - 10, width: size.width, height: size.height), display: true)
        panel.invalidateShadow()
    }

    private func label(_ text: String, size: CGFloat, weight: NSFont.Weight, mono: Bool = false) -> NSTextField {
        let l = NSTextField(labelWithString: text)
        l.font = mono ? .monospacedSystemFont(ofSize: size, weight: weight) : .systemFont(ofSize: size, weight: weight)
        return l
    }

    private func button(_ title: String, key: String?, _ action: @escaping () -> Void) -> NSButton {
        let b = HUDButton(title: key.map { "\($0)  \(title)" } ?? title, target: nil, action: nil)
        b.bezelStyle = .rounded
        b.controlSize = .small
        b.font = .systemFont(ofSize: 11)
        b.refusesFirstResponder = true
        b.lineBreakMode = .byTruncatingTail
        b.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        if let key { b.toolTip = "Key: \(key)" }
        let box = ClosureTarget(action)
        b.target = box
        b.action = #selector(ClosureTarget.fire)
        objc_setAssociatedObject(b, &ClosureTarget.key, box, .OBJC_ASSOCIATION_RETAIN)
        if key != nil { buttons.append(b) }
        return b
    }
}

/// Lets a button call a closure; the button keeps it alive.
private final class ClosureTarget: NSObject {
    nonisolated(unsafe) static var key: UInt8 = 0
    let action: () -> Void
    init(_ action: @escaping () -> Void) { self.action = action }
    @objc func fire() { action() }
}

private extension NSImage {
    /// A stretchable rounded rectangle for NSVisualEffectView.maskImage.
    static func roundedMask(radius: CGFloat) -> NSImage {
        let side = radius * 2 + 1
        let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        image.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        image.resizingMode = .stretch
        return image
    }
}
