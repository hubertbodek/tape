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

final class OutdatedDaemonTests: XCTestCase {
    let res = "/Applications/Tape.app/Contents/Resources"
    var bundled: Daemon.Launch { Daemon.Launch.pick(info: [:], resources: res, exists: { _ in true })! }
    var dev: Daemon.Launch { Daemon.Launch.pick(info: ["TapeNode": "/n", "TapeRoot": "/r"], resources: res, exists: { _ in true })! }

    func health(version: String?, pid: Int32? = 4242, recording: String? = nil, checkout: Bool = false) -> Health {
        Health(ok: true, recording: recording, extensions: [], checkout: checkout ? .init(path: "/r", branch: "main", commit: "abc1234") : nil, version: version, pid: pid)
    }

    func testReleaseAppReplacesTheBundledDaemonOfAnotherVersion() {
        XCTAssertEqual(Daemon.outdated(health(version: "0.1.0"), launch: bundled, appVersion: "0.2.0"), 4242)
        // A daemon from before auto-updates reports no version.
        XCTAssertEqual(Daemon.outdated(health(version: nil), launch: bundled, appVersion: "0.2.0"), 4242)
    }

    func testKeepsTheDaemonOfItsOwnVersion() {
        XCTAssertNil(Daemon.outdated(health(version: "0.2.0"), launch: bundled, appVersion: "0.2.0"))
    }

    func testNeverReplacesACheckoutDaemonOrFromADevBuild() {
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0", checkout: true), launch: bundled, appVersion: "0.2.0"))
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0"), launch: dev, appVersion: "0.2.0"))
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0"), launch: nil, appVersion: "0.2.0"))
    }

    func testNeverStopsARecordingOrAnUnknownProcess() {
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0", recording: "abc"), launch: bundled, appVersion: "0.2.0"))
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0", pid: nil), launch: bundled, appVersion: "0.2.0"))
        XCTAssertNil(Daemon.outdated(health(version: "0.1.0", pid: 0), launch: bundled, appVersion: "0.2.0"))
    }
}
