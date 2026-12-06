import Foundation
import Sparkle

/// Auto-updates with Sparkle in the release build (apps/macos/RELEASE.md → Updates). Dev builds,
/// which run the daemon from a checkout, never update themselves.
final class Updates: NSObject, SPUUpdaterDelegate, SPUStandardUserDriverDelegate {
    /// What Sparkle needs from Info.plist, which only the release build writes.
    struct Config: Equatable {
        let feedURL: String
        let publicKey: String

        /// nil in a dev build (TapeRoot) and in a build without a feed or a key.
        static func make(info: [String: Any]) -> Config? {
            guard info["TapeRoot"] == nil,
                  let feed = info["SUFeedURL"] as? String, !feed.isEmpty,
                  let key = info["SUPublicEDKey"] as? String, !key.isEmpty else { return nil }
            return Config(feedURL: feed, publicKey: key)
        }
    }

    /// One background check a day.
    static let checkInterval: TimeInterval = 24 * 60 * 60

    /// Turns the daily background check on. There is no setting to turn it off, so this is applied
    /// on every launch, before the updater starts (then Sparkle never asks whether to check).
    static func schedule(_ settings: UpdateSchedule) {
        settings.automaticallyChecksForUpdates = true
        settings.updateCheckInterval = checkInterval
    }

    let gate: UpdateGate
    private let isRecording: () -> Bool
    /// True while Sparkle holds an update the user has not looked at yet (the menu offers it).
    private(set) var available = false
    var onChange: (() -> Void)?
    private var controller: SPUStandardUpdaterController!
    private var sessionObservation: NSKeyValueObservation?

    /// nil when this build does not update itself.
    init?(info: [String: Any], isRecording: @escaping () -> Bool) {
        guard Config.make(info: info) != nil else { return nil }
        var checkNow: () -> Void = {}
        self.isRecording = isRecording
        var canCheck: () -> Bool = { false }
        gate = UpdateGate(isRecording: isRecording, canCheck: { canCheck() }, checkNow: { checkNow() })
        super.init()
        controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: self)
        checkNow = { [weak self] in self?.controller.updater.checkForUpdatesInBackground() }
        // Not canCheckForUpdates: that turns true while an update alert is open, and a background
        // check is ignored for as long as the session lasts.
        canCheck = { [weak self] in self?.controller.updater.sessionInProgress == false }
        // Sparkle also holds a session without a cycle callback (after a refused check it probes the
        // next check date), so a skipped check retries whenever a session ends.
        sessionObservation = controller.updater.observe(\.sessionInProgress) { [weak self] updater, _ in
            guard !updater.sessionInProgress else { return }
            DispatchQueue.main.async { self?.gate.sparkleIdle() }
        }
        Self.schedule(controller.updater)
        controller.startUpdater()
    }

    var canCheck: Bool { controller.updater.canCheckForUpdates }

    func checkForUpdates() {
        controller.checkForUpdates(nil)
    }

    // MARK: SPUUpdaterDelegate

    func updater(_ updater: SPUUpdater, mayPerform updateCheck: SPUUpdateCheck) throws {
        guard gate.mayCheck() else {
            throw NSError(domain: "Tape", code: 1, userInfo: [NSLocalizedDescriptionKey: "Tape is recording; it checks for updates when the recording stops."])
        }
    }

    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem, untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
        gate.shouldPostponeRelaunch(installHandler)
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
        // Next turn, after Sparkle has scheduled its next check (which can hold a session again).
        DispatchQueue.main.async { [weak self] in self?.gate.updateCycleEnded() }
    }

    // MARK: SPUStandardUserDriverDelegate (gentle reminders: Tape lives in the menu bar, so an alert
    // from a background check can open behind other windows; the menu offers the update instead)

    var supportsGentleScheduledUpdateReminders: Bool { true }

    /// A background check that finds an update during a recording keeps its alert off the screen;
    /// the menu offers it instead.
    func standardUserDriverShouldHandleShowingScheduledUpdate(_ update: SUAppcastItem, andInImmediateFocus immediateFocus: Bool) -> Bool {
        !isRecording()
    }

    func standardUserDriverWillHandleShowingUpdate(_ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState) {
        guard !state.userInitiated else { return }
        available = true
        onChange?()
    }

    func standardUserDriverDidReceiveUserAttention(forUpdate update: SUAppcastItem) {
        available = false
        onChange?()
    }

    func standardUserDriverWillFinishUpdateSession() {
        available = false
        onChange?()
    }
}

/// The part of SPUUpdater that `Updates.schedule` sets (a protocol, so tests can check it).
protocol UpdateSchedule: AnyObject {
    var automaticallyChecksForUpdates: Bool { get set }
    var updateCheckInterval: TimeInterval { get set }
}

extension SPUUpdater: UpdateSchedule {}

/// Keeps Sparkle from checking or relaunching while Tape records. A check that falls in a recording
/// is refused and runs once the recording ends; a relaunch into a downloaded update waits for the end
/// of the recording, and no recording starts once it is under way.
final class UpdateGate {
    private let isRecording: () -> Bool
    private let canCheck: () -> Bool
    private let checkNow: () -> Void
    private var pendingRelaunch: (() -> Void)?
    private var checkSkipped = false
    /// Set once Sparkle may relaunch: Tape is about to quit into the new version.
    private(set) var relaunching = false

    /// `canCheck`: Sparkle has no session in progress (it ignores a check requested during one).
    init(isRecording: @escaping () -> Bool, canCheck: @escaping () -> Bool, checkNow: @escaping () -> Void) {
        self.canCheck = canCheck
        self.isRecording = isRecording
        self.checkNow = checkNow
    }

    func mayCheck() -> Bool {
        if isRecording() {
            checkSkipped = true
            return false
        }
        return true
    }

    /// Returns true when the relaunch has to wait; `relaunch` then runs when the recording ends.
    func shouldPostponeRelaunch(_ relaunch: @escaping () -> Void) -> Bool {
        if isRecording() {
            pendingRelaunch = relaunch
            return true
        }
        relaunching = true
        return false
    }

    /// Sparkle ended the update session. When Tape is still running, the install failed or was
    /// cancelled: recordings may start again, and a held relaunch belongs to a finished session.
    func updateCycleEnded() {
        relaunching = false
        pendingRelaunch = nil
        runSkippedCheck()
    }

    /// Sparkle's session ended, with or without an update cycle.
    func sparkleIdle() {
        runSkippedCheck()
    }

    /// Called whenever a recording ended or failed to start.
    func recordingEnded() {
        guard !isRecording() else { return }
        if let relaunch = pendingRelaunch {
            pendingRelaunch = nil
            checkSkipped = false
            relaunching = true
            relaunch()
        } else {
            runSkippedCheck()
        }
    }

    /// A check refused during a recording runs once the recording and Sparkle's session have ended.
    private func runSkippedCheck() {
        guard checkSkipped, !isRecording(), canCheck() else { return }
        checkSkipped = false
        checkNow()
    }
}
