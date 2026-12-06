@testable import Tape
import XCTest

final class DiagnosticsTests: XCTestCase {
    struct Fixture: Decodable {
        struct Case: Decodable {
            let name: String
            let input: String
            let expected: String
        }

        let home: String
        let cases: [Case]
    }

    /// The daemon's redaction tests use the same file (apps/daemon/test/diagnostics.test.ts).
    func testRedactsLikeTheDaemon() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("daemon/test/fixtures/redaction.json")
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        XCTAssertGreaterThan(fixture.cases.count, 10)
        for c in fixture.cases {
            XCTAssertEqual(Diagnostics.redact(c.input, home: fixture.home), c.expected, c.name)
        }
    }

    /// The log's byte window as one line must not take seconds (every pattern starts at the edge of a run).
    func testRedactionTakesLinearTime() {
        for unit in ["a", "a-", "a.", "ab12", "%41", "~/x ", "\"", "token", "token-", "pwd", "auth-", "Bearer ", "'/Users/jane/x ", "'~/a's ", "~/a'b ", "\"~/a'b ", "éZx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lz ", "~/a b ", "~/a, ", "'~/a' b", "\\\"~/a ", "~/a (b, ", "eyJabcdefghi-", "\"~/a\\\" "] {
            let line = String(repeating: unit, count: 48 * 1024 / unit.count)
            let start = Date()
            _ = Diagnostics.redact(line, home: "/Users/jane")
            XCTAssertLessThan(Date().timeIntervalSince(start), 1, unit)
        }
    }

    func testAppSection() {
        let text = Diagnostics.appSection(
            info: ["CFBundleShortVersionString": "0.2.0", "CFBundleVersion": "7"],
            os: "Version 15.6 (Build 24G84)",
            permissions: ["microphone": "granted", "screen": "denied"],
            recordsMicrophone: false
        )
        XCTAssertTrue(text.hasPrefix("App: Tape 0.2.0 (build 7), release build\nmacOS: Version 15.6 (Build 24G84), "))
        XCTAssertTrue(text.hasSuffix("Permissions: microphone granted, screen recording denied; records the microphone: no"))
        XCTAssertTrue(Diagnostics.appSection(info: ["TapeRoot": "/x"], os: "", permissions: [:], recordsMicrophone: true).contains("dev build"))
    }

    /// With the daemon down the app reads the log itself: the tail, redacted, under the user's home.
    func testDaemonDownReadsAndRedactsTheLogTail() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("tape-diag-\(UUID().uuidString)")
        let log = home.appendingPathComponent("Library/Logs/Tape/daemon.log")
        try FileManager.default.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let token = "ghp_0123456789abcdefghijABCDEFGHIJ"
        let lines = (0 ..< 300).map { "line \($0)" } + [
            "Error: Cannot find module '\(home.path)/Library/Application Support/Tape/x.mjs'",
            "token=LEAK",
            String(repeating: "y", count: 495) + " " + token,
        ]
        try (lines.joined(separator: "\n") + "\n").write(to: log, atomically: true, encoding: .utf8)

        let text = Diagnostics.daemonDown(url: "http://127.0.0.1:47823", error: "Daemon did not start", home: home.path, log: log)
        XCTAssertTrue(text.hasPrefix("Daemon: not answering at http://127.0.0.1:47823 (Daemon did not start)\n\nLast lines of ~/Library/Logs/Tape/daemon.log\n"))
        XCTAssertTrue(text.contains("Cannot find module '~/Library/Application Support/Tape/x.mjs'"))
        XCTAssertTrue(text.contains("token=<redacted>"))
        XCTAssertFalse(text.contains("LEAK"))
        XCTAssertFalse(text.contains(home.path))
        XCTAssertFalse(text.contains("line 182\n"))
        XCTAssertTrue(text.contains("line 183\n"))
        // The long line stays whole, so the token at its end is redacted in full.
        XCTAssertTrue(text.hasSuffix(String(repeating: "y", count: 495) + " <redacted>"))

        let missing = Diagnostics.daemonDown(url: "u", error: nil, home: home.path, log: home.appendingPathComponent("none.log"))
        XCTAssertEqual(missing, "Daemon: not answering at u\n\nNo readable log at ~/<path>")
        let folder = Diagnostics.daemonDown(url: "u", error: nil, home: home.path, log: home)
        XCTAssertTrue(folder.hasSuffix("No readable log at ~"))
    }
}
