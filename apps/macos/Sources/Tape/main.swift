import AppKit

// The daemon passes both flags for a cleanup, so a build that predates --polish-dictation generates a title instead.
if CommandLine.arguments.contains("--polish-dictation") {
    TitleGenerator.runCLI(polish: true)
}
if CommandLine.arguments.contains("--generate-title") {
    TitleGenerator.runCLI()
}
if CommandLine.arguments.dropFirst().first == "--ocr" {
    TextRecognizer.runCLI(Array(CommandLine.arguments.dropFirst()))
}

let app = NSApplication.shared
// Top-level code runs on the main thread; Swift 5 mode does not know it.
let delegate = MainActor.assumeIsolated { AppDelegate() }
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
