import Carbon.HIToolbox

/// A system-wide shortcut through the Carbon hot key API, which needs no Accessibility permission.
/// Each one answers only its own key: Carbon calls every installed handler, so a handler checks the hot key's id.
final class Hotkey {
    private static let signature = OSType(0x544D_5341) // "TMSA"
    private static var nextID: UInt32 = 1

    private var ref: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let id: UInt32
    private let onPress: () -> Void
    private let onRelease: (() -> Void)?

    /// `onRelease` makes push-to-talk possible: Carbon reports the key going up as well as down.
    init?(keyCode: Int, modifiers: Int, onPress: @escaping () -> Void, onRelease: (() -> Void)? = nil) {
        id = Hotkey.nextID
        Hotkey.nextID += 1
        self.onPress = onPress
        self.onRelease = onRelease
        var specs = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let me = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(GetApplicationEventTarget(), { _, event, userData in
            guard let event, let userData else { return OSStatus(eventNotHandledErr) }
            let hotkey = Unmanaged<Hotkey>.fromOpaque(userData).takeUnretainedValue()
            var pressed = EventHotKeyID()
            let read = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                                         MemoryLayout<EventHotKeyID>.size, nil, &pressed)
            // Another hot key's event: let its own handler have it.
            guard read == noErr, pressed.signature == Hotkey.signature, pressed.id == hotkey.id else { return OSStatus(eventNotHandledErr) }
            let down = GetEventKind(event) == UInt32(kEventHotKeyPressed)
            DispatchQueue.main.async { down ? hotkey.onPress() : hotkey.onRelease?() }
            return noErr
        }, specs.count, &specs, me, &handler)
        guard status == noErr else { return nil }
        let hotKeyID = EventHotKeyID(signature: Hotkey.signature, id: id)
        guard RegisterEventHotKey(UInt32(keyCode), UInt32(modifiers), hotKeyID, GetApplicationEventTarget(), 0, &ref) == noErr else {
            if let handler { RemoveEventHandler(handler) }
            handler = nil
            return nil
        }
    }

    convenience init?(keyCode: Int, modifiers: Int, action: @escaping () -> Void) {
        self.init(keyCode: keyCode, modifiers: modifiers, onPress: action)
    }

    deinit {
        if let ref { UnregisterEventHotKey(ref) }
        if let handler { RemoveEventHandler(handler) }
    }

    /// ⌃⌥⌘R
    static func defaultToggle(_ action: @escaping () -> Void) -> Hotkey? {
        Hotkey(keyCode: kVK_ANSI_R, modifiers: controlKey | optionKey | cmdKey, action: action)
    }
}
