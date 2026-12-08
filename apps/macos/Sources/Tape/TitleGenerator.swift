import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// On-device recording title generator backed by Apple FoundationModels (macOS 26+).
/// Invoked by the daemon as `Tape --generate-title` with the compact prompt on stdin.
enum TitleGenerator {
    static let instructions = """
        Generate a concise 3 to 7 word title for a developer screen recording.
        Rules:
        - Language: write strictly in the language of the voiceover (English only if there is no voiceover). Do not translate into English.
        - Content: summarize the main UI topic, change, or action from the whole recording. Skip opening filler words. Only mention what is actually in the transcript or events — never invent bugs or details.
        - Style: natural sentence-case phrase (like a GitHub issue title). Keep technical UI terms as spoken. No quotes, no prefix, no markdown, no trailing period.
        - Output ONLY the title on a single line.
        """

    private static let quotePairs: [(String, String)] = [
        ("\"", "\""),
        ("'", "'"),
        ("\u{201C}", "\u{201D}"),
        ("\u{201E}", "\u{201D}"),
        ("\u{00AB}", "\u{00BB}"),
    ]

    /// Dictation cleanup (#98), invoked as `Tape --polish-dictation`. The daemon checks the answer is a cleanup
    /// (POLISH_INSTRUCTIONS and sanitizePolish in apps/daemon/src/core/dictation.ts say the same).
    static let polishInstructions = """
        You clean up dictated text before it is pasted into a chat, a code review or a prompt.
        Rules:
        - Remove hesitations and filler words ("um", "uh", "like" used as filler; Polish "yyy", "eee", "no więc" used as filler).
        - When the speaker corrects themselves ("at 5, no, at 6"), keep only the correction.
        - Fix punctuation and capitalization. Split run-on sentences.
        - Keep the speaker's language, words and meaning. Never translate, summarize, answer, or add anything.
        - Keep code, file names, commands, URLs, product names and technical terms exactly as spoken, including English terms inside Polish speech.
        - Output ONLY the cleaned text.
        """

    static func generate(from prompt: String) async -> String? {
        await respond(instructions: instructions, to: prompt).flatMap { sanitize($0) }
    }

    /// One answer from Apple's on-device model, or nil when it is unavailable (before macOS 26, Apple Intelligence off).
    static func respond(instructions: String, to prompt: String) async -> String? {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        #if canImport(FoundationModels)
        if #available(macOS 26.0, *) {
            let model = SystemLanguageModel.default
            guard case .available = model.availability else { return nil }
            do {
                let session = LanguageModelSession(instructions: instructions)
                let response = try await session.respond(to: trimmed)
                return response.content
            } catch {
                return nil
            }
        }
        #endif
        return nil
    }

    static func sanitize(_ raw: String, maxLength: Int = 100) -> String? {
        let withoutThink = raw.replacingOccurrences(
            of: #"(?is)<think>.*?</think>"#,
            with: "",
            options: .regularExpression
        )
        guard let firstLine = withoutThink
            .components(separatedBy: .newlines)
            .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty })
        else { return nil }

        var s = firstLine
            .replacingOccurrences(of: #"^#+\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"^[-*•]\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"[*_`]+"#, with: "", options: .regularExpression)
            .replacingOccurrences(
                of: #"(?i)^(?:title|tytuł|tytul|summary|podsumowanie|recording|nagranie|subject)\s*:\s*"#,
                with: "",
                options: .regularExpression
            )
            .trimmingCharacters(in: .whitespacesAndNewlines)

        for (open, close) in quotePairs where s.hasPrefix(open) && s.hasSuffix(close) && s.count > open.count + close.count {
            s = String(s.dropFirst(open.count).dropLast(close.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        s = s
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"[.!?:;,]+$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard s.count >= 2 else { return nil }
        if s.count <= maxLength { return s }
        let prefix = String(s.prefix(maxLength))
        if let space = prefix.lastIndex(of: " "), prefix.distance(from: prefix.startIndex, to: space) >= maxLength / 2 {
            return String(prefix[..<space]).replacingOccurrences(of: #"[\s,.:;—–-]+$"#, with: "", options: .regularExpression)
        }
        return prefix.replacingOccurrences(of: #"[\s,.:;—–-]+$"#, with: "", options: .regularExpression)
    }

    /// CLI entry point used before AppKit starts. Exit 0 with the answer on stdout, exit 2 when unavailable.
    /// `--generate-title` prints a title; `--polish-dictation` prints the cleaned dictation as the model wrote it.
    static func runCLI(polish: Bool = false) -> Never {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard let prompt = String(data: data, encoding: .utf8),
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            exit(1)
        }
        Task {
            let answer = polish ? await respond(instructions: polishInstructions, to: prompt) : await generate(from: prompt)
            if let answer {
                FileHandle.standardOutput.write(Data((answer + "\n").utf8))
                exit(0)
            }
            exit(2)
        }
        RunLoop.main.run()
        exit(2)
    }
}
