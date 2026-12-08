import AppKit

if CommandLine.arguments.contains("--generate-title") {
    TitleGenerator.runCLI()
}
if CommandLine.arguments.contains("--polish-dictation") {
    TitleGenerator.runCLI(polish: true)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
