import AppKit

/// A screenshot that was just taken: what the thumbnail and the editor need of it.
struct Shot {
    let id: String
    let number: Int?
    let ref: String
    /// image.png: what the clipboard and agents get.
    let image: CGImage
    let png: Data

    var name: String { number.map { "Tape \($0)" } ?? "Tape screenshot" }
}

enum ImageClipboard {
    /// Puts a picture on the clipboard as PNG, and as TIFF for apps that only take that.
    static func copy(png: Data, image: CGImage) {
        let item = NSPasteboardItem()
        item.setData(png, forType: .png)
        if let tiff = NSBitmapImageRep(cgImage: image).tiffRepresentation { item.setData(tiff, forType: .tiff) }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([item])
    }
}

/// The thumbnail in the corner of the screen after a screenshot. Click it to edit, drag it into another
/// app as a PNG file, or use its buttons. It leaves by itself after a few seconds unless the mouse is on it,
/// and never takes focus from the app in front.
@MainActor final class CaptureThumbnail {
    var onEdit: (Shot) -> Void = { _ in }
    var onCopyRef: (Shot) -> Void = { _ in }

    private var panel: NSPanel?
    private var timer: Timer?
    private var hovered = false
    private static let lifetime: TimeInterval = 7

    func show(_ shot: Shot, on screen: NSScreen?) {
        dismiss()
        let aspect = Double(shot.image.height) / Double(max(1, shot.image.width))
        let width = 232.0
        let imageHeight = min(168, max(64, width * aspect))
        let bar = 34.0
        let size = CGSize(width: width, height: imageHeight + bar)
        let visible = (screen ?? NSScreen.main)?.visibleFrame ?? .zero
        let frame = CGRect(x: visible.maxX - size.width - 20, y: visible.minY + 20, width: size.width, height: size.height)

        let panel = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .utilityWindow

        let content = ThumbnailView(shot: shot, imageHeight: imageHeight, barHeight: bar)
        content.frame = CGRect(origin: .zero, size: size)
        content.onEdit = { [weak self] in
            self?.dismiss()
            self?.onEdit(shot)
        }
        content.onCopyImage = { [weak self] in
            ImageClipboard.copy(png: shot.png, image: shot.image)
            self?.leaveSoon()
        }
        content.onCopyRef = { [weak self] in
            self?.onCopyRef(shot)
            self?.leaveSoon()
        }
        content.onClose = { [weak self] in self?.dismiss() }
        content.onHover = { [weak self] inside in
            self?.hovered = inside
            if !inside { self?.schedule(Self.lifetime / 2) }
        }
        panel.contentView = content
        panel.orderFrontRegardless()
        self.panel = panel
        schedule(Self.lifetime)
    }

    func dismiss() {
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
        panel = nil
        hovered = false
    }

    private func leaveSoon() { schedule(0.9, evenIfHovered: true) }

    private func schedule(_ seconds: TimeInterval, evenIfHovered: Bool = false) {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if self.hovered, !evenIfHovered { return }
                self.dismiss()
            }
        }
    }
}

private final class ThumbnailView: NSView, NSDraggingSource {
    var onEdit: () -> Void = {}
    var onCopyImage: () -> Void = {}
    var onCopyRef: () -> Void = {}
    var onClose: () -> Void = {}
    var onHover: (Bool) -> Void = { _ in }

    private let shot: Shot
    private let imageRect: CGRect
    private var pressed: CGPoint?
    private var dragging = false
    private let closeButton = NSButton()

    init(shot: Shot, imageHeight: Double, barHeight: Double) {
        self.shot = shot
        imageRect = CGRect(x: 0, y: barHeight, width: 232, height: imageHeight)
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let backdrop = NSVisualEffectView(frame: CGRect(x: 0, y: 0, width: 232, height: imageHeight + barHeight))
        backdrop.material = .hudWindow
        backdrop.blendingMode = .behindWindow
        backdrop.state = .active
        backdrop.appearance = NSAppearance(named: .vibrantDark)
        addSubview(backdrop)

        let picture = NSImageView(frame: imageRect)
        picture.image = NSImage(cgImage: shot.image, size: .zero)
        picture.imageScaling = .scaleProportionallyUpOrDown
        picture.unregisterDraggedTypes()
        addSubview(picture)

        let buttons = NSStackView(views: [
            button("Copy", "Copy the picture", #selector(copyImage)),
            button("Copy Ref", "Copy \(shot.ref) for an agent", #selector(copyRef)),
            button("Edit", "Arrows, text, blur and crop", #selector(edit)),
        ])
        buttons.orientation = .horizontal
        buttons.distribution = .fillEqually
        buttons.spacing = 4
        buttons.frame = CGRect(x: 6, y: 5, width: 220, height: barHeight - 10)
        buttons.appearance = NSAppearance(named: .vibrantDark)
        addSubview(buttons)

        closeButton.frame = CGRect(x: 6, y: imageRect.maxY - 26, width: 20, height: 20)
        closeButton.image = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Dismiss")
        closeButton.isBordered = false
        closeButton.contentTintColor = .white
        closeButton.shadow = {
            let shadow = NSShadow()
            shadow.shadowBlurRadius = 3
            shadow.shadowColor = NSColor.black.withAlphaComponent(0.6)
            return shadow
        }()
        closeButton.target = self
        closeButton.action = #selector(close)
        closeButton.isHidden = true
        addSubview(closeButton)

        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .inVisibleRect], owner: self))
        toolTip = "Click to edit, drag to another app"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func button(_ title: String, _ tip: String, _ action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.bezelStyle = .accessoryBarAction
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        button.toolTip = tip
        return button
    }

    @objc private func copyImage(_ sender: NSButton) {
        sender.title = "Copied"
        onCopyImage()
    }

    @objc private func copyRef(_ sender: NSButton) {
        sender.title = "Copied"
        onCopyRef()
    }

    @objc private func edit() { onEdit() }
    @objc private func close() { onClose() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseEntered(with event: NSEvent) {
        closeButton.isHidden = false
        onHover(true)
    }

    override func mouseExited(with event: NSEvent) {
        closeButton.isHidden = true
        onHover(false)
    }

    // The picture: a click edits, a drag hands the PNG to another app.

    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit is NSImageView ? self : hit
    }

    override func mouseDown(with event: NSEvent) {
        pressed = convert(event.locationInWindow, from: nil)
        dragging = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let pressed, !dragging else { return }
        let point = convert(event.locationInWindow, from: nil)
        guard hypot(point.x - pressed.x, point.y - pressed.y) > 4, let file = writeFile() else { return }
        dragging = true
        let item = NSDraggingItem(pasteboardWriter: file as NSURL)
        item.setDraggingFrame(imageRect, contents: NSImage(cgImage: shot.image, size: imageRect.size))
        beginDraggingSession(with: [item], event: event, source: self)
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        if pressed != nil, !dragging, imageRect.contains(convert(event.locationInWindow, from: nil)) { onEdit() }
    }

    /// The PNG as a file other apps can take, named after the screenshot.
    private func writeFile() -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("TapeScreenshots/\(shot.id)", isDirectory: true)
        let file = folder.appendingPathComponent("\(shot.name).png")
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try shot.png.write(to: file, options: .atomic)
            return file
        } catch {
            NSLog("Tape: could not write \(file.path): \(error.localizedDescription)")
            return nil
        }
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        pressed = nil
        dragging = false
        if operation != [] { onClose() }
    }
}
