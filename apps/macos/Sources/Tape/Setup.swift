import AppKit
import AVFoundation
import CoreGraphics

/// macOS privacy (TCC) state for the setup screen and the doctor (apps/ui/src/views/Setup.tsx), and the way to
/// each switch: the system prompt where macOS still shows one, System Settings otherwise.
enum Permissions {
    static func microphone() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "granted"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "denied"
        }
    }

    /// Only granted or not: macOS does not say whether it asked. A new grant applies once Tape reopens.
    static func screen() -> String { CGPreflightScreenCaptureAccess() ? "granted" : "denied" }

    static func current() -> [String: String] { ["microphone": microphone(), "screen": screen()] }

    /// What recording needs and macOS has not granted. The window opens on the setup screen at launch when true.
    static var missing: Bool { microphone() != "granted" || screen() != "granted" }

    /// Shows the system prompt the first time (it adds Tape to the list in System Settings), then opens the pane.
    @MainActor static func request(_ permission: String) async -> [String: String] {
        switch permission {
        case "microphone" where microphone() == "notDetermined":
            _ = await AVCaptureDevice.requestAccess(for: .audio)
        case "screen" where !UserDefaults.standard.bool(forKey: "askedScreenCapture"):
            UserDefaults.standard.set(true, forKey: "askedScreenCapture")
            _ = CGRequestScreenCaptureAccess()
        case "microphone", "screen":
            openSettings(permission)
        default:
            break
        }
        return current()
    }

    static func openSettings(_ pane: String) {
        let anchor = pane == "screen" ? "Privacy_ScreenCapture" : "Privacy_Microphone"
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            NSWorkspace.shared.open(url)
        }
    }

    /// Quits and opens Tape again once this process is gone, so a new screen recording grant applies.
    static func relaunch() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; /usr/bin/open \"$0\"",
                       Bundle.main.bundlePath, String(ProcessInfo.processInfo.processIdentifier)]
        try? p.run()
        NSApp.terminate(nil)
    }
}
