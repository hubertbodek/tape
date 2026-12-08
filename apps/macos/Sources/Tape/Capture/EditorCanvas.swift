import AppKit
import Carbon.HIToolbox

enum EditorTool: Int, CaseIterable {
    case select, arrow, rectangle, text, blur, pixelate, crop

    var label: String {
        switch self {
        case .select: "Select"
        case .arrow: "Arrow"
        case .rectangle: "Rectangle"
        case .text: "Text"
        case .blur: "Blur"
        case .pixelate: "Pixelate"
        case .crop: "Crop"
        }
    }

    /// The key that picks the tool.
    var key: String {
        switch self {
        case .select: "v"
        case .arrow: "a"
        case .rectangle: "r"
        case .text: "t"
        case .blur: "b"
        case .pixelate: "p"
        case .crop: "c"
        }
    }

    var symbol: String {
        switch self {
        case .select: "cursorarrow"
        case .arrow: "arrow.up.right"
        case .rectangle: "rectangle"
        case .text: "textformat"
        case .blur: "drop"
        case .pixelate: "checkerboard.rectangle"
        case .crop: "crop"
        }
    }
}

/// The editor's picture: the screenshot with its annotations, drawn by the renderer that makes image.png,
/// and the mouse and keys that change them. All coordinates in the document are pixels of the original.
final class EditorCanvas: NSView, NSTextFieldDelegate, NSMenuItemValidation {
    let original: CGImage
    private(set) var history: EditHistory
    /// Called after anything the toolbar shows may have changed.
    var onChange: () -> Void = {}
    /// Edit › Copy and ⌘C: the annotated picture.
    var onCopy: () -> Void = {}

    var tool: EditorTool = .arrow {
        didSet {
            guard tool != oldValue else { return }
            commitText()
            draft = nil
            if tool != .select { selected = nil }
            needsDisplay = true
            window?.invalidateCursorRects(for: self)
            onChange()
        }
    }

    /// The colour of the next arrow, rectangle or text, and of the selected one.
    var color: AnnotationColor = .red {
        didSet { restyleSelected() }
    }

    /// 0, 1 or 2: thin, medium or thick lines, and small, medium or large text.
    var sizeStep = 1 {
        didSet { restyleSelected() }
    }

    private enum Draft {
        case shape(Annotation)
        case move(index: Int, dx: Double, dy: Double)
        case crop(CGRect)
    }

    private var draft: Draft?
    private var selected: Int?
    private var pressed: CGPoint?
    private var field: NSTextField?
    /// Where the text being typed goes, and which annotation it replaces (nil for a new one).
    private var fieldTarget: (origin: CGPoint, index: Int?)?
    private var patches: [String: AnnotationRenderer.Patch] = [:]

    init(original: CGImage, document: AnnotationDocument) {
        self.original = original
        history = EditHistory(document)
        super.init(frame: .zero)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    var document: AnnotationDocument { history.current }
    private var pixelsPerPoint: Double { document.scale ?? 2 }
    private var strokeWidth: Double { [2.0, 4.0, 7.0][sizeStep] * pixelsPerPoint }
    private var textSize: Double { [14.0, 20.0, 30.0][sizeStep] * pixelsPerPoint }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: tool == .select ? .arrow : tool == .text ? .iBeam : .crosshair)
    }

    // MARK: Layout

    /// The part of the original on show: all of it while cropping, otherwise what image.png keeps.
    private var shown: CGRect {
        tool == .crop ? document.bounds : document.visible.intersection(document.bounds)
    }

    /// Where the picture sits in the view, and how many points one pixel takes. Never larger than on the
    /// screen it was taken from.
    private var layout: (rect: CGRect, zoom: Double) {
        let shown = shown
        let room = bounds.insetBy(dx: 28, dy: 28)
        guard shown.width > 0, shown.height > 0, room.width > 0, room.height > 0 else { return (.zero, 1) }
        let zoom = min(room.width / shown.width, room.height / shown.height, 1 / pixelsPerPoint)
        let size = CGSize(width: shown.width * zoom, height: shown.height * zoom)
        let origin = CGPoint(x: (bounds.midX - size.width / 2).rounded(), y: (bounds.midY - size.height / 2).rounded())
        return (CGRect(origin: origin, size: size), zoom)
    }

    private func pixels(_ point: CGPoint) -> CGPoint {
        let (rect, zoom) = layout
        let shown = shown
        let x = (point.x - rect.minX) / zoom + shown.minX, y = (point.y - rect.minY) / zoom + shown.minY
        return CGPoint(x: min(max(x, shown.minX), shown.maxX).rounded(), y: min(max(y, shown.minY), shown.maxY).rounded())
    }

    private func viewRect(_ pixels: CGRect) -> CGRect {
        let (rect, zoom) = layout
        let shown = shown
        return CGRect(
            x: rect.minX + (pixels.minX - shown.minX) * zoom, y: rect.minY + (pixels.minY - shown.minY) * zoom,
            width: pixels.width * zoom, height: pixels.height * zoom)
    }

    // MARK: Drawing

    /// The document with the change in progress.
    private var displayed: AnnotationDocument {
        var document = document
        switch draft {
        case let .shape(annotation): document.items.append(annotation)
        case let .move(index, dx, dy): document.items[index] = document.items[index].moved(dx: dx, dy: dy)
        case .crop, nil: break
        }
        return document
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.underPageBackgroundColor.setFill()
        bounds.fill()
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let (rect, zoom) = layout
        let shown = shown
        var document = displayed
        // The text being retyped shows in the field, not under it.
        if let index = fieldTarget?.index, document.items.indices.contains(index) { document.items.remove(at: index) }

        context.saveGState()
        context.clip(to: rect)
        context.translateBy(x: rect.minX, y: rect.minY)
        context.scaleBy(x: zoom, y: zoom)
        context.translateBy(x: -shown.minX, y: -shown.minY)
        context.interpolationQuality = .high
        AnnotationRenderer.draw(original: original, document: document, in: context) { [unowned self] in self.patch(for: $0) }
        context.restoreGState()

        NSColor.separatorColor.setStroke()
        NSBezierPath(rect: rect.insetBy(dx: -0.5, dy: -0.5)).stroke()

        if tool == .crop {
            var crop = document.crop
            if case let .crop(drawn) = draft { crop = drawn }
            if let crop {
                let kept = viewRect(crop)
                context.saveGState()
                context.addRect(rect)
                context.addRect(kept)
                context.setFillColor(NSColor.black.withAlphaComponent(0.55).cgColor)
                context.fillPath(using: .evenOdd)
                context.restoreGState()
                NSColor.white.setStroke()
                NSBezierPath(rect: kept.insetBy(dx: -0.5, dy: -0.5)).stroke()
            }
        }

        if let selected, displayed.items.indices.contains(selected), fieldTarget == nil {
            let frame = viewRect(displayed.items[selected].frame(textSize: AnnotationRenderer.textSize)).insetBy(dx: -4, dy: -4)
            let box = NSBezierPath(roundedRect: frame, xRadius: 3, yRadius: 3)
            box.setLineDash([4, 3], count: 2, phase: 0)
            NSColor.controlAccentColor.setStroke()
            box.stroke()
        }
    }

    /// The patch for a hidden area, kept between redraws: it only changes when the area does.
    private func patch(for annotation: Annotation) -> AnnotationRenderer.Patch? {
        let key: String
        switch annotation {
        case let .blur(rect): key = "b\(rect)"
        case let .pixelate(rect): key = "p\(rect)"
        default: return nil
        }
        if let made = patches[key] { return made }
        if patches.count > 256 { patches.removeAll() }
        let made = AnnotationRenderer.patch(for: annotation, original: original, scale: document.scale)
        patches[key] = made
        return made
    }

    // MARK: Mouse

    override func mouseDown(with event: NSEvent) {
        if field != nil {
            commitText()
            return
        }
        window?.makeFirstResponder(self)
        let point = pixels(convert(event.locationInWindow, from: nil))
        pressed = point
        switch tool {
        case .select:
            selected = document.topItem(at: point, slop: 6 / layout.zoom, textSize: AnnotationRenderer.textSize)
            if let selected {
                if event.clickCount == 2, case let .text(origin, _, _, _) = document.items[selected] {
                    pressed = nil
                    beginText(at: origin, replacing: selected)
                } else {
                    draft = .move(index: selected, dx: 0, dy: 0)
                }
            }
        case .text:
            pressed = nil
            beginText(at: point, replacing: nil)
        default:
            break
        }
        needsDisplay = true
        onChange()
    }

    override func mouseDragged(with event: NSEvent) {
        guard let pressed else { return }
        let point = pixels(convert(event.locationInWindow, from: nil))
        let rect = CGRect(x: min(pressed.x, point.x), y: min(pressed.y, point.y), width: abs(point.x - pressed.x), height: abs(point.y - pressed.y))
        switch tool {
        case .select:
            if case let .move(index, _, _) = draft { draft = .move(index: index, dx: point.x - pressed.x, dy: point.y - pressed.y) }
        case .arrow: draft = .shape(.arrow(from: pressed, to: point, color: color, width: strokeWidth))
        case .rectangle: draft = .shape(.rectangle(rect: rect, color: color, width: strokeWidth))
        case .blur: draft = .shape(.blur(rect: rect))
        case .pixelate: draft = .shape(.pixelate(rect: rect))
        case .crop: draft = .crop(rect)
        case .text: break
        }
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard pressed != nil else { return }
        pressed = nil
        // Smaller than this on screen is a slip of the hand, not a shape.
        let least = 4 / layout.zoom
        switch draft {
        case let .shape(annotation):
            let big: Bool
            switch annotation {
            case let .arrow(from, to, _, _): big = hypot(to.x - from.x, to.y - from.y) >= least
            case let .rectangle(rect, _, _), let .blur(rect), let .pixelate(rect): big = rect.width >= least && rect.height >= least
            case .text: big = true
            }
            if big { history.apply { $0.items.append(annotation) } }
        case let .move(index, dx, dy):
            history.apply { $0.items[index] = $0.items[index].moved(dx: dx, dy: dy) }
        case let .crop(rect):
            if rect.width >= least, rect.height >= least { history.apply { $0.crop = rect } }
        case nil:
            break
        }
        draft = nil
        needsDisplay = true
        onChange()
    }

    // MARK: Text

    private func beginText(at origin: CGPoint, replacing index: Int?) {
        var text = "", color = color, size = textSize
        if let index, case let .text(_, oldText, oldColor, oldSize) = document.items[index] { (text, color, size) = (oldText, oldColor, oldSize) }
        let zoom = layout.zoom
        let at = viewRect(CGRect(origin: origin, size: .zero)).origin
        let field = NSTextField(string: text)
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = .systemFont(ofSize: size * zoom, weight: .bold)
        field.textColor = NSColor(cgColor: color.cgColor)
        field.placeholderString = "Text"
        field.cell?.wraps = false
        field.cell?.isScrollable = true
        field.delegate = self
        let height = (field.font.map { $0.ascender - $0.descender + $0.leading } ?? size * zoom) + 4
        // The field's text starts 2 points in from its frame.
        field.frame = CGRect(x: at.x - 2, y: at.y, width: max(120, bounds.maxX - at.x - 8), height: height)
        addSubview(field)
        self.field = field
        fieldTarget = (origin, index)
        window?.makeFirstResponder(field)
        needsDisplay = true
    }

    /// Ends typing and keeps the text. An emptied text annotation is removed.
    func commitText() {
        guard let field, let target = fieldTarget else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        closeField()
        if let index = target.index {
            guard document.items.indices.contains(index), case let .text(origin, _, color, size) = document.items[index] else { return }
            history.apply {
                if text.isEmpty {
                    $0.items.remove(at: index)
                } else {
                    $0.items[index] = .text(origin: origin, text: text, color: color, size: size)
                }
            }
            selected = nil
        } else if !text.isEmpty {
            // Read before the edit: the size comes from the document the edit is changing.
            let annotation = Annotation.text(origin: target.origin, text: text, color: color, size: textSize)
            history.apply { $0.items.append(annotation) }
        }
        needsDisplay = true
        onChange()
    }

    private func closeField() {
        let closing = field
        field = nil
        fieldTarget = nil
        closing?.delegate = nil
        closing?.removeFromSuperview()
        if window?.firstResponder !== self { window?.makeFirstResponder(self) }
        needsDisplay = true
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        commitText()
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.cancelOperation(_:)) else { return false }
        closeField()
        return true
    }

    // MARK: Keys

    override func keyDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let step = modifiers == .shift ? 10.0 : 1.0
        switch Int(event.keyCode) {
        case kVK_Delete, kVK_ForwardDelete: deleteSelected()
        case kVK_Escape:
            if draft != nil || selected != nil {
                draft = nil
                pressed = nil
                selected = nil
                needsDisplay = true
            } else if tool != .select {
                tool = .select
            }
        case kVK_LeftArrow: nudge(dx: -step, dy: 0)
        case kVK_RightArrow: nudge(dx: step, dy: 0)
        case kVK_UpArrow: nudge(dx: 0, dy: -step)
        case kVK_DownArrow: nudge(dx: 0, dy: step)
        default:
            let typed = event.charactersIgnoringModifiers?.lowercased()
            if modifiers.isEmpty, let picked = EditorTool.allCases.first(where: { $0.key == typed }) {
                tool = picked
            } else {
                super.keyDown(with: event)
            }
        }
    }

    private func nudge(dx: Double, dy: Double) {
        guard let selected, document.items.indices.contains(selected) else { return }
        history.apply { $0.items[selected] = $0.items[selected].moved(dx: dx, dy: dy) }
        changed()
    }

    /// A drag points at its annotation by its place in the list, so it ends when the list changes under it.
    private func endDrag() {
        draft = nil
        pressed = nil
    }

    private func deleteSelected() {
        guard let selected, document.items.indices.contains(selected) else { return }
        endDrag()
        history.apply { $0.items.remove(at: selected) }
        self.selected = nil
        changed()
    }

    /// A new colour or size applies to the selected annotation too.
    private func restyleSelected() {
        guard let selected, document.items.indices.contains(selected) else { return }
        let color = color, width = strokeWidth, size = textSize
        history.apply {
            switch $0.items[selected] {
            case let .arrow(from, to, _, _): $0.items[selected] = .arrow(from: from, to: to, color: color, width: width)
            case let .rectangle(rect, _, _): $0.items[selected] = .rectangle(rect: rect, color: color, width: width)
            case let .text(origin, text, _, _): $0.items[selected] = .text(origin: origin, text: text, color: color, size: size)
            case .blur, .pixelate: break
            }
        }
        changed()
    }

    private func changed() {
        needsDisplay = true
        onChange()
    }

    // MARK: Commands

    var canUndo: Bool { history.canUndo }
    var canRedo: Bool { history.canRedo }

    @objc func undo(_ sender: Any?) {
        commitText()
        endDrag()
        history.undo()
        selected = nil
        changed()
    }

    @objc func redo(_ sender: Any?) {
        commitText()
        endDrag()
        history.redo()
        selected = nil
        changed()
    }

    @objc func resetCrop(_ sender: Any?) {
        history.apply { $0.crop = nil }
        changed()
    }

    @objc func delete(_ sender: Any?) { deleteSelected() }
    @objc func copy(_ sender: Any?) { onCopy() }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(undo(_:)): canUndo
        case #selector(redo(_:)): canRedo
        case #selector(delete(_:)): selected != nil
        default: true
        }
    }
}
