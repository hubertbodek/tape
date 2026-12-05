import CoreMedia
@testable import Tasma
import XCTest

final class CapturePlanTests: XCTestCase {
    func testRetinaDisplayKeepsNativePixels() {
        let plan = CapturePlan.make(pointsWidth: 1512, pointsHeight: 982, scale: 2)
        XCTAssertEqual(plan.width, 3024)
        XCTAssertEqual(plan.height, 1964)
    }

    func testHugeDisplayIsCappedAndEven() {
        let plan = CapturePlan.make(pointsWidth: 3008, pointsHeight: 1692, scale: 2) // 6016×3384
        XCTAssertEqual(plan.width, 4096)
        XCTAssertEqual(plan.height % 2, 0)
        XCTAssertEqual(Double(plan.width) / Double(plan.height), 6016.0 / 3384.0, accuracy: 0.01)
    }

    func testBitrateIsClamped() {
        XCTAssertEqual(CapturePlan.make(pointsWidth: 640, pointsHeight: 480, scale: 1).bitrate, 2_000_000)
        XCTAssertEqual(CapturePlan.make(pointsWidth: 2048, pointsHeight: 1152, scale: 2).bitrate, 5_662_310)
    }

    func testWallClockMapping() {
        let now = CMTime(seconds: 1000, preferredTimescale: 1_000_000_000)
        let pts = CMTime(seconds: 998.5, preferredTimescale: 1_000_000_000)
        XCTAssertEqual(wallClockMs(of: pts, hostNow: now, wallNowMs: 1_800_000_000_000), 1_799_999_998_500, accuracy: 0.5)
    }
}
