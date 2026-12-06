@testable import Tape
import XCTest

final class TitleGeneratorTests: XCTestCase {
    func testSanitizeStripsQuotesPrefixesAndMarkdown() {
        XCTAssertEqual(TitleGenerator.sanitize("Title: \"Save button fails on invoice form.\"\nExtra line"), "Save button fails on invoice form")
        XCTAssertEqual(TitleGenerator.sanitize("**Tytuł:** „Błąd zapisu faktury”"), "Błąd zapisu faktury")
        XCTAssertEqual(TitleGenerator.sanitize("<think>reasoning here</think>\nDatabase timeout on save"), "Database timeout on save")
        XCTAssertNil(TitleGenerator.sanitize("   \n  "))
        XCTAssertNil(TitleGenerator.sanitize("a"))
    }

    func testSanitizeClampsAtWordBoundary() {
        let long = String(repeating: "word ", count: 30)
        let result = TitleGenerator.sanitize(long, maxLength: 24)
        XCTAssertEqual(result, "word word word word")
    }

    func testGenerateHandlesEmptyPrompt() async {
        let result = await TitleGenerator.generate(from: "   \n ")
        XCTAssertNil(result)
    }
}
