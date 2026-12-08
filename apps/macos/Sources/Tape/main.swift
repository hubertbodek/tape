import AppKit

// The daemon passes both flags for a cleanup, so a build that predates --polish-dictation generates a title instead.
if CommandLine.arguments.contains("--polish-dictation") {
    TitleGenerator.runCLI(polish: true)
}
if CommandLine.arguments.contains("--generate-title") {
    TitleGenerator.runCLI()
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
