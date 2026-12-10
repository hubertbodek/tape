import AppKit
import Carbon.HIToolbox
@testable import Tape
import XCTest

final class DictationMachineTests: XCTestCase {
    func testHoldSpeaksWhileTheKeyIsDown() {
        var m = DictationMachine(mode: .hold)
        XCTAssertEqual(m.press(at: 10), .start)
        XCTAssertEqual(m.press(at: 10.4), .none, "key repeat while held")
        XCTAssertEqual(m.release(at: 12), .finish)
        XCTAssertEqual(m.state, .transcribing)
        XCTAssertEqual(m.press(at: 12.1), .none, "a press while the text is on its way does not start another take")
        XCTAssertEqual(m.release(at: 12.2), .none)
        m.reset()
        XCTAssertEqual(m.press(at: 13), .start)
    }

    func testHoldTapKeepsListeningUntilTheNextPress() {
        var m = DictationMachine(mode: .hold)
        XCTAssertEqual(m.press(at: 10), .start)
        XCTAssertEqual(m.release(at: 10.1), .none)
        XCTAssertEqual(m.state, .listening(since: 10, latched: true))
        XCTAssertEqual(m.press(at: 20), .finish)
        XCTAssertEqual(m.release(at: 20.1), .none)
        XCTAssertEqual(m.state, .transcribing)
    }

    func testTogglePressesStartAndFinish() {
        var m = DictationMachine(mode: .toggle)
        XCTAssertEqual(m.press(at: 10), .start)
        XCTAssertEqual(m.release(at: 11), .none)
        XCTAssertEqual(m.release(at: 10.05), .none)
        XCTAssertEqual(m.press(at: 15), .finish)
        XCTAssertEqual(m.release(at: 15.1), .none)
    }

    func testEscCancelsListeningOrTranscribingOnly() {
        var m = DictationMachine(mode: .hold)
        XCTAssertEqual(m.cancel(), .none)
        _ = m.press(at: 1)
        XCTAssertEqual(m.cancel(), .cancel)
        XCTAssertFalse(m.isActive)
        XCTAssertEqual(m.release(at: 3), .none, "the release after Esc does nothing")
        _ = m.press(at: 4)
        _ = m.release(at: 6)
        XCTAssertEqual(m.cancel(), .cancel)
        XCTAssertEqual(m.state, .idle)
    }

    func testShortcuts() {
        XCTAssertEqual(DictationShortcut.parse("ctrl-opt-space")?.keyCode, kVK_Space)
        XCTAssertEqual(DictationShortcut.parse("ctrl-opt-space")?.modifiers, controlKey | optionKey)
        XCTAssertEqual(DictationShortcut.parse("ctrl-opt-d")?.label, "⌃⌥D")
        XCTAssertEqual(DictationShortcut.parse("ctrl-shift-space")?.modifiers, controlKey | shiftKey)
        XCTAssertNil(DictationShortcut.parse("cmd-q"))
    }

    func testRecordedShortcuts() {
        let k = DictationShortcut.parse("ctrl+opt+KeyK")
        XCTAssertEqual(k?.keyCode, kVK_ANSI_K)
        XCTAssertEqual(k?.modifiers, controlKey | optionKey)
        XCTAssertEqual(k?.label, "⌃⌥K")
        XCTAssertEqual(DictationShortcut.parse("shift+cmd+Digit7")?.modifiers, shiftKey | cmdKey)
        XCTAssertEqual(DictationShortcut.parse("shift+cmd+Digit7")?.keyCode, kVK_ANSI_7)
        XCTAssertEqual(DictationShortcut.parse("F19")?.keyCode, kVK_F19)
        XCTAssertEqual(DictationShortcut.parse("F19")?.modifiers, 0)
        XCTAssertEqual(DictationShortcut.parse("opt+Slash")?.label, "⌥/")
        XCTAssertNil(DictationShortcut.parse("opt+ctrl+KeyK"), "modifiers out of order")
        XCTAssertNil(DictationShortcut.parse("ctrl+Escape"), "Esc cancels a dictation")
        XCTAssertNil(DictationShortcut.parse("hyper+KeyK"))
    }

    func testDecodesTheDaemonsAnswers() throws {
        let status = try JSONDecoder().decode(DictationStatus.self, from: Data("""
        {"settings":{"enabled":true,"hotkey":"ctrl-opt-d","mode":"toggle","autoPaste":false,"polish":true,"vocabulary":["Tape"]},
         "engine":{"kind":"server","loaded":false,"idleMinutes":5}}
        """.utf8))
        XCTAssertEqual(status.settings, DictationSettings(enabled: true, hotkey: "ctrl-opt-d", mode: "toggle", autoPaste: false))
        let result = try JSONDecoder().decode(DictationResult.self, from: Data("""
        {"text":"Ship it.","raw":"um ship it","polished":"rules","engine":"server","autoPaste":true,"ms":{"transcribe":800,"polish":1}}
        """.utf8))
        XCTAssertEqual(result.text, "Ship it.")
        XCTAssertTrue(result.autoPaste)
    }
}

/// Behaves like NSPasteboard where it matters: clearContents bumps the change count, writing does not.
final class FakePasteboard: PasteboardAccess {
    var changeCount = 0
    var items: [NSPasteboardItem] = []
    var pasteboardItems: [NSPasteboardItem]? { items }

    func clearContents() -> Int {
        changeCount += 1
        items = []
        return changeCount
    }

    func writeObjects(_ objects: [NSPasteboardWriting]) -> Bool {
        items += objects.compactMap { $0 as? NSPasteboardItem }
        return true
    }

    /// Someone else copies something.
    func copy(_ text: String) {
        _ = clearContents()
        let item = NSPasteboardItem()
        item.setString(text, forType: .string)
        items = [item]
    }
}

final class ClipboardRestoreTests: XCTestCase {
    private func item(_ pairs: [(NSPasteboard.PasteboardType, String)]) -> NSPasteboardItem {
        let item = NSPasteboardItem()
        for (type, value) in pairs { item.setData(Data(value.utf8), forType: type) }
        return item
    }

    func testPutsEveryItemAndTypeBackAfterThePaste() {
        let pb = FakePasteboard()
        let html = NSPasteboard.PasteboardType.html
        pb.items = [item([(.string, "first"), (html, "<b>first</b>")]), item([(.string, "second")])]
        let before = PasteboardSnapshot.take(pb)
        let ours = placeForPaste("dictated text", on: pb)
        XCTAssertEqual(pb.items.first?.string(forType: .string), "dictated text")
        XCTAssertTrue(restoreAfterPaste(before, on: pb, ours: ours))
        XCTAssertEqual(PasteboardSnapshot.take(pb), before)
        XCTAssertEqual(pb.items.count, 2)
        XCTAssertEqual(pb.items[0].string(forType: html), "<b>first</b>")
        XCTAssertEqual(pb.items[1].string(forType: .string), "second")
    }

    func testKeepsAPasswordManagersConcealedMarkerOnTheRestoredItem() {
        let pb = FakePasteboard()
        pb.items = [item([(.string, "hunter2"), (.concealed, ""), (.transient, "")])]
        let before = PasteboardSnapshot.take(pb)
        XCTAssertTrue(before.isConcealed)
        let ours = placeForPaste("hello", on: pb)
        XCTAssertTrue(restoreAfterPaste(before, on: pb, ours: ours))
        XCTAssertEqual(Set(pb.items[0].types), [.string, .concealed, .transient])
        XCTAssertEqual(pb.items[0].string(forType: .string), "hunter2")
    }

    func testMarksTheDictationSoClipboardHistoryAppsSkipIt() {
        let pb = FakePasteboard()
        placeForPaste("hello", on: pb)
        XCTAssertEqual(Set(pb.items[0].types), [.string, .transient, .autoGenerated])
    }

    func testLeavesSomethingCopiedAfterTheDictationAlone() {
        let pb = FakePasteboard()
        pb.copy("old")
        let before = PasteboardSnapshot.take(pb)
        let ours = placeForPaste("dictated", on: pb)
        pb.copy("copied meanwhile")
        XCTAssertFalse(restoreAfterPaste(before, on: pb, ours: ours))
        XCTAssertEqual(pb.items.first?.string(forType: .string), "copied meanwhile")
    }

    func testAnEmptyPasteboardIsEmptyAgainAfterThePaste() {
        let pb = FakePasteboard()
        let before = PasteboardSnapshot.take(pb)
        let ours = placeForPaste("dictated", on: pb)
        XCTAssertTrue(restoreAfterPaste(before, on: pb, ours: ours))
        XCTAssertTrue(pb.items.isEmpty)
    }
}
