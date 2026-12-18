import AppKit
@testable import Tape
import XCTest

final class TextRecognizerTests: XCTestCase {
    /// A white 1280×720 image with black text drawn at a known place (AppKit's origin is bottom left).
    private func image(lines: [(String, CGPoint)], size: CGSize = CGSize(width: 1280, height: 720)) throws -> CGImage {
        let rep = try XCTUnwrap(NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(size.width), pixelsHigh: Int(size.height),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ))
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSColor.white.setFill()
        NSRect(origin: .zero, size: size).fill()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 28, weight: .regular),
            .foregroundColor: NSColor.black,
        ]
        for (text, origin) in lines {
            (text as NSString).draw(at: origin, withAttributes: attrs)
        }
        NSGraphicsContext.restoreGraphicsState()
        return try XCTUnwrap(rep.cgImage)
    }

    func testRecognizesTextWithTopLeftNormalizedBoxes() throws {
        // The error sits in the top-left quarter, the command in the bottom half.
        let cg = try image(lines: [
            ("Error: connect ECONNREFUSED 127.0.0.1:5432", CGPoint(x: 40, y: 620)),
            ("npm run dev", CGPoint(x: 700, y: 120)),
        ])
        let page = try TextRecognizer.recognize(cg)
        XCTAssertTrue(page.text.contains("ECONNREFUSED"), page.text)
        let error = try XCTUnwrap(page.blocks.first { $0.text.contains("ECONNREFUSED") })
        XCTAssertLessThan(error.box.y, 0.2, "drawn near the top, so y (from the top) is small")
        XCTAssertLessThan(error.box.x, 0.1)
        let command = try XCTUnwrap(page.blocks.first { $0.text.contains("npm run dev") })
        XCTAssertGreaterThan(command.box.y, 0.7)
        XCTAssertGreaterThan(command.box.x, 0.5)
        for block in page.blocks {
            XCTAssertTrue((0 ... 1).contains(block.box.x) && (0 ... 1).contains(block.box.y))
            XCTAssertLessThanOrEqual(block.box.x + block.box.w, 1.0001)
            XCTAssertLessThanOrEqual(block.box.y + block.box.h, 1.0001)
        }
        // Reading order: the top line comes first.
        XCTAssertEqual(page.blocks.first?.text, error.text)
    }

    func testBlankImageHasNoText() throws {
        let page = try TextRecognizer.recognize(try image(lines: []))
        XCTAssertEqual(page.text, "")
        XCTAssertEqual(page.blocks, [])
    }

    func testTopLeftFlipsVisionBoxes() {
        let box = TextRecognizer.topLeft(CGRect(x: 0.1, y: 0.7, width: 0.5, height: 0.2))
        XCTAssertEqual(box, TextRecognizer.Box(x: 0.1, y: 0.1, w: 0.5, h: 0.2))
        let clamped = TextRecognizer.topLeft(CGRect(x: -0.1, y: -0.1, width: 1.5, height: 0.3))
        XCTAssertEqual(clamped, TextRecognizer.Box(x: 0, y: 0.8, w: 1, h: 0.2))
    }

    func testReadingOrderGroupsRowsThenLeftToRight() {
        func block(_ t: String, _ x: Double, _ y: Double) -> TextRecognizer.Block {
            TextRecognizer.Block(text: t, box: .init(x: x, y: y, w: 0.1, h: 0.04))
        }
        let ordered = TextRecognizer.readingOrder([block("c", 0.1, 0.5), block("b", 0.6, 0.1), block("a", 0.1, 0.11)])
        XCTAssertEqual(ordered.map(\.text), ["a", "b", "c"])
    }

    func testUsableLanguagesFallsBackToEnglish() {
        XCTAssertEqual(TextRecognizer.usableLanguages(["pl-PL", "en-US"], supported: ["en-US", "fr-FR"]), ["en-US"])
        XCTAssertEqual(TextRecognizer.usableLanguages(["pl-PL", "en-US"], supported: ["pl-PL", "en-US"]), ["pl-PL", "en-US"])
        XCTAssertEqual(TextRecognizer.usableLanguages(["pl-PL"], supported: []), ["en-US"])
    }

    func testParsesArguments() {
        XCTAssertEqual(
            TextRecognizer.parse(["--ocr", "--languages", "en-US,fr-FR", "--fast", "a.jpg", "b.png"]),
            TextRecognizer.Invocation(files: ["a.jpg", "b.png"], languages: ["en-US", "fr-FR"], accurate: false)
        )
        XCTAssertEqual(TextRecognizer.parse(["--ocr", "--", "--odd.jpg"])?.files, ["--odd.jpg"])
        XCTAssertNil(TextRecognizer.parse(["--ocr"]), "no images")
        XCTAssertNil(TextRecognizer.parse(["--ocr", "--unknown", "a.jpg"]))
        XCTAssertNil(TextRecognizer.parse(["--ocr", "--languages"]))
    }

    func testRunKeepsArgumentOrderAndReportsUnreadableFiles() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tape-ocr-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let png = dir.appendingPathComponent("frame.png")
        let rep = NSBitmapImageRep(cgImage: try image(lines: [("Saved 3 invoices", CGPoint(x: 40, y: 360))]))
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: png)
        let missing = dir.appendingPathComponent("missing.jpg").path

        let results = TextRecognizer.run(.init(files: [missing, png.path]))
        XCTAssertEqual(results.map(\.file), [missing, png.path])
        XCTAssertNotNil(results[0].error)
        XCTAssertNil(results[0].text)
        XCTAssertNil(results[1].error)
        XCTAssertTrue(results[1].text?.contains("Saved 3 invoices") == true, results[1].text ?? "")
    }
}
