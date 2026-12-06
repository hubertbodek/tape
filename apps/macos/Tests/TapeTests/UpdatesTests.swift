@testable import Tape
import XCTest

final class UpdateGateTests: XCTestCase {
    var recording = false
    var checks = 0
    var sparkleIdle = true
    lazy var gate = UpdateGate(isRecording: { self.recording }, canCheck: { self.sparkleIdle }, checkNow: { self.checks += 1 })

    func testChecksWhenIdle() {
        XCTAssertTrue(gate.mayCheck())
        gate.recordingEnded()
        XCTAssertEqual(checks, 0, "nothing was skipped, so nothing runs after a recording")
    }

    func testCheckDuringRecordingRunsWhenItEnds() {
        recording = true
        XCTAssertFalse(gate.mayCheck())
        gate.recordingEnded() // called while still recording: too early
        XCTAssertEqual(checks, 0)
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(checks, 1)
        gate.recordingEnded()
        XCTAssertEqual(checks, 1, "the skipped check runs once")
    }

    func testSkippedCheckWaitsForSparklesSessionToEnd() {
        recording = true
        XCTAssertFalse(gate.mayCheck())
        sparkleIdle = false // Sparkle is still winding down the refused check
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(checks, 0)
        sparkleIdle = true
        gate.updateCycleEnded()
        XCTAssertEqual(checks, 1)
        gate.updateCycleEnded()
        XCTAssertEqual(checks, 1)
    }

    func testSkippedCheckRunsWhenASessionWithoutACycleEnds() {
        recording = true
        XCTAssertFalse(gate.mayCheck())
        sparkleIdle = false // after the refused check's cycle, Sparkle probes the next check date
        gate.updateCycleEnded()
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(checks, 0)
        sparkleIdle = true // the probe ends; Sparkle calls no cycle callback for it
        gate.sparkleIdle()
        XCTAssertEqual(checks, 1)
        gate.sparkleIdle()
        XCTAssertEqual(checks, 1)
    }

    func testCycleEndDuringTheRecordingWaitsForItsEnd() {
        recording = true
        XCTAssertFalse(gate.mayCheck())
        gate.updateCycleEnded() // the refused check's own cycle ends while recording
        XCTAssertEqual(checks, 0)
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(checks, 1)
    }

    func testRelaunchWhenIdleIsNotPostponed() {
        XCTAssertFalse(gate.shouldPostponeRelaunch { XCTFail("Sparkle relaunches on its own") })
        XCTAssertTrue(gate.relaunching)
    }

    func testRelaunchWaitsForTheRecordingToEnd() {
        var relaunched = 0
        recording = true
        XCTAssertTrue(gate.shouldPostponeRelaunch { relaunched += 1 })
        XCTAssertFalse(gate.relaunching, "recordings may still start and stop before the relaunch")
        gate.recordingEnded()
        XCTAssertEqual(relaunched, 0)
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(relaunched, 1)
        XCTAssertTrue(gate.relaunching)
        gate.recordingEnded()
        XCTAssertEqual(relaunched, 1)
    }

    func testAFailedInstallLetsRecordingsStartAgain() {
        XCTAssertFalse(gate.shouldPostponeRelaunch {})
        XCTAssertTrue(gate.relaunching)
        gate.updateCycleEnded()
        XCTAssertFalse(gate.relaunching)
    }

    func testAnEndedSessionDropsAHeldRelaunch() {
        recording = true
        XCTAssertTrue(gate.shouldPostponeRelaunch { XCTFail("the session ended") })
        gate.updateCycleEnded()
        recording = false
        gate.recordingEnded()
        XCTAssertFalse(gate.relaunching)
    }

    func testRelaunchTakesPrecedenceOverASkippedCheck() {
        var relaunched = 0
        recording = true
        XCTAssertFalse(gate.mayCheck())
        XCTAssertTrue(gate.shouldPostponeRelaunch { relaunched += 1 })
        recording = false
        gate.recordingEnded()
        XCTAssertEqual(relaunched, 1)
        XCTAssertEqual(checks, 0)
    }
}

final class UpdateScheduleTests: XCTestCase {
    final class Settings: UpdateSchedule {
        var automaticallyChecksForUpdates = false
        var updateCheckInterval: TimeInterval = 3600
    }

    func testChecksOnceADayWithoutAsking() {
        let settings = Settings()
        Updates.schedule(settings)
        XCTAssertTrue(settings.automaticallyChecksForUpdates)
        XCTAssertEqual(settings.updateCheckInterval, 86400)
    }
}

final class UpdatesConfigTests: XCTestCase {
    let releaseInfo: [String: Any] = [
        "SUFeedURL": "https://github.com/hubertbodek/tape/releases/latest/download/appcast.xml",
        "SUPublicEDKey": "key",
    ]

    func testReleaseBuildUpdates() {
        XCTAssertEqual(Updates.Config.make(info: releaseInfo), Updates.Config(feedURL: releaseInfo["SUFeedURL"] as! String, publicKey: "key"))
    }

    func testDevBuildNeverUpdates() {
        var dev = releaseInfo
        dev["TapeRoot"] = "/Users/me/Library/Application Support/Tape/checkout"
        XCTAssertNil(Updates.Config.make(info: dev))
    }

    func testNoFeedOrKeyNoUpdates() {
        XCTAssertNil(Updates.Config.make(info: [:]))
        XCTAssertNil(Updates.Config.make(info: ["SUFeedURL": releaseInfo["SUFeedURL"]!]))
        XCTAssertNil(Updates.Config.make(info: ["SUPublicEDKey": "key"]))
        XCTAssertNil(Updates.Config.make(info: ["SUFeedURL": "", "SUPublicEDKey": "key"]))
    }
}
