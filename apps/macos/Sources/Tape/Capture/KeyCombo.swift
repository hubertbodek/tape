import AppKit
import Carbon.HIToolbox

/// A keyboard shortcut: a key with modifiers, as the Carbon hot key API takes it.
struct KeyCombo: Equatable {
    /// The virtual key code (kVK_…): the key's place on the keyboard, whatever the layout.
    let keyCode: Int
    /// Carbon modifier flags: cmdKey, optionKey, controlKey, shiftKey.
    let modifiers: Int
    /// What the key is called in menus and settings: "S", "F5", "Space".
    let key: String

    /// ⌃⌥⌘R starts and stops a recording.
    static let record = KeyCombo(keyCode: kVK_ANSI_R, modifiers: controlKey | optionKey | cmdKey, key: "R")
    /// ⌃⌥⌘S takes a screenshot, until the user picks another.
    static let defaultCapture = KeyCombo(keyCode: kVK_ANSI_S, modifiers: controlKey | optionKey | cmdKey, key: "S")

    /// "⌃⌥⌘S", modifiers in the order macOS menus use.
    var display: String {
        var out = ""
        if modifiers & controlKey != 0 { out += "⌃" }
        if modifiers & optionKey != 0 { out += "⌥" }
        if modifiers & shiftKey != 0 { out += "⇧" }
        if modifiers & cmdKey != 0 { out += "⌘" }
        return out + key
    }

    /// Why this cannot be the screenshot shortcut, or nil when it can.
    var problem: String? {
        if modifiers & (cmdKey | controlKey | optionKey) == 0 { return "Add ⌘, ⌃ or ⌥ to the shortcut." }
        if keyCode == KeyCombo.record.keyCode, modifiers == KeyCombo.record.modifiers { return "\(display) starts and stops a recording." }
        let systemScreenshot = [kVK_ANSI_3, kVK_ANSI_4, kVK_ANSI_5, kVK_ANSI_6].contains(keyCode)
        if systemScreenshot, modifiers & ~controlKey == cmdKey | shiftKey { return "\(display) is a macOS screenshot shortcut." }
        return nil
    }

    // MARK: Menus

    var menuKey: String { key.count == 1 ? key.lowercased() : "" }

    var menuModifiers: NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        if modifiers & controlKey != 0 { flags.insert(.control) }
        if modifiers & optionKey != 0 { flags.insert(.option) }
        if modifiers & shiftKey != 0 { flags.insert(.shift) }
        if modifiers & cmdKey != 0 { flags.insert(.command) }
        return flags
    }

    // MARK: From a key press

    /// The combo a key press makes; nil for a key that has no name here (a bare modifier, Escape).
    init?(keyCode: Int, flags: NSEvent.ModifierFlags, characters: String?) {
        guard let key = KeyCombo.name(keyCode: keyCode, characters: characters) else { return nil }
        var modifiers = 0
        if flags.contains(.control) { modifiers |= controlKey }
        if flags.contains(.option) { modifiers |= optionKey }
        if flags.contains(.shift) { modifiers |= shiftKey }
        if flags.contains(.command) { modifiers |= cmdKey }
        self.init(keyCode: keyCode, modifiers: modifiers, key: key)
    }

    init(keyCode: Int, modifiers: Int, key: String) {
        self.keyCode = keyCode
        self.modifiers = modifiers
        self.key = key
    }

    private static let named: [Int: String] = [
        kVK_Space: "Space", kVK_Return: "↩", kVK_Tab: "⇥", kVK_Delete: "⌫", kVK_ForwardDelete: "⌦",
        kVK_LeftArrow: "←", kVK_RightArrow: "→", kVK_UpArrow: "↑", kVK_DownArrow: "↓",
        kVK_F1: "F1", kVK_F2: "F2", kVK_F3: "F3", kVK_F4: "F4", kVK_F5: "F5", kVK_F6: "F6",
        kVK_F7: "F7", kVK_F8: "F8", kVK_F9: "F9", kVK_F10: "F10", kVK_F11: "F11", kVK_F12: "F12",
    ]

    /// `characters` is the key without modifiers, as NSEvent.charactersIgnoringModifiers gives it.
    static func name(keyCode: Int, characters: String?) -> String? {
        if keyCode == kVK_Escape { return nil }
        if let known = named[keyCode] { return known }
        guard let characters, characters.count == 1, let scalar = characters.unicodeScalars.first,
              scalar.value > 0x20, scalar.value != 0x7f, !(0xf700 ... 0xf8ff).contains(scalar.value) else { return nil }
        return characters.uppercased()
    }

    // MARK: Stored

    private static let defaultsKey = "captureHotkey"

    /// The screenshot shortcut the user picked, or the default.
    static func capture(in defaults: UserDefaults = .standard) -> KeyCombo {
        guard let stored = defaults.dictionary(forKey: defaultsKey),
              let keyCode = stored["keyCode"] as? Int, let modifiers = stored["modifiers"] as? Int, let key = stored["key"] as? String,
              !key.isEmpty else { return .defaultCapture }
        let combo = KeyCombo(keyCode: keyCode, modifiers: modifiers, key: key)
        return combo.problem == nil ? combo : .defaultCapture
    }

    /// Stores the screenshot shortcut; nil goes back to the default.
    static func setCapture(_ combo: KeyCombo?, in defaults: UserDefaults = .standard) {
        guard let combo, combo != .defaultCapture else { return defaults.removeObject(forKey: defaultsKey) }
        defaults.set(["keyCode": combo.keyCode, "modifiers": combo.modifiers, "key": combo.key], forKey: defaultsKey)
    }
}
