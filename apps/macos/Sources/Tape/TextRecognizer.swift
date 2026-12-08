import CoreGraphics
import Foundation
import ImageIO
import Vision

/// On-device screen text recognition backed by Apple Vision (`VNRecognizeTextRequest`, Neural Engine, no download).
/// Invoked by the daemon as `Tape --ocr [--languages pl-PL,en-US] [--fast] <image>…`; prints one JSON array on stdout,
/// one entry per image in argument order. Boxes are normalized 0..1 with the origin at the top left, like the
/// daemon's crop regions, so `ocr.json` and `get_frames` share one coordinate system.
enum TextRecognizer {
    static let defaultLanguages = ["pl-PL", "en-US"]

    struct Box: Codable, Equatable {
        let x: Double
        let y: Double
        let w: Double
        let h: Double
    }

    struct Block: Codable, Equatable {
        let text: String
        let box: Box
    }

    struct Page: Codable, Equatable {
        /// Every block's text, one line each, top to bottom and left to right.
        let text: String
        let blocks: [Block]
    }

    /// One CLI result: the image path as given, and its page or why it could not be read.
    struct FileResult: Codable {
        let file: String
        let text: String?
        let blocks: [Block]?
        let error: String?
    }

    struct Options {
        var languages = TextRecognizer.defaultLanguages
        var accurate = true
        /// Observations below this confidence are noise (icons, textures) more often than text.
        var minimumConfidence: Float = 0.3
    }

    enum Failure: Error, CustomStringConvertible {
        case unreadableImage(String)

        var description: String {
            switch self {
            case let .unreadableImage(path): return "could not decode image \(path)"
            }
        }
    }

    static func recognize(_ image: CGImage, options: Options = Options()) throws -> Page {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = options.accurate ? .accurate : .fast
        request.usesLanguageCorrection = true
        request.recognitionLanguages = usableLanguages(options.languages, supported: (try? request.supportedRecognitionLanguages()) ?? [])
        // Code, paths and identifiers mixed with prose: detection would pick one language per image.
        request.automaticallyDetectsLanguage = false
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        let blocks: [Block] = (request.results ?? []).compactMap { observation in
            guard let candidate = observation.topCandidates(1).first, candidate.confidence >= options.minimumConfidence else { return nil }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            return Block(text: text, box: topLeft(observation.boundingBox))
        }
        let ordered = readingOrder(blocks)
        return Page(text: ordered.map(\.text).joined(separator: "\n"), blocks: ordered)
    }

    /// The requested languages this Vision can read, in order. macOS 15's text recognizer has no Polish: it reads Polish
    /// screens with the English model, which drops most diacritics ("można" → "mozna"; ł reads as "t"), so the daemon searches OCR text
    /// without them. A later macOS that adds a language picks it up without a change here.
    static func usableLanguages(_ requested: [String], supported: [String]) -> [String] {
        let usable = requested.filter { supported.contains($0) }
        return usable.isEmpty ? ["en-US"] : usable
    }

    static func recognize(fileAt url: URL, options: Options = Options()) throws -> Page {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw Failure.unreadableImage(url.path) }
        return try recognize(image, options: options)
    }

    /// Vision's boxes start at the bottom left; the daemon's regions start at the top left. Rounded to keep ocr.json small.
    static func topLeft(_ rect: CGRect) -> Box {
        func clamp(_ v: Double) -> Double { min(1, max(0, v)) }
        func round4(_ v: Double) -> Double { (v * 10000).rounded() / 10000 }
        let x = clamp(Double(rect.minX))
        let y = clamp(1 - Double(rect.maxY))
        let w = min(clamp(Double(rect.width)), 1 - x)
        let h = min(clamp(Double(rect.height)), 1 - y)
        return Box(x: round4(x), y: round4(y), w: round4(w), h: round4(h))
    }

    /// Rows top to bottom (blocks whose vertical centres sit within half a line of each other share a row), then left to right.
    static func readingOrder(_ blocks: [Block]) -> [Block] {
        let byTop = blocks.sorted { $0.box.y < $1.box.y || ($0.box.y == $1.box.y && $0.box.x < $1.box.x) }
        var rows: [[Block]] = []
        for block in byTop {
            let centre = block.box.y + block.box.h / 2
            if let last = rows.last?.first, abs(centre - (last.box.y + last.box.h / 2)) <= max(last.box.h, block.box.h) / 2 {
                rows[rows.count - 1].append(block)
            } else {
                rows.append([block])
            }
        }
        return rows.flatMap { $0.sorted { $0.box.x < $1.box.x } }
    }

    struct Invocation: Equatable {
        var files: [String] = []
        var languages = TextRecognizer.defaultLanguages
        var accurate = true
    }

    /// Parses the arguments after `--ocr`. Nil on a usage error.
    static func parse(_ arguments: [String]) -> Invocation? {
        var inv = Invocation()
        var i = 0
        while i < arguments.count {
            let arg = arguments[i]
            switch arg {
            case "--ocr":
                break
            case "--fast":
                inv.accurate = false
            case "--languages":
                i += 1
                guard i < arguments.count else { return nil }
                let langs = arguments[i].split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                guard !langs.isEmpty else { return nil }
                inv.languages = langs
            case "--":
                inv.files.append(contentsOf: arguments[(i + 1)...])
                i = arguments.count
                continue
            default:
                if arg.hasPrefix("--") { return nil }
                inv.files.append(arg)
            }
            i += 1
        }
        return inv.files.isEmpty ? nil : inv
    }

    /// Reads every image (a few at a time: Vision serializes on the Neural Engine, decoding does not) in argument order.
    static func run(_ inv: Invocation) -> [FileResult] {
        let options = Options(languages: inv.languages, accurate: inv.accurate)
        var results = [FileResult?](repeating: nil, count: inv.files.count)
        let lock = NSLock()
        DispatchQueue.concurrentPerform(iterations: inv.files.count) { i in
            let file = inv.files[i]
            let result: FileResult
            do {
                let page = try recognize(fileAt: URL(fileURLWithPath: file), options: options)
                result = FileResult(file: file, text: page.text, blocks: page.blocks, error: nil)
            } catch {
                result = FileResult(file: file, text: nil, blocks: nil, error: String(describing: error))
            }
            lock.lock()
            results[i] = result
            lock.unlock()
        }
        return results.map { $0! }
    }

    /// CLI entry point used before AppKit starts. Exit 0 with JSON on stdout, 1 on a usage error.
    static func runCLI(_ arguments: [String]) -> Never {
        guard let inv = parse(arguments) else {
            FileHandle.standardError.write(Data("usage: Tape --ocr [--languages pl-PL,en-US] [--fast] <image>…\n".utf8))
            exit(1)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        guard let data = try? encoder.encode(run(inv)) else { exit(2) }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
        exit(0)
    }
}
