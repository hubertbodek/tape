import Foundation

/// Copy Diagnostics (menu, and the doctor's button in the window): one plain-text block for a bug report. The app
/// writes its own part (version, macOS, permissions); the daemon writes the rest (GET /api/diagnostics,
/// apps/daemon/src/core/diagnostics.ts). When the daemon does not answer, the app reads the log's tail itself and
/// redacts it with the same rules (both pass apps/daemon/test/fixtures/redaction.json).
enum Diagnostics {
    static func collect(daemon: Daemon, daemonError: String?, recordsMicrophone: Bool) async -> String {
        let app = appSection(
            info: Bundle.main.infoDictionary ?? [:],
            os: ProcessInfo.processInfo.operatingSystemVersionString,
            permissions: Permissions.current().merging(["accessibility": Accessibility.granted() ? "granted" : "denied"]) { a, _ in a },
            recordsMicrophone: recordsMicrophone
        )
        let rest: String
        if let text = await daemon.diagnostics() {
            rest = text
        } else {
            rest = daemonDown(url: daemon.base.absoluteString, error: daemonError, home: NSHomeDirectory())
        }
        return "Tape diagnostics, \(ISO8601DateFormatter().string(from: Date()))\n\n\(app)\n\n\(rest)\n"
    }

    static func appSection(info: [String: Any], os: String, permissions: [String: String], recordsMicrophone: Bool) -> String {
        let version = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        // build.sh writes TapeRoot into dev builds only (Daemon.Launch.pick).
        let kind = info["TapeRoot"] == nil ? "release build" : "dev build"
        #if arch(arm64)
            let arch = "arm64"
        #else
            let arch = "x86_64"
        #endif
        return [
            "App: Tape \(version) (build \(build)), \(kind)",
            "macOS: \(os), \(arch)",
            "Permissions: microphone \(permissions["microphone"] ?? "?"), screen recording \(permissions["screen"] ?? "?")\(permissions["accessibility"].map { ", accessibility (dictation pasting) \($0)" } ?? ""); records the microphone: \(recordsMicrophone ? "yes" : "no")",
        ].joined(separator: "\n")
    }

    static var logFile: URL {
        URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Logs/Tape/daemon.log")
    }

    static func daemonDown(url: String, error: String?, home: String, log: URL = logFile) -> String {
        var lines = ["Daemon: not answering at \(url)\(error.map { " (\($0))" } ?? "")"]
        if let tail = tail(of: log) {
            lines += ["", "Last lines of \(log.path)", tail.isEmpty ? "(empty)" : tail]
        } else {
            lines += ["", "No readable log at \(log.path)"]
        }
        return redact(lines.joined(separator: "\n"), home: home)
    }

    /// The last `lines` lines of the file, from its last `maxBytes`, whole (so redaction sees every token in full).
    /// nil when it cannot be read.
    static func tail(of url: URL, lines: Int = 120, maxBytes: Int = 48 * 1024) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let size = try? handle.seekToEnd() else { return nil }
        let start = size > UInt64(maxBytes) ? size - UInt64(maxBytes) : 0
        guard (try? handle.seek(toOffset: start)) != nil, let data = try? handle.readToEnd() ?? Data() else { return nil }
        var all = String(decoding: data, as: UTF8.self).components(separatedBy: "\n")
        if start > 0, !all.isEmpty { all.removeFirst() } // cut by the byte window
        if all.last == "" { all.removeLast() }
        return all.suffix(lines).joined(separator: "\n")
    }

    // MARK: Redaction: the twin of redact() in apps/daemon/src/core/diagnostics.ts, rule for rule.

    private static let R = "<redacted>"

    static func redact(_ text: String, home: String) -> String {
        var out = text
        var own = home
        while own.hasSuffix("/") { own.removeLast() }
        if !own.isEmpty {
            out = replace(out, NSRegularExpression.escapedPattern(for: own) + #"(?=[/ \t\r\n"'`<>:;,)]|(?![^\r\n]))"#, "~")
        }
        out = replace(out, #"/Users/(?!Shared(?![A-Za-z0-9_]))[^/ \t\r\n"'`<>:;,)]+"#, "/Users/<user>", options: [.caseInsensitive])
        out = replace(out, #"%2FUsers%2F[^ \t\r\n"'`<>&?#]+"#, "%2FUsers%2F<path>", options: [.caseInsensitive])
        out = replace(
            out,
            #"(?<![A-Za-z0-9_-])(cookie|set-cookie|authorization|proxy-authorization)(["']?[ \t\u00a0\u0085]*[:=][ \t\u00a0\u0085]*)[^\r\n]*"#,
            "$1$2\(R)",
            options: [.caseInsensitive]
        )
        out = replace(out, #"(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]*://)[^/ \t\r\n:@]+:[^/ \t\r\n@]+@"#, "$1\(R)@", options: [.caseInsensitive])
        out = replace(out, #"([?&#][A-Za-z0-9_.%\[\]-]+=)[^& \t\r\n"'`<>#]+"#, "$1\(R)")
        out = replace(out, #"(?<![A-Za-z0-9_])(Bearer|Basic|Token)[ \t\u00a0\u0085]+[A-Za-z0-9._~+/=-]+"#, "$1 \(R)", options: [.caseInsensitive])
        out = replace(
            out,
            #"(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*?(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth|session))([A-Za-z0-9_-]+)(["']?[ \t\u00a0\u0085]*[:=](?:[ \t\u00a0\u0085]*\r?\n)?[ \t\u00a0\u0085]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|["'][^\r\n]*|[^ \t \u0085\r\n"',;&}<]+)"#,
            "$1$2\(R)",
            options: [.caseInsensitive]
        )
        out = replace(
            out,
            #"(?<![A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?<!-)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})"#,
            R
        )
        out = replace(out, #"(?<![A-Za-z0-9_])[A-Fa-f0-9]{32,}(?![A-Za-z0-9_])"#, R)
        out = replaceMatches(out, #"[A-Za-z0-9+_=-]{32,}"#) { m in
            m.rangeOfCharacter(from: .uppercaseLetters) != nil && m.rangeOfCharacter(from: .lowercaseLetters) != nil
                && m.rangeOfCharacter(from: .decimalDigits) != nil ? R : m
        }
        out = replace(out, #"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, "<email>")
        out = replace(out, #"(?<!\\)"(~|/Users/<user>)/(?!(?:Library/(?:Application Support|Logs|Caches)/Tape|Applications/Tape\.app)[/"])(?:[^"\\\r\n]|\\.)*""#, "\"$1/<path>\"")
        out = replace(out, #"'(~|/Users/<user>)/(?!(?:Library/(?:Application Support|Logs|Caches)/Tape|Applications/Tape\.app)[/'])(?:[^'\r\n]|(?<=[^ \t\r\n"'`<>:;,()/])'(?=[^ \t\r\n"'`<>:;,()/]|[ \t](?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/))*'"#, "'$1/<path>'")
        out = replace(out, #"(~|/Users/<user>)/(?!(?:Library/(?:Application Support|Logs|Caches)/Tape|Applications/Tape\.app)(?=[/\r\n"'`<>:;]|(?![^\r\n])|[ \t.),](?!(?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/)))(?:[^ \t\r\n"'`<>:;,)]|(?<=[^ \t\r\n"'`<>:;,()/])'(?=[^ \t\r\n"'`<>:;,()/]|[ \t](?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/)|<(?:redacted|email|user)>|[ \t](?![/~])(?=(?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/)|\)(?=(?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/)|,(?![/~])(?=(?:[^ \t\r\n"'`<>:;/]|[ \t](?![/~])){0,255}/))+"#, "$1/<path>")
        return out
    }

    private static func replace(_ s: String, _ pattern: String, _ template: String, options: NSRegularExpression.Options = []) -> String {
        // The patterns are constants (the tests compile every one); a broken one must not let text through unredacted.
        let re = try! NSRegularExpression(pattern: pattern, options: options)
        return re.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
    }

    /// One pass over the original in UTF-16 offsets: resolving each match against a string being edited costs linear
    /// time per match once the text holds a non-ASCII character.
    private static func replaceMatches(_ s: String, _ pattern: String, _ transform: (String) -> String) -> String {
        let re = try! NSRegularExpression(pattern: pattern)
        let ns = s as NSString
        var out = ""
        var last = 0
        for m in re.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += transform(ns.substring(with: m.range))
            last = NSMaxRange(m.range)
        }
        return out + ns.substring(from: last)
    }
}
