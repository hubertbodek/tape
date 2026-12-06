@testable import Tape
import XCTest

final class DaemonLaunchTests: XCTestCase {
    let res = "/Applications/Tape.app/Contents/Resources"

    func testDevBuildRunsTheCheckout() {
        let info: [String: Any] = ["TapeNode": "/opt/homebrew/bin/node", "TapeRoot": "/Users/me/Tape/checkout"]
        let launch = Daemon.Launch.pick(info: info, resources: res, exists: { _ in true })
        XCTAssertEqual(launch?.node, "/opt/homebrew/bin/node")
        XCTAssertEqual(launch?.script, "/Users/me/Tape/checkout/apps/daemon/src/daemon/main.ts")
        XCTAssertEqual(launch?.directory, "/Users/me/Tape/checkout")
        XCTAssertEqual(launch?.root, "/Users/me/Tape/checkout")
        XCTAssertEqual(launch?.path, "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    }

    func testReleaseBuildRunsTheBundle() {
        let launch = Daemon.Launch.pick(info: [:], resources: res, exists: { _ in true })
        XCTAssertEqual(launch?.node, "\(res)/bin/node")
        XCTAssertEqual(launch?.script, "\(res)/daemon/main.mjs")
        XCTAssertEqual(launch?.directory, res)
        XCTAssertNil(launch?.root)
        XCTAssertEqual(launch?.path.hasPrefix("\(res)/bin:"), true)
    }

    func testNothingToRunWithoutCheckoutOrBundle() {
        XCTAssertNil(Daemon.Launch.pick(info: [:], resources: res, exists: { $0.hasSuffix("/node") }))
        XCTAssertNil(Daemon.Launch.pick(info: ["TapeNode": "/usr/bin/node"], resources: nil, exists: { _ in true }))
    }
}
