@testable import Tape
import XCTest

final class TapeURLRouteTests: XCTestCase {
    func testCommands() {
        XCTAssertEqual(TapeURLRoute.parse("tape://start"), .start)
        XCTAssertEqual(TapeURLRoute.parse("tape://stop"), .stop)
        XCTAssertEqual(TapeURLRoute.parse("tape://toggle"), .toggle)
        XCTAssertEqual(TapeURLRoute.parse("tape://"), .toggle)
        XCTAssertEqual(TapeURLRoute.parse("tape://library"), .library)
        XCTAssertEqual(TapeURLRoute.parse("tape://connect"), .connect)
        XCTAssertEqual(TapeURLRoute.parse("tape://setup"), .setup)
        XCTAssertEqual(TapeURLRoute.parse("tape://doctor"), .doctor)
        XCTAssertEqual(TapeURLRoute.parse("tape://settings"), .settings)
    }

    func testScreenshots() {
        XCTAssertEqual(TapeURLRoute.parse("tape://capture"), .capture(.area))
        XCTAssertEqual(TapeURLRoute.parse("tape://capture/"), .capture(.area))
        XCTAssertEqual(TapeURLRoute.parse("tape://capture/area"), .capture(.area))
        XCTAssertEqual(TapeURLRoute.parse("tape://capture/window"), .capture(.window))
        XCTAssertEqual(TapeURLRoute.parse("tape://Capture/Screen"), .capture(.screen))
        XCTAssertNil(TapeURLRoute.parse("tape://capture/everything"), "an unknown mode takes no screenshot")
    }

    func testRecordingRefsAndAnchors() {
        for ref in [
            "tape://42",
            "tape://42/coupon-returns-422",
            "tape://42/@0:09",
            "tape://42/@0:09-0:18",
            "tape://42@0:09",
            "tape://42#12",
            "tape://latest",
            "tape://latest/@0:09",
            "tape://r/abc123def0",
            "tape://r/abc123def0#12",
            "tape://abc123def0",
        ] {
            XCTAssertEqual(TapeURLRoute.parse(ref), .recording(ref), "failed for \(ref)")
        }
    }

    func testRejectsUnknownAndNonTapeURLs() {
        XCTAssertNil(TapeURLRoute.parse("http://localhost:47823/r/abc123def0"))
        XCTAssertNil(TapeURLRoute.parse("tape://0"))
        XCTAssertNil(TapeURLRoute.parse("tape://foo"))
        XCTAssertNil(TapeURLRoute.parse("tape://r/"))
        XCTAssertNil(TapeURLRoute.parse("tape://../etc/passwd"))
    }

    func testAgentRefFallsBackToLink() throws {
        let withRef = try JSONDecoder().decode(
            CreatedRecording.self,
            from: Data(#"{"id":"abc123def0","number":42,"videoPath":"/tmp/v.mp4","link":"http://localhost:47823/r/abc123def0","ref":"tape://42"}"#.utf8)
        )
        XCTAssertEqual(withRef.number, 42)
        XCTAssertEqual(withRef.agentRef, "tape://42")

        let legacy = try JSONDecoder().decode(
            CreatedRecording.self,
            from: Data(#"{"id":"abc123def0","videoPath":"/tmp/v.mp4","link":"http://localhost:47823/r/abc123def0"}"#.utf8)
        )
        XCTAssertNil(legacy.number)
        XCTAssertEqual(legacy.agentRef, "http://localhost:47823/r/abc123def0")
    }
}
