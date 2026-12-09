import Carbon.HIToolbox
import CoreGraphics
import XCTest
@testable import Tape

final class AnnotationDocumentTests: XCTestCase {
    /// annotations.json as the daemon stores it (AnnotationsFile in apps/daemon/src/core/types.ts).
    private let stored = """
    {"version":1,"width":800,"height":600,"scale":2,"crop":{"x":10,"y":20,"width":300,"height":200},"items":[
      {"type":"arrow","from":{"x":1,"y":2},"to":{"x":30,"y":40},"color":"#ff3b30","width":6},
      {"type":"rectangle","rect":{"x":5,"y":6,"width":70,"height":80},"color":"#0a84ff","width":4},
      {"type":"text","origin":{"x":9,"y":10},"text":"here","color":"#111111","size":32},
      {"type":"blur","rect":{"x":0,"y":0,"width":50,"height":20}},
      {"type":"pixelate","rect":{"x":60,"y":0,"width":50,"height":20}}
    ]}
    """

    private var document: AnnotationDocument {
        AnnotationDocument(
            width: 800, height: 600, scale: 2, crop: CGRect(x: 10, y: 20, width: 300, height: 200),
            items: [
                .arrow(from: CGPoint(x: 1, y: 2), to: CGPoint(x: 30, y: 40), color: .red, width: 6),
                .rectangle(rect: CGRect(x: 5, y: 6, width: 70, height: 80), color: .blue, width: 4),
                .text(origin: CGPoint(x: 9, y: 10), text: "here", color: .black, size: 32),
                .blur(rect: CGRect(x: 0, y: 0, width: 50, height: 20)),
                .pixelate(rect: CGRect(x: 60, y: 0, width: 50, height: 20)),
            ])
    }

    func testReadsTheDaemonsFormat() throws {
        XCTAssertEqual(try JSONDecoder().decode(AnnotationDocument.self, from: Data(stored.utf8)), document)
    }

    func testWritesTheDaemonsFormat() throws {
        let written = try JSONSerialization.jsonObject(with: JSONEncoder().encode(document)) as? NSDictionary
        let expected = try JSONSerialization.jsonObject(with: Data(stored.utf8)) as? NSDictionary
        XCTAssertEqual(written, expected)
    }

    func testNoCropIsAnExplicitNull() throws {
        let json = String(decoding: try JSONEncoder().encode(AnnotationDocument(width: 4, height: 3)), as: UTF8.self)
        XCTAssertTrue(json.contains("\"crop\":null"), json)
        XCTAssertFalse(json.contains("scale"), json)
        XCTAssertEqual(try JSONDecoder().decode(AnnotationDocument.self, from: Data(json.utf8)), AnnotationDocument(width: 4, height: 3))
    }

    func testRefusesANewerVersionAndABadColour() {
        let newer = #"{"version":2,"width":4,"height":3,"crop":null,"items":[]}"#
        XCTAssertThrowsError(try JSONDecoder().decode(AnnotationDocument.self, from: Data(newer.utf8)))
        let colour = #"{"version":1,"width":4,"height":3,"crop":null,"items":[{"type":"rectangle","rect":{"x":0,"y":0,"width":1,"height":1},"color":"red","width":2}]}"#
        XCTAssertThrowsError(try JSONDecoder().decode(AnnotationDocument.self, from: Data(colour.utf8)))
    }

    func testVisibleIsTheCropOrEverything() {
        XCTAssertEqual(document.visible, CGRect(x: 10, y: 20, width: 300, height: 200))
        XCTAssertEqual(AnnotationDocument(width: 8, height: 6).visible, CGRect(x: 0, y: 0, width: 8, height: 6))
        XCTAssertTrue(AnnotationDocument(width: 8, height: 6).isEmpty)
        XCTAssertFalse(document.isEmpty)
    }

    // MARK: Picking and moving

    private func size(_ text: String, _ size: Double) -> CGSize { CGSize(width: Double(text.count) * size / 2, height: size) }

    func testAClickPicksTheLineOfAnArrowAndTheBorderOfARectangle() {
        let arrow = Annotation.arrow(from: CGPoint(x: 0, y: 0), to: CGPoint(x: 100, y: 0), color: .red, width: 4)
        XCTAssertTrue(arrow.hit(CGPoint(x: 50, y: 3), slop: 6, textSize: size))
        XCTAssertFalse(arrow.hit(CGPoint(x: 50, y: 20), slop: 6, textSize: size))
        XCTAssertFalse(arrow.hit(CGPoint(x: 120, y: 0), slop: 6, textSize: size))

        let box = Annotation.rectangle(rect: CGRect(x: 0, y: 0, width: 100, height: 100), color: .red, width: 4)
        XCTAssertTrue(box.hit(CGPoint(x: 2, y: 50), slop: 6, textSize: size))
        XCTAssertFalse(box.hit(CGPoint(x: 50, y: 50), slop: 6, textSize: size), "the inside of a rectangle is not the rectangle")

        let text = Annotation.text(origin: CGPoint(x: 10, y: 10), text: "abcd", color: .red, size: 20)
        XCTAssertTrue(text.hit(CGPoint(x: 30, y: 20), slop: 2, textSize: size))
        XCTAssertFalse(text.hit(CGPoint(x: 80, y: 20), slop: 2, textSize: size))
    }

    func testAShapeOverAHiddenAreaIsPickedFirst() {
        let doc = AnnotationDocument(width: 200, height: 200, items: [
            .arrow(from: CGPoint(x: 0, y: 50), to: CGPoint(x: 200, y: 50), color: .red, width: 4),
            .blur(rect: CGRect(x: 0, y: 0, width: 200, height: 200)),
        ])
        XCTAssertEqual(doc.topItem(at: CGPoint(x: 100, y: 50), slop: 4, textSize: size), 0)
        XCTAssertEqual(doc.topItem(at: CGPoint(x: 100, y: 150), slop: 4, textSize: size), 1)
        XCTAssertNil(AnnotationDocument(width: 9, height: 9).topItem(at: .zero, slop: 4, textSize: size))
    }

    func testMoving() {
        XCTAssertEqual(
            Annotation.arrow(from: CGPoint(x: 1, y: 2), to: CGPoint(x: 3, y: 4), color: .red, width: 2).moved(dx: 10, dy: -1),
            .arrow(from: CGPoint(x: 11, y: 1), to: CGPoint(x: 13, y: 3), color: .red, width: 2))
        XCTAssertEqual(Annotation.blur(rect: CGRect(x: 1, y: 2, width: 3, height: 4)).moved(dx: 5, dy: 5), .blur(rect: CGRect(x: 6, y: 7, width: 3, height: 4)))
    }

    // MARK: Undo and redo

    func testUndoAndRedo() {
        var history = EditHistory(AnnotationDocument(width: 100, height: 100))
        XCTAssertFalse(history.canUndo)
        history.apply { $0.items.append(.blur(rect: CGRect(x: 0, y: 0, width: 10, height: 10))) }
        history.apply { $0.crop = CGRect(x: 0, y: 0, width: 50, height: 50) }
        XCTAssertEqual(history.current.items.count, 1)
        XCTAssertNotNil(history.current.crop)

        history.undo()
        XCTAssertNil(history.current.crop)
        XCTAssertTrue(history.canRedo)
        history.undo()
        XCTAssertTrue(history.current.isEmpty)
        XCTAssertFalse(history.canUndo)
        history.undo() // nothing left: stays put
        XCTAssertTrue(history.current.isEmpty)

        history.redo()
        history.redo()
        XCTAssertNotNil(history.current.crop)
        XCTAssertFalse(history.canRedo)
    }

    func testANewEditDropsWhatCouldBeRedoneAndANoOpIsNoStep() {
        var history = EditHistory(AnnotationDocument(width: 100, height: 100))
        history.apply { $0.items.append(.blur(rect: CGRect(x: 0, y: 0, width: 10, height: 10))) }
        history.undo()
        history.apply { $0.items.append(.pixelate(rect: CGRect(x: 0, y: 0, width: 10, height: 10))) }
        XCTAssertFalse(history.canRedo)
        history.apply { _ in }
        history.undo()
        XCTAssertTrue(history.current.isEmpty, "the no-op added no step, so one undo empties the document")
    }
}

final class AnnotationRendererTests: XCTestCase {
    /// A picture where every pixel differs from its neighbours: black and white in a 1-pixel checkerboard,
    /// with a red block in the middle. Any original pixel that survives a redaction is pure black or white.
    private func checkerboard(width: Int = 240, height: Int = 160) -> CGImage {
        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        for y in 0 ..< height {
            for x in 0 ..< width {
                let value: UInt8 = (x + y) % 2 == 0 ? 0 : 255
                let i = (y * width + x) * 4
                pixels[i] = value
                pixels[i + 1] = value
                pixels[i + 2] = value
            }
        }
        return image(pixels, width: width, height: height)
    }

    private func solid(width: Int, height: Int, _ rgb: (UInt8, UInt8, UInt8)) -> CGImage {
        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        for i in 0 ..< width * height {
            pixels[i * 4] = rgb.0
            pixels[i * 4 + 1] = rgb.1
            pixels[i * 4 + 2] = rgb.2
        }
        return image(pixels, width: width, height: height)
    }

    private func image(_ pixels: [UInt8], width: Int, height: Int) -> CGImage {
        let provider = CGDataProvider(data: Data(pixels) as CFData)!
        return CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: AnnotationRenderer.sRGB,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue), provider: provider, decode: nil,
            shouldInterpolate: false, intent: .defaultIntent)!
    }

    /// RGBA of the pixel at (x, y), counted from the top-left corner.
    private func pixels(_ image: CGImage) -> (Int, Int) -> [UInt8] {
        let width = image.width, height = image.height
        var buffer = [UInt8](repeating: 0, count: width * height * 4)
        buffer.withUnsafeMutableBytes { raw in
            let context = CGContext(
                data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: AnnotationRenderer.sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        return { x, y in Array(buffer[(y * width + x) * 4 ..< (y * width + x) * 4 + 4]) }
    }

    private func isOriginal(_ p: [UInt8]) -> Bool { p[0] == p[1] && p[1] == p[2] && (p[0] < 16 || p[0] > 239) }

    func testWithoutAnnotationsTheFlattenedPictureIsTheOriginal() throws {
        let original = checkerboard(width: 31, height: 17)
        let flat = try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: AnnotationDocument(width: 31, height: 17)))
        XCTAssertEqual(flat.width, 31)
        XCTAssertEqual(flat.height, 17)
        let before = pixels(original), after = pixels(flat)
        for (x, y) in [(0, 0), (30, 0), (0, 16), (30, 16), (7, 9), (8, 9)] {
            XCTAssertEqual(after(x, y), before(x, y), "pixel \(x),\(y)")
        }
    }

    func testPixelateLeavesNoOriginalPixelInItsArea() throws {
        let original = checkerboard()
        let area = CGRect(x: 40, y: 30, width: 96, height: 48)
        let document = AnnotationDocument(width: 240, height: 160, scale: 1, items: [.pixelate(rect: area)])
        let flat = pixels(try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document)))

        for y in 30 ..< 78 {
            for x in 40 ..< 136 where isOriginal(flat(x, y)) {
                return XCTFail("pixel \(x),\(y) is still the original's: \(flat(x, y))")
            }
        }
        // One 12-pixel block is one colour.
        XCTAssertEqual(flat(40, 30), flat(51, 41))
        // Outside the area nothing changed, right up to its edge.
        XCTAssertTrue(isOriginal(flat(39, 30)))
        XCTAssertTrue(isOriginal(flat(136, 77)))
        XCTAssertTrue(isOriginal(flat(40, 29)))
        XCTAssertTrue(isOriginal(flat(40, 78)))
    }

    func testBlurLeavesNoOriginalPixelInItsArea() throws {
        let original = checkerboard()
        let document = AnnotationDocument(width: 240, height: 160, scale: 2, items: [.blur(rect: CGRect(x: 10.4, y: 10.6, width: 99.2, height: 60))])
        let flat = pixels(try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document)))
        // The area grows to whole pixels: 10…110 × 10…71.
        for y in 10 ..< 71 {
            for x in 10 ..< 110 where isOriginal(flat(x, y)) {
                return XCTFail("pixel \(x),\(y) is still the original's: \(flat(x, y))")
            }
        }
        XCTAssertTrue(isOriginal(flat(9, 10)))
        XCTAssertTrue(isOriginal(flat(110, 10)))
    }

    func testARedactionCoversTransparentPixelsToo() throws {
        // A see-through original with one opaque black pixel: blending the patch over it would let it show.
        var raw = [UInt8](repeating: 0, count: 40 * 40 * 4)
        let i = (20 * 40 + 20) * 4
        raw[i + 3] = 255
        let original = image(raw, width: 40, height: 40)
        let document = AnnotationDocument(width: 40, height: 40, scale: 1, items: [.pixelate(rect: CGRect(x: 0, y: 0, width: 40, height: 40))])
        let flat = pixels(try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document)))
        XCTAssertLessThan(flat(20, 20)[3], 32, "the opaque pixel is averaged away, not kept under the patch")
    }

    func testARedactionReachingOutsideThePictureIsCutToIt() throws {
        let original = checkerboard(width: 60, height: 40)
        let document = AnnotationDocument(width: 60, height: 40, scale: 1, items: [.pixelate(rect: CGRect(x: 40, y: 20, width: 500, height: 500))])
        let patch = try XCTUnwrap(AnnotationRenderer.patch(for: document.items[0], original: original, scale: 1))
        XCTAssertEqual(patch.rect, CGRect(x: 40, y: 20, width: 20, height: 20))
        XCTAssertNil(AnnotationRenderer.patch(for: .blur(rect: CGRect(x: 100, y: 100, width: 5, height: 5)), original: original, scale: 1))
        XCTAssertNotNil(AnnotationRenderer.flatten(original: original, document: document))
    }

    func testCropCutsTheFlattenedPictureAndKeepsAnnotationsInPlace() throws {
        let original = solid(width: 200, height: 100, (255, 255, 255))
        let document = AnnotationDocument(
            width: 200, height: 100, crop: CGRect(x: 100, y: 40, width: 60, height: 30),
            items: [.rectangle(rect: CGRect(x: 110, y: 50, width: 20, height: 10), color: .red, width: 4)])
        let flat = try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document))
        XCTAssertEqual(flat.width, 60)
        XCTAssertEqual(flat.height, 30)
        let at = pixels(flat)
        // The rectangle's top-left corner sits 10 pixels into the crop.
        XCTAssertEqual(at(10, 10), [255, 59, 48, 255])
        XCTAssertEqual(at(2, 2), [255, 255, 255, 255])
        XCTAssertEqual(at(20, 15), [255, 255, 255, 255], "a rectangle is an outline")
    }

    func testAnArrowIsDrawnFromItsStartToItsTip() throws {
        let original = solid(width: 200, height: 100, (255, 255, 255))
        let document = AnnotationDocument(width: 200, height: 100, items: [
            .arrow(from: CGPoint(x: 20, y: 50), to: CGPoint(x: 180, y: 50), color: .blue, width: 6),
        ])
        let at = pixels(try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document)))
        XCTAssertEqual(at(60, 50), [10, 132, 255, 255], "the shaft")
        XCTAssertEqual(at(60, 60), [255, 255, 255, 255])
        XCTAssertEqual(at(160, 56), [10, 132, 255, 255], "the head is wider than the shaft")
        XCTAssertEqual(at(60, 56), [255, 255, 255, 255])
        XCTAssertEqual(at(190, 50), [255, 255, 255, 255], "nothing past the tip")
    }

    func testTextIsDrawnDownwardFromItsOrigin() throws {
        let original = solid(width: 300, height: 120, (255, 255, 255))
        let document = AnnotationDocument(width: 300, height: 120, items: [
            .text(origin: CGPoint(x: 20, y: 30), text: "████", color: .red, size: 40),
        ])
        let at = pixels(try XCTUnwrap(AnnotationRenderer.flatten(original: original, document: document)))
        let size = AnnotationRenderer.textSize("████", size: 40)
        XCTAssertGreaterThan(size.width, 60)
        XCTAssertEqual(at(Int(20 + size.width / 2), Int(30 + size.height / 2)), [255, 59, 48, 255], "ink in the middle of the text's box")
        XCTAssertEqual(at(Int(20 + size.width / 2), 10), [255, 255, 255, 255], "nothing above the origin")
        XCTAssertEqual(AnnotationRenderer.textSize("a\nb", size: 40).height, size.height * 2)
    }

    func testThePNGKeepsItsPixelsAndItsSize() throws {
        let original = checkerboard(width: 20, height: 10)
        let data = try XCTUnwrap(PNG.encode(original, scale: 2))
        XCTAssertEqual(Array(data.prefix(4)), [0x89, 0x50, 0x4e, 0x47])
        let back = try XCTUnwrap(PNG.decode(data))
        XCTAssertEqual(back.width, 20)
        XCTAssertEqual(back.height, 10)
        XCTAssertEqual(pixels(back)(3, 4), pixels(original)(3, 4))
        XCTAssertNil(PNG.decode(Data("not a picture".utf8)))
    }

    func testTheStrengthOfARedactionFollowsTheDisplaysScale() {
        XCTAssertEqual(AnnotationRenderer.blockSize(scale: 1), 12)
        XCTAssertEqual(AnnotationRenderer.blockSize(scale: 2), 24)
        XCTAssertEqual(AnnotationRenderer.blockSize(scale: nil), 24, "unknown scale: the stronger one")
        XCTAssertEqual(AnnotationRenderer.blurStep(scale: 2), 20)
    }
}

final class SelectionGeometryTests: XCTestCase {
    func testADragInAnyDirectionSpansTheSameRect() {
        let bounds = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let down = SelectionGeometry.rect(from: CGPoint(x: 10, y: 20), to: CGPoint(x: 110, y: 70), in: bounds)
        let up = SelectionGeometry.rect(from: CGPoint(x: 110, y: 70), to: CGPoint(x: 10, y: 20), in: bounds)
        XCTAssertEqual(down, CGRect(x: 10, y: 20, width: 100, height: 50))
        XCTAssertEqual(up, down)
    }

    func testADragPastTheScreenStopsAtItsEdge() {
        // A second display to the left of the primary one has negative x.
        let bounds = CGRect(x: -1440, y: 0, width: 1440, height: 900)
        let rect = SelectionGeometry.rect(from: CGPoint(x: -100, y: 850), to: CGPoint(x: 300, y: 1200), in: bounds)
        XCTAssertEqual(rect, CGRect(x: -100, y: 850, width: 100, height: 50))
    }

    func testSnapsToWholePixelsOfTheDisplay() {
        let rect = SelectionGeometry.snapped(CGRect(x: 10.3, y: 20.26, width: 100.4, height: 50.1), scale: 2)
        XCTAssertEqual(rect, CGRect(x: 10.5, y: 20.5, width: 100, height: 50))
        XCTAssertEqual(SelectionGeometry.snapped(CGRect(x: 10.3, y: 20.6, width: 100.4, height: 50.1), scale: 1), CGRect(x: 10, y: 21, width: 101, height: 50))
    }

    func testNativeResolutionOnEveryDisplay() {
        let rect = CGRect(x: 0, y: 0, width: 300, height: 200)
        XCTAssertTrue(SelectionGeometry.pixelSize(rect, scale: 2) == (600, 400))
        XCTAssertTrue(SelectionGeometry.pixelSize(rect, scale: 1) == (300, 200))
        XCTAssertTrue(SelectionGeometry.pixelSize(CGRect(x: 0, y: 0, width: 0.2, height: 0.2), scale: 1) == (1, 1))
    }

    func testAScreenRectBecomesADisplayRectWithYDownward() {
        // A display above the primary one: AppKit y starts at the primary's height.
        let screen = CGRect(x: 0, y: 900, width: 1920, height: 1080)
        let selection = CGRect(x: 100, y: 1880, width: 300, height: 50) // 50 pt below the display's top edge
        XCTAssertEqual(SelectionGeometry.displayRect(selection, screenFrame: screen), CGRect(x: 100, y: 50, width: 300, height: 50))
        // A display to the left.
        let left = CGRect(x: -1440, y: 0, width: 1440, height: 900)
        XCTAssertEqual(
            SelectionGeometry.displayRect(CGRect(x: -1440, y: 0, width: 10, height: 10), screenFrame: left),
            CGRect(x: 0, y: 890, width: 10, height: 10))
    }

    func testQuartzAndAppKitCoordinatesFlipAroundThePrimaryDisplay() {
        let quartz = CGRect(x: 50, y: 100, width: 400, height: 300)
        let appKit = SelectionGeometry.flipped(quartz, primaryHeight: 900)
        XCTAssertEqual(appKit, CGRect(x: 50, y: 500, width: 400, height: 300))
        XCTAssertEqual(SelectionGeometry.flipped(appKit, primaryHeight: 900), quartz)
        XCTAssertEqual(SelectionGeometry.flipped(CGPoint(x: 5, y: 10), primaryHeight: 900), CGPoint(x: 5, y: 890))
    }

    func testMovingASelectionKeepsItOnTheScreen() {
        let bounds = CGRect(x: 0, y: 0, width: 500, height: 400)
        let rect = CGRect(x: 400, y: 10, width: 80, height: 50)
        XCTAssertEqual(SelectionGeometry.moved(rect, dx: 100, dy: -100, in: bounds), CGRect(x: 420, y: 0, width: 80, height: 50))
        XCTAssertEqual(SelectionGeometry.moved(rect, dx: -5, dy: 5, in: bounds), CGRect(x: 395, y: 15, width: 80, height: 50))
    }

    // MARK: Windows

    private func window(_ id: UInt32, _ frame: CGRect, layer: Int = 0, alpha: Double = 1) -> WindowCandidate {
        WindowCandidate(id: id, frame: frame, layer: layer, alpha: alpha, ownerPID: 1)
    }

    func testAClickPicksTheFrontmostWindowUnderIt() {
        let windows = [
            window(1, CGRect(x: 100, y: 100, width: 400, height: 300)),
            window(2, CGRect(x: 0, y: 0, width: 1000, height: 800)),
        ]
        XCTAssertEqual(WindowPicker.pick(at: CGPoint(x: 200, y: 200), from: windows)?.id, 1)
        XCTAssertEqual(WindowPicker.pick(at: CGPoint(x: 50, y: 50), from: windows)?.id, 2)
        XCTAssertNil(WindowPicker.pick(at: CGPoint(x: 2000, y: 50), from: windows))
    }

    func testOverlaysMenusAndInvisibleWindowsAreNotPicked() {
        let full = CGRect(x: 0, y: 0, width: 1000, height: 800)
        let windows = [
            window(1, full, layer: 2147483630), // Tape's own overlay
            window(2, full, layer: 24), // the menu bar's layer
            window(3, full, alpha: 0),
            window(4, CGRect(x: 0, y: 0, width: 1000, height: 10)), // a sliver
            window(5, full),
        ]
        XCTAssertEqual(WindowPicker.pick(at: CGPoint(x: 5, y: 5), from: windows)?.id, 5)
    }
}

final class KeyComboTests: XCTestCase {
    func testDisplaysModifiersInMenuOrder() {
        XCTAssertEqual(KeyCombo.defaultCapture.display, "⌃⌥⌘S")
        XCTAssertEqual(KeyCombo(keyCode: kVK_ANSI_4, modifiers: cmdKey | shiftKey | optionKey | controlKey, key: "4").display, "⌃⌥⇧⌘4")
        XCTAssertEqual(KeyCombo(keyCode: kVK_F5, modifiers: cmdKey, key: "F5").display, "⌘F5")
    }

    func testAKeyPressBecomesACombo() {
        let combo = KeyCombo(keyCode: kVK_ANSI_X, flags: [.command, .shift, .capsLock, .function], characters: "x")
        XCTAssertEqual(combo, KeyCombo(keyCode: kVK_ANSI_X, modifiers: cmdKey | shiftKey, key: "X"))
        XCTAssertEqual(KeyCombo(keyCode: kVK_Space, flags: [.control], characters: " ")?.key, "Space")
        XCTAssertEqual(KeyCombo(keyCode: kVK_F12, flags: [.command], characters: "\u{f70f}")?.key, "F12")
        XCTAssertNil(KeyCombo(keyCode: kVK_Escape, flags: [.command], characters: "\u{1b}"), "Escape cancels recording a shortcut")
        XCTAssertNil(KeyCombo(keyCode: kVK_Home, flags: [.command], characters: "\u{f729}"), "a key without a name here")
    }

    func testRefusesShortcutsThatCannotWork() {
        XCTAssertNil(KeyCombo.defaultCapture.problem)
        XCTAssertNotNil(KeyCombo(keyCode: kVK_ANSI_S, modifiers: 0, key: "S").problem, "a bare key would swallow typing")
        XCTAssertNotNil(KeyCombo(keyCode: kVK_ANSI_S, modifiers: shiftKey, key: "S").problem)
        XCTAssertNotNil(KeyCombo.record.problem, "taken by recording")
        XCTAssertNotNil(KeyCombo(keyCode: kVK_ANSI_4, modifiers: cmdKey | shiftKey, key: "4").problem, "macOS's own")
        XCTAssertNotNil(KeyCombo(keyCode: kVK_ANSI_4, modifiers: cmdKey | shiftKey | controlKey, key: "4").problem, "macOS's own, to the clipboard")
        XCTAssertNil(KeyCombo(keyCode: kVK_ANSI_4, modifiers: cmdKey | optionKey, key: "4").problem)
    }

    func testTheChosenShortcutIsStoredAndTheDefaultIsNot() throws {
        let name = "tape-test-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertEqual(KeyCombo.capture(in: defaults), .defaultCapture)

        let chosen = KeyCombo(keyCode: kVK_ANSI_X, modifiers: cmdKey | shiftKey, key: "X")
        KeyCombo.setCapture(chosen, in: defaults)
        XCTAssertEqual(KeyCombo.capture(in: defaults), chosen)

        KeyCombo.setCapture(nil, in: defaults)
        XCTAssertEqual(KeyCombo.capture(in: defaults), .defaultCapture)
        XCTAssertNil(defaults.object(forKey: "captureHotkey"))

        // A stored shortcut that no longer passes (say, edited by hand) falls back to the default.
        defaults.set(["keyCode": kVK_ANSI_R, "modifiers": controlKey | optionKey | cmdKey, "key": "R"], forKey: "captureHotkey")
        XCTAssertEqual(KeyCombo.capture(in: defaults), .defaultCapture)
    }

    func testMenuEquivalent() {
        XCTAssertEqual(KeyCombo.defaultCapture.menuKey, "s")
        XCTAssertEqual(KeyCombo.defaultCapture.menuModifiers, [.control, .option, .command])
        XCTAssertEqual(KeyCombo(keyCode: kVK_F5, modifiers: cmdKey, key: "F5").menuKey, "", "a named key has no one-letter equivalent")
    }
}
