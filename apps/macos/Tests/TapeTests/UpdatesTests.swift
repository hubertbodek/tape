@testable import Tape
import XCTest

final class UpdateGateTests: XCTestCase {
    var recording = false
    var checks = 0
    var sparkleIdle = true
    /// The daemon's drain: held until the test finishes it.
    var drained: [() -> Void] = []
    lazy var gate = UpdateGate(
        isRecording: { self.recording },
        canCheck: { self.sparkleIdle },
        checkNow: { self.checks += 1 },
        drain: { self.drained.append($0) }
    )

    func finishDrain() {
        let pending = drained
        drained = []
        pending.forEach { $0() }
    }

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

    func testRelaunchWhenIdleWaitsForTheDaemonToDrain() {
        var relaunched = 0
        XCTAssertTrue(gate.shouldPostponeRelaunch { relaunched += 1 })
        XCTAssertTrue(gate.relaunching, "no recording starts while the daemon drains")
        XCTAssertEqual(relaunched, 0, "the last recording may still be processing")
        finishDrain()
        XCTAssertEqual(relaunched, 1)
    }

    func testRelaunchWaitsForTheRecordingToEnd() {
        var relaunched = 0
        recording = true
        XCTAssertTrue(gate.shouldPostponeRelaunch { relaunched += 1 })
        XCTAssertFalse(gate.relaunching, "recordings may still start and stop before the relaunch")
        gate.recordingEnded()
        XCTAssertTrue(drained.isEmpty)
        recording = false
        gate.recordingEnded()
        XCTAssertTrue(gate.relaunching)
        XCTAssertEqual(relaunched, 0, "the recording just stopped is still processing")
        gate.recordingEnded()
        XCTAssertEqual(drained.count, 1, "one drain per relaunch")
        finishDrain()
        XCTAssertEqual(relaunched, 1)
    }

    func testAFailedInstallLetsRecordingsStartAgain() {
        XCTAssertTrue(gate.shouldPostponeRelaunch {})
        finishDrain()
        XCTAssertTrue(gate.relaunching)
        gate.updateCycleEnded()
        XCTAssertFalse(gate.relaunching)
    }

    func testASessionEndingWhileTheDaemonDrainsDropsTheRelaunch() {
        XCTAssertTrue(gate.shouldPostponeRelaunch { XCTFail("the session ended") })
        gate.updateCycleEnded()
        XCTAssertFalse(gate.relaunching)
        finishDrain()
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
        finishDrain()
        XCTAssertEqual(relaunched, 1)
        XCTAssertEqual(checks, 0)
    }
}

final class DaemonDrainTests: XCTestCase {
    func testWaitsUntilNothingIsProcessing() async {
        var answers: [Int?] = [2, 1, 0, 5]
        await Daemon.waitUntilIdle(poll: 1_000_000) { answers.removeFirst() }
        XCTAssertEqual(answers, [5], "returns at the first 0")
    }

    func testStopsWaitingWhenTheDaemonStopsAnswering() async {
        var answers: [Int?] = [1, nil, 3]
        await Daemon.waitUntilIdle(poll: 1_000_000) { answers.removeFirst() }
        XCTAssertEqual(answers, [3])
    }

    /// The clock moves only when the daemon is asked, so the count does not depend on the machine's speed.
    func testGivesUpAfterTheTimeout() async {
        final class Clock { var time = Date(timeIntervalSince1970: 0) }
        let clock = Clock()
        var asked = 0
        await Daemon.waitUntilIdle(timeout: 0.05, poll: 1_000, now: { clock.time }) {
            asked += 1
            clock.time.addTimeInterval(0.02)
            return 1
        }
        XCTAssertEqual(asked, 3)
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
