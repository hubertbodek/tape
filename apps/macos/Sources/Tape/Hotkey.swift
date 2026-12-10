import Carbon.HIToolbox

/// A system-wide shortcut through the Carbon hot key API, which needs no Accessibility permission.
/// It stays registered for as long as the object lives. All of them share one event handler, which
/// calls the action of the hot key that went down or up. Main thread only.
final class Hotkey {
    private struct Actions {
        let onPress: () -> Void
        let onRelease: (() -> Void)?
    }

    private static var actions: [UInt32: Actions] = [:]
    private static var nextID: UInt32 = 1
    private static var handler: EventHandlerRef?

    private var ref: EventHotKeyRef?
    private let id: UInt32

    /// nil when macOS refuses the shortcut, for one because another app holds it.
    /// `onRelease` makes push-to-talk possible: Carbon reports the key going up as well as down.
    init?(keyCode: Int, modifiers: Int, onPress: @escaping () -> Void, onRelease: (() -> Void)? = nil) {
        id = Hotkey.nextID
        Hotkey.nextID += 1
        guard Hotkey.installHandler() else { return nil }
        let hotKeyID = EventHotKeyID(signature: OSType(0x544D_5341), id: id) // "TMSA"
        guard RegisterEventHotKey(UInt32(keyCode), UInt32(modifiers), hotKeyID, GetApplicationEventTarget(), 0, &ref) == noErr else { return nil }
        Hotkey.actions[id] = Actions(onPress: onPress, onRelease: onRelease)
    }

    convenience init?(keyCode: Int, modifiers: Int, action: @escaping () -> Void) {
        self.init(keyCode: keyCode, modifiers: modifiers, onPress: action)
    }

    convenience init?(_ combo: KeyCombo, action: @escaping () -> Void) {
        self.init(keyCode: combo.keyCode, modifiers: combo.modifiers, onPress: action)
    }

    deinit {
        if let ref { UnregisterEventHotKey(ref) }
        Hotkey.actions[id] = nil
    }

    private static func installHandler() -> Bool {
        if handler != nil { return true }
        var specs = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            var pressed = EventHotKeyID()
            let status = GetEventParameter(
                event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                MemoryLayout<EventHotKeyID>.size, nil, &pressed)
            guard status == noErr else { return status }
            let id = pressed.id
            let down = GetEventKind(event) == UInt32(kEventHotKeyPressed)
            DispatchQueue.main.async {
                guard let actions = Hotkey.actions[id] else { return }
                if down { actions.onPress() } else { actions.onRelease?() }
            }
            return noErr
        }, specs.count, &specs, nil, &handler)
        return status == noErr
    }

    /// ⌃⌥⌘R
    static func defaultToggle(_ action: @escaping () -> Void) -> Hotkey? {
        Hotkey(.record, action: action)
    }
}
