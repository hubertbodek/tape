import AppKit

/// Tape shows in the Dock and ⌘-Tab while one of its windows is open, and only in the menu bar otherwise.
@MainActor enum DockPresence {
    static func windowOpened() {
        NSApp.setActivationPolicy(.regular)
    }

    static func windowClosing(_ closing: NSWindow) {
        let another = NSApp.windows.contains { $0 !== closing && $0.isVisible && $0.styleMask.contains(.titled) && !($0 is NSPanel) }
        if !another { NSApp.setActivationPolicy(.accessory) }
    }
}

enum EditorError: LocalizedError {
    case unreadable
    case render

    var errorDescription: String? {
        switch self {
        case .unreadable: return "Could not read the screenshot"
        case .render: return "Could not draw the annotated picture"
        }
    }
}

/// The annotation editor: one window per screenshot, with arrow, rectangle, text, blur, pixelate and crop.
///
/// Native AppKit, because the picker and the thumbnail have to be native anyway, and one Core Graphics
/// renderer (AnnotationRenderer) then draws both this canvas and the flattened image.png. Saving sends
/// image.png and the annotations to the daemon; the original is never changed, so every edit can be
/// taken back later.
@MainActor final class ScreenshotEditor: NSObject, NSWindowDelegate {
    private static var open: [String: ScreenshotEditor] = [:]

    /// Opens the editor on a stored screenshot, or brings its window forward. `onSaved` runs after each save.
    static func show(id: String, number: Int?, daemon: Daemon, onSaved: @escaping () -> Void) async throws {
        if let existing = open[id] { return existing.present() }
        guard let original = PNG.decode(try await daemon.screenshotOriginal(id: id)) else { throw EditorError.unreadable }
        var document = try await daemon.screenshotAnnotations(id: id)
        if document.width != original.width || document.height != original.height {
            document = AnnotationDocument(width: original.width, height: original.height, scale: document.scale)
        }
        // Two requests to open the same screenshot may have overlapped.
        if let existing = open[id] { return existing.present() }
        let editor = ScreenshotEditor(id: id, number: number, original: original, document: document, daemon: daemon, onSaved: onSaved)
        open[id] = editor
        editor.present()
    }

    private let id: String
    private let daemon: Daemon
    private let onSaved: () -> Void
    private let window: NSWindow
    private let canvas: EditorCanvas
    private let toolbar: EditorToolbar
    /// The document as the daemon has it.
    private var saved: AnnotationDocument
    private var saving = false

    private init(id: String, number: Int?, original: CGImage, document: AnnotationDocument, daemon: Daemon, onSaved: @escaping () -> Void) {
        self.id = id
        self.daemon = daemon
        self.onSaved = onSaved
        saved = document
        canvas = EditorCanvas(original: original, document: document)
        toolbar = EditorToolbar(canvas: canvas)

        // The picture at its size on screen plus the toolbar, within most of the screen.
        let scale = document.scale ?? 2
        let visible = NSScreen.main?.visibleFrame.size ?? CGSize(width: 1440, height: 900)
        let width = min(max(Double(original.width) / scale + 56, 860), visible.width * 0.9)
        let height = min(max(Double(original.height) / scale + 56 + EditorToolbar.height, 520), visible.height * 0.9)
        window = NSWindow(
            contentRect: CGRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = number.map { "Screenshot #\($0)" } ?? "Screenshot"
        window.minSize = CGSize(width: 860, height: 420)
        window.isReleasedWhenClosed = false
        super.init()

        let content = NSView(frame: CGRect(x: 0, y: 0, width: width, height: height))
        toolbar.frame = CGRect(x: 0, y: height - EditorToolbar.height, width: width, height: EditorToolbar.height)
        toolbar.autoresizingMask = [.width, .minYMargin]
        canvas.frame = CGRect(x: 0, y: 0, width: width, height: height - EditorToolbar.height)
        canvas.autoresizingMask = [.width, .height]
        content.addSubview(canvas)
        content.addSubview(toolbar)
        window.contentView = content
        window.delegate = self
        window.center()

        canvas.onChange = { [weak self] in self?.toolbar.sync() }
        canvas.onCopy = { [weak self] in self?.copy() }
        toolbar.onCopy = { [weak self] in self?.copy() }
        toolbar.onDone = { [weak self] in self?.saveAndClose() }
        toolbar.sync()
    }

    private func present() {
        DockPresence.windowOpened()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(canvas)
        NSApp.activate()
    }

    // MARK: Saving

    /// Draws image.png off the main thread: a 5K picture takes a moment to draw and to compress.
    private static func flatten(_ original: CGImage, _ document: AnnotationDocument) async throws -> (image: CGImage, png: Data) {
        try await Task.detached(priority: .userInitiated) {
            guard let image = AnnotationRenderer.flatten(original: original, document: document),
                  let png = PNG.encode(image, scale: document.scale) else { throw EditorError.render }
            return (image, png)
        }.value
    }

    private func copy() {
        canvas.commitText()
        let original = canvas.original, document = canvas.document
        Task {
            do {
                let flat = try await Self.flatten(original, document)
                ImageClipboard.copy(png: flat.png, image: flat.image)
                toolbar.flashCopied()
            } catch {
                alert(error)
            }
        }
    }

    private func saveAndClose() {
        guard !saving else { return }
        canvas.commitText()
        let document = canvas.document
        guard document != saved else { return close() }
        saving = true
        toolbar.isBusy = true
        let original = canvas.original
        Task {
            var editedSince = false
            defer {
                saving = false
                toolbar.isBusy = false
                if editedSince { saveAndClose() }
            }
            do {
                let flat = try await Self.flatten(original, document)
                try await daemon.saveScreenshot(id: id, image: flat.png, annotations: document)
                saved = document
                onSaved()
                // The canvas stays live while a big picture is saved. What was drawn meanwhile (a blur, say)
                // is not in this save, so it is saved too before the window goes.
                canvas.commitText()
                editedSince = canvas.document != document
                if !editedSince { close() }
            } catch {
                alert(error)
            }
        }
    }

    private func close() {
        window.delegate = nil
        DockPresence.windowClosing(window)
        window.close()
        Self.open[id] = nil
    }

    private func alert(_ error: Error) {
        let alert = NSAlert()
        alert.messageText = "Could not save the screenshot"
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Close Without Saving")
        alert.beginSheetModal(for: window) { [weak self] response in
            if response == .alertSecondButtonReturn { self?.close() }
        }
    }

    // MARK: NSWindowDelegate

    /// Closing the window keeps the work, like Done: annotations are data, so nothing is lost by saving them.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        saveAndClose()
        return false
    }
}

/// The editor's strip of controls: tools, colours, sizes, undo and redo on the left, Copy and Done on the right.
final class EditorToolbar: NSView {
    static let height = 48.0

    var onCopy: () -> Void = {}
    var onDone: () -> Void = {}
    var isBusy = false {
        didSet {
            done.isEnabled = !isBusy
            done.title = isBusy ? "Saving…" : "Done"
        }
    }

    private weak var canvas: EditorCanvas?
    private let tools = NSSegmentedControl()
    private let sizes = NSSegmentedControl(labels: ["S", "M", "L"], trackingMode: .selectOne, target: nil, action: nil)
    private var swatches: [SwatchButton] = []
    private let undo = NSButton()
    private let redo = NSButton()
    private let resetCrop = NSButton(title: "Reset Crop", target: nil, action: nil)
    private let copyButton = NSButton(title: "Copy", target: nil, action: nil)
    private let done = NSButton(title: "Done", target: nil, action: nil)

    init(canvas: EditorCanvas) {
        self.canvas = canvas
        super.init(frame: .zero)

        tools.segmentCount = EditorTool.allCases.count
        tools.trackingMode = .selectOne
        tools.segmentStyle = .separated
        for tool in EditorTool.allCases {
            if let image = NSImage(systemSymbolName: tool.symbol, accessibilityDescription: tool.label) {
                tools.setImage(image, forSegment: tool.rawValue)
            } else {
                tools.setLabel(tool.label, forSegment: tool.rawValue)
            }
            tools.setToolTip("\(tool.label) (\(tool.key.uppercased()))", forSegment: tool.rawValue)
            tools.setWidth(34, forSegment: tool.rawValue)
        }
        tools.target = self
        tools.action = #selector(pickTool)

        swatches = AnnotationColor.palette.map { color in
            let swatch = SwatchButton(color: color)
            swatch.target = self
            swatch.action = #selector(pickColor(_:))
            return swatch
        }
        let colors = NSStackView(views: swatches)
        colors.spacing = 4

        sizes.target = self
        sizes.action = #selector(pickSize)
        sizes.toolTip = "Line width and text size"

        icon(undo, "arrow.uturn.backward", "Undo (⌘Z)", #selector(EditorCanvas.undo(_:)))
        icon(redo, "arrow.uturn.forward", "Redo (⇧⌘Z)", #selector(EditorCanvas.redo(_:)))
        resetCrop.bezelStyle = .rounded
        resetCrop.target = canvas
        resetCrop.action = #selector(EditorCanvas.resetCrop(_:))
        resetCrop.toolTip = "Show the whole screenshot again"

        copyButton.bezelStyle = .rounded
        copyButton.target = self
        copyButton.action = #selector(copyPressed)
        copyButton.toolTip = "Copy the annotated picture (⌘C)"
        done.bezelStyle = .rounded
        done.keyEquivalent = "\r"
        done.keyEquivalentModifierMask = [.command]
        done.target = self
        done.action = #selector(donePressed)
        done.toolTip = "Save and close (⌘↩)"

        let spacer = NSView()
        spacer.setContentHuggingPriority(.init(1), for: .horizontal)
        let row = NSStackView(views: [tools, divider(), colors, divider(), sizes, divider(), undo, redo, resetCrop, spacer, copyButton, done])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        let line = NSBox()
        line.boxType = .separator
        line.translatesAutoresizingMaskIntoConstraints = false
        addSubview(line)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            row.centerYAnchor.constraint(equalTo: centerYAnchor),
            line.leadingAnchor.constraint(equalTo: leadingAnchor),
            line.trailingAnchor.constraint(equalTo: trailingAnchor),
            line.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func icon(_ button: NSButton, _ symbol: String, _ tip: String, _ action: Selector) {
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tip)
        button.bezelStyle = .rounded
        button.imagePosition = .imageOnly
        button.toolTip = tip
        button.target = canvas
        button.action = action
    }

    private func divider() -> NSView {
        let box = NSBox()
        box.boxType = .separator
        box.heightAnchor.constraint(equalToConstant: 22).isActive = true
        return box
    }

    /// Shows the canvas's state: the tool, the colour and size, and what undo and redo can do.
    func sync() {
        guard let canvas else { return }
        tools.selectedSegment = canvas.tool.rawValue
        sizes.selectedSegment = canvas.sizeStep
        for swatch in swatches { swatch.isOn = swatch.color == canvas.color }
        undo.isEnabled = canvas.canUndo
        redo.isEnabled = canvas.canRedo
        resetCrop.isHidden = canvas.document.crop == nil
    }

    func flashCopied() {
        copyButton.title = "Copied"
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in self?.copyButton.title = "Copy" }
    }

    @objc private func pickTool() {
        guard let tool = EditorTool(rawValue: tools.selectedSegment) else { return }
        canvas?.tool = tool
        canvas?.window?.makeFirstResponder(canvas)
    }

    @objc private func pickColor(_ sender: SwatchButton) {
        canvas?.color = sender.color
        sync()
    }

    @objc private func pickSize() {
        canvas?.sizeStep = sizes.selectedSegment
        sync()
    }

    @objc private func copyPressed() { onCopy() }
    @objc private func donePressed() { onDone() }
}

/// One colour of the palette, with a ring when it is the chosen one.
final class SwatchButton: NSButton {
    let color: AnnotationColor
    var isOn = false {
        didSet { needsDisplay = true }
    }

    init(color: AnnotationColor) {
        self.color = color
        super.init(frame: CGRect(x: 0, y: 0, width: 22, height: 22))
        title = ""
        isBordered = false
        toolTip = color.hex
        setAccessibilityLabel("Colour \(color.hex)")
        widthAnchor.constraint(equalToConstant: 22).isActive = true
        heightAnchor.constraint(equalToConstant: 22).isActive = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        let dot = NSBezierPath(ovalIn: bounds.insetBy(dx: 4, dy: 4))
        (NSColor(cgColor: color.cgColor) ?? .red).setFill()
        dot.fill()
        NSColor.labelColor.withAlphaComponent(0.35).setStroke()
        dot.lineWidth = 1
        dot.stroke()
        if isOn {
            let ring = NSBezierPath(ovalIn: bounds.insetBy(dx: 1, dy: 1))
            ring.lineWidth = 1.5
            NSColor.controlAccentColor.setStroke()
            ring.stroke()
        }
    }
}
