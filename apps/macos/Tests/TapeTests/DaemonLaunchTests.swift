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
        let helpers = "/Applications/Tape.app/Contents/Helpers"
        let launch = Daemon.Launch.pick(info: [:], resources: res, exists: { ["\(helpers)/node", "\(res)/daemon/main.mjs"].contains($0) })
        XCTAssertEqual(launch?.node, "\(helpers)/node")
        XCTAssertEqual(launch?.script, "\(res)/daemon/main.mjs")
        XCTAssertEqual(launch?.directory, res)
        XCTAssertNil(launch?.root)
        XCTAssertEqual(launch?.path.hasPrefix("\(helpers):"), true)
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

    func health(version: String?, recording: String? = nil, checkout: Bool = false) -> Health {
        Health(ok: true, recording: recording, extensions: [], checkout: checkout ? .init(path: "/r", branch: "main", commit: "abc1234") : nil, version: version, processing: 0)
    }

    func testReleaseAppReplacesTheBundledDaemonOfAnotherVersion() {
        XCTAssertTrue(Daemon.outdated(health(version: "0.1.0"), launch: bundled, appVersion: "0.2.0"))
        // A daemon from before auto-updates reports no version.
        XCTAssertTrue(Daemon.outdated(health(version: nil), launch: bundled, appVersion: "0.2.0"))
    }

    func testKeepsTheDaemonOfItsOwnVersion() {
        XCTAssertFalse(Daemon.outdated(health(version: "0.2.0"), launch: bundled, appVersion: "0.2.0"))
    }

    func testNeverReplacesACheckoutDaemonOrFromADevBuild() {
        XCTAssertFalse(Daemon.outdated(health(version: "0.1.0", checkout: true), launch: bundled, appVersion: "0.2.0"))
        XCTAssertFalse(Daemon.outdated(health(version: "0.1.0"), launch: dev, appVersion: "0.2.0"))
        XCTAssertFalse(Daemon.outdated(health(version: "0.1.0"), launch: nil, appVersion: "0.2.0"))
    }

    func testARecordingDaemonIsStillOutdated() {
        // So the handoff stays pending until it stops (startIfNeeded reports it instead of replacing).
        XCTAssertTrue(Daemon.outdated(health(version: "0.1.0", recording: "abc"), launch: bundled, appVersion: "0.2.0"))
    }
}
