@testable import Tape
import XCTest

final class PostStopHUDTests: XCTestCase {
    private func key(_ chars: String, _ code: UInt16 = 0, command: Bool = false, editing: Bool = false, targets: Int = 2) -> HUDAction? {
        HUDKeys.action(characters: chars, keyCode: code, command: command, editingNote: editing, targetCount: targets)
    }

    // MARK: Keys

    func testSingleKeyActions() {
        XCTAssertEqual(key("\r", HUDKeys.returnKey), .copy)
        XCTAssertEqual(key("\u{3}", HUDKeys.keypadEnter), .copy)
        XCTAssertEqual(key("c", command: true), .copy)
        XCTAssertEqual(key("\u{1b}", HUDKeys.escape), .dismiss)
        XCTAssertEqual(key("\u{7f}", HUDKeys.delete), .discard)
        XCTAssertEqual(key("", HUDKeys.forwardDelete), .discard)
        XCTAssertEqual(key("o"), .open)
        XCTAssertEqual(key("O"), .open)
        XCTAssertEqual(key("n"), .editNote)
        XCTAssertEqual(key("\t", HUDKeys.tab), .editNote)
        XCTAssertNil(key("x"))
        XCTAssertNil(key("o", command: true), "⌘O belongs to nobody here")
    }

    func testDigitsPickTargetsThatExist() {
        XCTAssertEqual(key("1"), .dispatch(0))
        XCTAssertEqual(key("2"), .dispatch(1))
        XCTAssertNil(key("3"), "only two targets")
        XCTAssertNil(key("0"))
        XCTAssertNil(key("1", targets: 0))
        XCTAssertEqual(key("9", targets: 9), .dispatch(8))
    }

    func testWithoutTargetsThereIsNoNote() {
        XCTAssertNil(key("n", targets: 0))
        XCTAssertNil(key("\t", HUDKeys.tab, targets: 0))
    }

    func testTypingANoteKeepsKeysForTheField() {
        XCTAssertNil(key("1", editing: true), "a digit types into the note")
        XCTAssertNil(key("o", editing: true))
        XCTAssertNil(key("\u{7f}", HUDKeys.delete, editing: true), "⌫ deletes a character, not the recording")
        XCTAssertEqual(key("1", command: true, editing: true), .dispatch(0), "⌘1 sends while typing")
        XCTAssertEqual(key("\r", HUDKeys.returnKey, editing: true), .endNote)
        XCTAssertEqual(key("\u{1b}", HUDKeys.escape, editing: true), .endNote)
    }

    // MARK: Dismissal

    private let t0 = Date(timeIntervalSinceReferenceDate: 1_000)
    private func at(_ s: TimeInterval) -> Date { t0.addingTimeInterval(s) }

    func testGoesAwayOnItsOwn() {
        let d = HUDDismissal(start: t0)
        XCTAssertFalse(d.expired(at: at(4.9)))
        XCTAssertTrue(d.expired(at: at(5)))
    }

    func testHoverPausesAndLeavingResumesWithTimeToSpare() {
        var d = HUDDismissal(start: t0)
        d.hold(.hover, at: at(4.5))
        XCTAssertFalse(d.expired(at: at(60)), "never while the pointer is over it")
        d.release(.hover, at: at(60))
        XCTAssertFalse(d.expired(at: at(61)), "at least 1.5 s after the pointer leaves, though 0.5 s was left")
        XCTAssertTrue(d.expired(at: at(61.5)))
    }

    func testResumesWithWhatWasLeft() {
        var d = HUDDismissal(start: t0)
        d.hold(.hover, at: at(1))
        d.release(.hover, at: at(10))
        XCTAssertFalse(d.expired(at: at(13.9)))
        XCTAssertTrue(d.expired(at: at(14)))
    }

    func testEveryHoldMustEnd() {
        var d = HUDDismissal(start: t0)
        d.hold(.hover, at: at(1))
        d.hold(.note, at: at(2))
        d.release(.hover, at: at(3))
        XCTAssertFalse(d.expired(at: at(100)), "a note is still being typed")
        d.release(.note, at: at(100))
        XCTAssertTrue(d.expired(at: at(104)))
        d.release(.busy, at: at(104))
        XCTAssertTrue(d.expired(at: at(104)), "releasing a hold it never had changes nothing")
    }

    func testAResultClosesSoonOnceNothingHoldsIt() {
        var d = HUDDismissal(start: t0)
        d.hold(.busy, at: at(1))
        d.close(after: 1.5, at: at(2))
        XCTAssertFalse(d.expired(at: at(9)), "still sending")
        d.release(.busy, at: at(3))
        XCTAssertFalse(d.expired(at: at(4.4)))
        XCTAssertTrue(d.expired(at: at(4.5)))
    }

    // MARK: Settings

    func testDecodesThePanelSettingsAndIgnoresTheRest() throws {
        let json = """
        {"retentionDays":14,"postStopHud":{"enabled":true,"focusOnStop":false},
         "dispatch":{"targets":[{"id":"claude-code","name":"Claude Code","command":"claude -p \\"{{ref}}\\"","cwd":"~/app"}]}}
        """
        let s = try JSONDecoder().decode(AppSettings.self, from: Data(json.utf8))
        XCTAssertTrue(s.hudEnabled)
        XCTAssertEqual(s.postStopHud?.focusOnStop, false)
        XCTAssertEqual(s.dispatch?.targets, [HUDTarget(id: "claude-code", name: "Claude Code")])

        let off = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"retentionDays":14}"#.utf8))
        XCTAssertFalse(off.hudEnabled, "absent means off")
        XCTAssertNil(off.dispatch)
    }
}
