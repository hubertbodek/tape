import AppKit
import Carbon.HIToolbox
import XCTest
@testable import Tape

/// Drives the editor's canvas the way the mouse and keyboard do, in a window that is never shown.
@MainActor final class EditorCanvasTests: XCTestCase {
    private var window: NSWindow!
    private var canvas: EditorCanvas!

    /// A 400 × 300 pixel screenshot of a 2x display in a 600 × 400 canvas: it shows at 200 × 150 points,
    /// half a point per pixel, with its top-left corner at (200, 125).
    override func setUp() async throws {
        let context = try XCTUnwrap(CGContext(
            data: nil, width: 400, height: 300, bitsPerComponent: 8, bytesPerRow: 0,
            space: AnnotationRenderer.sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
        let original = try XCTUnwrap(context.makeImage())
        canvas = EditorCanvas(original: original, document: AnnotationDocument(width: 400, height: 300, scale: 2))
        window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = canvas
        window.makeFirstResponder(canvas)
    }

    /// The point in the window over pixel (x, y) of the screenshot.
    private func at(_ x: Double, _ y: Double) -> CGPoint {
        CGPoint(x: 200 + x / 2, y: 400 - (125 + y / 2))
    }

    private func mouse(_ type: NSEvent.EventType, _ point: CGPoint, clicks: Int = 1) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(
            with: type, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
            context: nil, eventNumber: 0, clickCount: clicks, pressure: 1))
    }

    private func drag(from: CGPoint, to: CGPoint) throws {
        canvas.mouseDown(with: try mouse(.leftMouseDown, from))
        canvas.mouseDragged(with: try mouse(.leftMouseDragged, to))
        canvas.mouseUp(with: try mouse(.leftMouseUp, to))
    }

    private func key(_ code: Int, _ characters: String = "", flags: NSEvent.ModifierFlags = []) throws {
        canvas.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber,
            context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: UInt16(code))))
    }

    func testDraggingWithTheArrowToolDrawsAnArrowInPixels() throws {
        canvas.tool = .arrow
        canvas.color = .blue
        try drag(from: at(40, 40), to: at(200, 120))
        XCTAssertEqual(canvas.document.items, [
            .arrow(from: CGPoint(x: 40, y: 40), to: CGPoint(x: 200, y: 120), color: .blue, width: 8),
        ])
    }

    func testEachShapeToolMakesItsAnnotation() throws {
        canvas.tool = .rectangle
        try drag(from: at(100, 100), to: at(20, 30)) // up and to the left
        canvas.tool = .blur
        try drag(from: at(0, 0), to: at(60, 40))
        canvas.tool = .pixelate
        try drag(from: at(300, 200), to: at(380, 260))
        XCTAssertEqual(canvas.document.items, [
            .rectangle(rect: CGRect(x: 20, y: 30, width: 80, height: 70), color: .red, width: 8),
            .blur(rect: CGRect(x: 0, y: 0, width: 60, height: 40)),
            .pixelate(rect: CGRect(x: 300, y: 200, width: 80, height: 60)),
        ])
    }

    func testASlipOfTheHandDrawsNothingAndADragPastTheEdgeStopsThere() throws {
        canvas.tool = .rectangle
        try drag(from: at(100, 100), to: at(102, 102))
        XCTAssertTrue(canvas.document.items.isEmpty)
        try drag(from: at(350, 250), to: CGPoint(x: 590, y: 5))
        XCTAssertEqual(canvas.document.items, [.rectangle(rect: CGRect(x: 350, y: 250, width: 50, height: 50), color: .red, width: 8)])
    }

    func testUndoAndRedo() throws {
        canvas.tool = .arrow
        try drag(from: at(40, 40), to: at(200, 120))
        try drag(from: at(40, 200), to: at(200, 200))
        XCTAssertEqual(canvas.document.items.count, 2)
        canvas.undo(nil)
        XCTAssertEqual(canvas.document.items.count, 1)
        XCTAssertTrue(canvas.canRedo)
        canvas.redo(nil)
        XCTAssertEqual(canvas.document.items.count, 2)
        canvas.undo(nil)
        canvas.undo(nil)
        XCTAssertTrue(canvas.document.isEmpty)
        XCTAssertFalse(canvas.canUndo)
    }

    func testSelectMovesNudgesRestylesAndDeletes() throws {
        canvas.tool = .arrow
        try drag(from: at(40, 40), to: at(200, 40))
        canvas.tool = .select
        try drag(from: at(120, 40), to: at(130, 90)) // by the middle of its line
        XCTAssertEqual(canvas.document.items, [.arrow(from: CGPoint(x: 50, y: 90), to: CGPoint(x: 210, y: 90), color: .red, width: 8)])

        try key(kVK_RightArrow)
        try key(kVK_DownArrow, flags: .shift)
        XCTAssertEqual(canvas.document.items, [.arrow(from: CGPoint(x: 51, y: 100), to: CGPoint(x: 211, y: 100), color: .red, width: 8)])

        canvas.color = .green
        canvas.sizeStep = 2
        XCTAssertEqual(canvas.document.items, [.arrow(from: CGPoint(x: 51, y: 100), to: CGPoint(x: 211, y: 100), color: .green, width: 14)])

        try key(kVK_Delete)
        XCTAssertTrue(canvas.document.items.isEmpty)
        canvas.undo(nil)
        XCTAssertEqual(canvas.document.items.count, 1, "deleting is one step back")
    }

    func testDeletingOrUndoingInTheMiddleOfADragEndsTheDrag() throws {
        canvas.tool = .arrow
        try drag(from: at(40, 40), to: at(200, 40))
        canvas.tool = .select
        // Delete while the arrow is being dragged: the drag pointed at an annotation that is gone.
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(120, 40)))
        canvas.mouseDragged(with: try mouse(.leftMouseDragged, at(130, 90)))
        try key(kVK_Delete)
        canvas.mouseUp(with: try mouse(.leftMouseUp, at(130, 90)))
        XCTAssertTrue(canvas.document.items.isEmpty)

        // ⌘Z in the middle of a drag takes the arrow away the same way.
        canvas.undo(nil)
        XCTAssertEqual(canvas.document.items.count, 1)
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(120, 40)))
        canvas.mouseDragged(with: try mouse(.leftMouseDragged, at(130, 90)))
        canvas.undo(nil)
        canvas.mouseUp(with: try mouse(.leftMouseUp, at(130, 90)))
        XCTAssertTrue(canvas.document.items.isEmpty)
        canvas.redo(nil)
        XCTAssertEqual(canvas.document.items, [.arrow(from: CGPoint(x: 40, y: 40), to: CGPoint(x: 200, y: 40), color: .red, width: 8)])
    }

    func testCropKeepsThePartDraggedAndCanBeReset() throws {
        canvas.tool = .crop
        try drag(from: at(100, 50), to: at(300, 250))
        XCTAssertEqual(canvas.document.crop, CGRect(x: 100, y: 50, width: 200, height: 200))
        canvas.resetCrop(nil)
        XCTAssertNil(canvas.document.crop)
        canvas.undo(nil)
        XCTAssertEqual(canvas.document.crop, CGRect(x: 100, y: 50, width: 200, height: 200))
    }

    func testAfterACropTheCanvasShowsOnlyWhatIsKept() throws {
        canvas.tool = .crop
        try drag(from: at(100, 50), to: at(300, 250))
        canvas.tool = .rectangle
        // The 200 × 200 pixels kept now show at 100 × 100 points in the middle: their corner is at (250, 150).
        let corner = CGPoint(x: 250, y: 400 - 150)
        try drag(from: corner, to: CGPoint(x: corner.x + 20, y: corner.y - 10))
        XCTAssertEqual(canvas.document.items, [.rectangle(rect: CGRect(x: 100, y: 50, width: 40, height: 20), color: .red, width: 8)])
    }

    func testTypingTextAddsItAndRetypingReplacesIt() throws {
        canvas.tool = .text
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(60, 80)))
        let field = try XCTUnwrap(canvas.subviews.compactMap { $0 as? NSTextField }.first, "a click with the text tool opens a field")
        field.stringValue = "  broken here "
        canvas.commitText()
        XCTAssertEqual(canvas.document.items, [.text(origin: CGPoint(x: 60, y: 80), text: "broken here", color: .red, size: 40)])
        XCTAssertTrue(canvas.subviews.isEmpty)

        // A double click with the select tool opens it again.
        canvas.tool = .select
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(70, 90), clicks: 2))
        let again = try XCTUnwrap(canvas.subviews.compactMap { $0 as? NSTextField }.first)
        XCTAssertEqual(again.stringValue, "broken here")
        again.stringValue = "fixed"
        canvas.commitText()
        XCTAssertEqual(canvas.document.items, [.text(origin: CGPoint(x: 60, y: 80), text: "fixed", color: .red, size: 40)])

        // Emptied, it goes away; empty new text adds nothing.
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(70, 90), clicks: 2))
        try XCTUnwrap(canvas.subviews.compactMap { $0 as? NSTextField }.first).stringValue = ""
        canvas.commitText()
        XCTAssertTrue(canvas.document.items.isEmpty)
        canvas.tool = .text
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(60, 80)))
        canvas.commitText()
        XCTAssertTrue(canvas.document.items.isEmpty)
    }

    func testLettersPickToolsAndEscapeGoesBackToSelect() throws {
        for tool in EditorTool.allCases {
            try key(0, tool.key)
            XCTAssertEqual(canvas.tool, tool)
        }
        try key(kVK_Escape)
        XCTAssertEqual(canvas.tool, .select)
    }

    func testTheToolbarFollowsTheCanvas() throws {
        let toolbar = EditorToolbar(canvas: canvas)
        canvas.onChange = { toolbar.sync() }
        toolbar.sync()
        let tools = try XCTUnwrap(find(NSSegmentedControl.self, in: toolbar) { $0.segmentCount == EditorTool.allCases.count })
        let undo = try XCTUnwrap(find(NSButton.self, in: toolbar) { $0.toolTip?.hasPrefix("Undo") == true })
        let reset = try XCTUnwrap(find(NSButton.self, in: toolbar) { $0.title == "Reset Crop" })
        XCTAssertEqual(tools.selectedSegment, EditorTool.arrow.rawValue)
        XCTAssertFalse(undo.isEnabled)
        XCTAssertTrue(reset.isHidden)

        canvas.tool = .crop
        try drag(from: at(100, 50), to: at(300, 250))
        XCTAssertEqual(tools.selectedSegment, EditorTool.crop.rawValue)
        XCTAssertTrue(undo.isEnabled)
        XCTAssertFalse(reset.isHidden)
    }

    /// The canvas draws the same picture the renderer flattens. With TAPE_EDITOR_SNAPSHOT set to a path,
    /// the canvas as drawn is written there as a PNG, for a pull request.
    func testTheCanvasDrawsTheAnnotations() throws {
        canvas.tool = .arrow
        try drag(from: at(40, 150), to: at(360, 150))
        canvas.tool = .pixelate
        try drag(from: at(40, 200), to: at(200, 280))
        canvas.tool = .text
        canvas.mouseDown(with: try mouse(.leftMouseDown, at(40, 30)))
        try XCTUnwrap(canvas.subviews.compactMap { $0 as? NSTextField }.first).stringValue = "Fails with 422"
        canvas.commitText()
        canvas.tool = .select

        let rep = try XCTUnwrap(canvas.bitmapImageRepForCachingDisplay(in: canvas.bounds))
        canvas.cacheDisplay(in: canvas.bounds, to: rep)
        // The shaft of the arrow, at pixel (100, 150) of the screenshot: (250, 200) in the view.
        let scale = Double(rep.pixelsWide) / canvas.bounds.width
        let colour = try XCTUnwrap(rep.colorAt(x: Int(250 * scale), y: Int(200 * scale))?.usingColorSpace(.sRGB))
        XCTAssertGreaterThan(colour.redComponent, 0.9)
        XCTAssertLessThan(colour.greenComponent, 0.4)

        if let path = ProcessInfo.processInfo.environment["TAPE_EDITOR_SNAPSHOT"] {
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
        }
    }

    private func find<T: NSView>(_ type: T.Type, in view: NSView, where matches: (T) -> Bool) -> T? {
        if let hit = view as? T, matches(hit) { return hit }
        for sub in view.subviews {
            if let hit = find(type, in: sub, where: matches) { return hit }
        }
        return nil
    }
}

final class CaptureControllerTests: XCTestCase {
    func testAnAppIsNamedAfterItsOutermostBundle() {
        XCTAssertEqual(CaptureController.appName(path: "/Applications/Google Chrome.app"), "Google Chrome")
        XCTAssertEqual(
            CaptureController.appName(path: "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper"),
            "Google Chrome", "the daemon names a browser by the first .app in its executable's path")
        XCTAssertEqual(CaptureController.appName(path: "/Users/me/Applications/Helium.app/Contents/MacOS/Helium"), "Helium")
        XCTAssertNil(CaptureController.appName(path: "/usr/bin/curl"))
        XCTAssertNil(CaptureController.appName(path: "/tmp/.app/x"))
    }

    func testAnAppThatIsNoBundleGoesByItsProcessName() {
        // Without a name the daemon would ask every browser for its context, for a picture of another app.
        XCTAssertEqual(CaptureController.appName(path: "/opt/homebrew/bin/python3", process: "Python"), "Python")
        XCTAssertEqual(CaptureController.appName(path: nil, process: "java"), "java")
        XCTAssertEqual(CaptureController.appName(path: "/Applications/Google Chrome.app", process: "Chrome"), "Google Chrome")
        XCTAssertNil(CaptureController.appName(path: "/usr/bin/curl", process: nil))
        XCTAssertNil(CaptureController.appName(path: nil, process: ""))
    }
}
