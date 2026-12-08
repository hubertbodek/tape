import AppKit

if CommandLine.arguments.contains("--generate-title") {
    TitleGenerator.runCLI()
}
if CommandLine.arguments.dropFirst().first == "--ocr" {
    TextRecognizer.runCLI(Array(CommandLine.arguments.dropFirst()))
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
