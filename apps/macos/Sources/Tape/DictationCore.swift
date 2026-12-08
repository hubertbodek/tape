import AppKit
import Carbon.HIToolbox

// The parts of dictation (#98) that decide things, kept free of audio and windows so they can be tested.

/// A dictation shortcut: one of Settings' presets, or one the person recorded there, written
/// `ctrl+opt+shift+cmd+<code>` with a KeyboardEvent.code (apps/daemon/src/core/hotkey.ts, which also decides which
/// ones are allowed).
struct DictationShortcut: Equatable {
    let id: String
    let keyCode: Int
    let modifiers: Int
    let label: String

    static let presets: [DictationShortcut] = [
        DictationShortcut(id: "ctrl-opt-space", keyCode: kVK_Space, modifiers: controlKey | optionKey, label: "⌃⌥Space"),
        DictationShortcut(id: "ctrl-opt-d", keyCode: kVK_ANSI_D, modifiers: controlKey | optionKey, label: "⌃⌥D"),
        DictationShortcut(id: "ctrl-shift-space", keyCode: kVK_Space, modifiers: controlKey | shiftKey, label: "⌃⇧Space"),
    ]

    /// The modifiers in macOS's order, as the id writes them.
    private static let modifierKeys: [(name: String, flag: Int, symbol: String)] = [
        ("ctrl", controlKey, "⌃"), ("opt", optionKey, "⌥"), ("shift", shiftKey, "⇧"), ("cmd", cmdKey, "⌘"),
    ]

    /// The preset with this id, or the recorded shortcut it spells; nil for anything else.
    static func parse(_ id: String) -> DictationShortcut? {
        if let preset = presets.first(where: { $0.id == id }) { return preset }
        var parts = id.split(separator: "+").map(String.init)
        guard let code = parts.popLast(), let key = keys[code] else { return nil }
        var modifiers = 0
        var symbols = ""
        var next = 0
        for part in parts {
            guard let i = modifierKeys.firstIndex(where: { $0.name == part }), i >= next else { return nil }
            next = i + 1
            modifiers |= modifierKeys[i].flag
            symbols += modifierKeys[i].symbol
        }
        return DictationShortcut(id: id, keyCode: key.code, modifiers: modifiers, label: symbols + key.label)
    }

    /// KeyboardEvent.code → the Carbon key code at the same place on the keyboard, and its label.
    private static let keys: [String: (code: Int, label: String)] = {
        var map: [String: (code: Int, label: String)] = [
            "Space": (kVK_Space, "Space"), "Enter": (kVK_Return, "Return"), "Tab": (kVK_Tab, "Tab"),
            "Backquote": (kVK_ANSI_Grave, "`"), "Minus": (kVK_ANSI_Minus, "-"), "Equal": (kVK_ANSI_Equal, "="),
            "BracketLeft": (kVK_ANSI_LeftBracket, "["), "BracketRight": (kVK_ANSI_RightBracket, "]"),
            "Backslash": (kVK_ANSI_Backslash, "\\"), "Semicolon": (kVK_ANSI_Semicolon, ";"), "Quote": (kVK_ANSI_Quote, "'"),
            "Comma": (kVK_ANSI_Comma, ","), "Period": (kVK_ANSI_Period, "."), "Slash": (kVK_ANSI_Slash, "/"),
            "ArrowLeft": (kVK_LeftArrow, "←"), "ArrowRight": (kVK_RightArrow, "→"),
            "ArrowUp": (kVK_UpArrow, "↑"), "ArrowDown": (kVK_DownArrow, "↓"),
        ]
        let letters: [Int] = [kVK_ANSI_A, kVK_ANSI_B, kVK_ANSI_C, kVK_ANSI_D, kVK_ANSI_E, kVK_ANSI_F, kVK_ANSI_G, kVK_ANSI_H,
                              kVK_ANSI_I, kVK_ANSI_J, kVK_ANSI_K, kVK_ANSI_L, kVK_ANSI_M, kVK_ANSI_N, kVK_ANSI_O, kVK_ANSI_P,
                              kVK_ANSI_Q, kVK_ANSI_R, kVK_ANSI_S, kVK_ANSI_T, kVK_ANSI_U, kVK_ANSI_V, kVK_ANSI_W, kVK_ANSI_X,
                              kVK_ANSI_Y, kVK_ANSI_Z]
        for (i, code) in letters.enumerated() {
            let letter = String(UnicodeScalar(UInt8(65 + i)))
            map["Key\(letter)"] = (code, letter)
        }
        let digits: [Int] = [kVK_ANSI_0, kVK_ANSI_1, kVK_ANSI_2, kVK_ANSI_3, kVK_ANSI_4, kVK_ANSI_5, kVK_ANSI_6, kVK_ANSI_7,
                             kVK_ANSI_8, kVK_ANSI_9]
        for (i, code) in digits.enumerated() { map["Digit\(i)"] = (code, "\(i)") }
        let functions: [Int] = [kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10, kVK_F11, kVK_F12,
                                kVK_F13, kVK_F14, kVK_F15, kVK_F16, kVK_F17, kVK_F18, kVK_F19, kVK_F20]
        for (i, code) in functions.enumerated() { map["F\(i + 1)"] = (code, "F\(i + 1)") }
        return map
    }()
}

/// GET /api/dictation's settings, the part the app acts on.
struct DictationSettings: Decodable, Equatable {
    let enabled: Bool
    let hotkey: String
    let mode: String
    let autoPaste: Bool
}

struct DictationStatus: Decodable {
    let settings: DictationSettings
}

/// POST /api/dictate's answer.
struct DictationResult: Decodable {
    let text: String
    let autoPaste: Bool
    let engine: String
}

/// What the shortcut does, press by press. Hold: speak while it is down; a tap shorter than `tapLimit` keeps listening
/// until the next press (hands-free). Toggle: one press starts, the next one finishes.
struct DictationMachine: Equatable {
    enum Mode: String { case hold, toggle }

    enum State: Equatable {
        case idle
        /// `latched`: listening goes on after the key is up, until the next press.
        case listening(since: TimeInterval, latched: Bool)
        case transcribing
    }

    enum Action: Equatable { case none, start, finish, cancel }

    static let tapLimit: TimeInterval = 0.3

    var mode: Mode
    private(set) var state: State = .idle

    init(mode: Mode) { self.mode = mode }

    var isActive: Bool { state != .idle }

    mutating func press(at time: TimeInterval) -> Action {
        switch state {
        case .idle:
            state = .listening(since: time, latched: mode == .toggle)
            return .start
        case .listening(_, latched: true):
            state = .transcribing
            return .finish
        case .listening(_, latched: false), .transcribing:
            return .none // key repeat, or a press while the text is on its way
        }
    }

    mutating func release(at time: TimeInterval) -> Action {
        guard mode == .hold, case let .listening(since, latched) = state, !latched else { return .none }
        if time - since < Self.tapLimit {
            state = .listening(since: since, latched: true)
            return .none
        }
        state = .transcribing
        return .finish
    }

    /// Esc, or something that stops the take (an error, a recording starting).
    mutating func cancel() -> Action {
        guard state != .idle else { return .none }
        state = .idle
        return .cancel
    }

    /// The text arrived (or failed): ready for the next dictation.
    mutating func reset() { state = .idle }
}

/// The pasteboard calls paste and restore make; NSPasteboard has them, tests pass a fake.
protocol PasteboardAccess: AnyObject {
    var changeCount: Int { get }
    var pasteboardItems: [NSPasteboardItem]? { get }
    @discardableResult func clearContents() -> Int
    @discardableResult func writeObjects(_ objects: [NSPasteboardWriting]) -> Bool
}

extension NSPasteboard: PasteboardAccess {}

extension NSPasteboard.PasteboardType {
    /// nspasteboard.org markers: clipboard history apps skip items that carry them.
    static let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    static let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    static let autoGenerated = NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType")
}

/// Everything on the pasteboard, every item in every type, so it can be put back after a paste. Markers such as a
/// password manager's concealed type come back with it, so clipboard history apps keep skipping that item.
struct PasteboardSnapshot: Equatable {
    struct Item: Equatable {
        let types: [NSPasteboard.PasteboardType]
        let data: [NSPasteboard.PasteboardType: Data]
    }

    let items: [Item]

    static func take(_ pasteboard: PasteboardAccess) -> PasteboardSnapshot {
        let items = (pasteboard.pasteboardItems ?? []).map { item -> Item in
            var data: [NSPasteboard.PasteboardType: Data] = [:]
            for type in item.types { data[type] = item.data(forType: type) }
            return Item(types: item.types.filter { data[$0] != nil }, data: data)
        }
        return PasteboardSnapshot(items: items)
    }

    func restore(to pasteboard: PasteboardAccess) {
        pasteboard.clearContents()
        guard !items.isEmpty else { return }
        let restored = items.map { item -> NSPasteboardItem in
            let out = NSPasteboardItem()
            for type in item.types { if let d = item.data[type] { out.setData(d, forType: type) } }
            return out
        }
        pasteboard.writeObjects(restored)
    }

    var isConcealed: Bool { items.contains { $0.types.contains(.concealed) } }
}

/// Puts the dictation on the pasteboard for a paste: marked transient and auto-generated, so clipboard history apps
/// do not keep it. Returns the change count that marks it as ours.
@discardableResult
func placeForPaste(_ text: String, on pasteboard: PasteboardAccess) -> Int {
    pasteboard.clearContents()
    let item = NSPasteboardItem()
    item.setString(text, forType: .string)
    item.setData(Data(), forType: .transient)
    item.setData(Data(), forType: .autoGenerated)
    pasteboard.writeObjects([item])
    return pasteboard.changeCount
}

/// The earlier contents come back only when the pasteboard still holds the dictation: something the person copied
/// in the meantime stays.
func restoreAfterPaste(_ snapshot: PasteboardSnapshot, on pasteboard: PasteboardAccess, ours: Int) -> Bool {
    guard pasteboard.changeCount == ours else { return false }
    snapshot.restore(to: pasteboard)
    return true
}
