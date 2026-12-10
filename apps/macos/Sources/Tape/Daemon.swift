import Foundation

struct CreatedRecording: Decodable {
    let id: String
    let number: Int?
    let videoPath: String
    let link: String
    let ref: String?

    var agentRef: String { ref ?? link }
}

struct RecordingSummary: Decodable {
    let id: String
    let number: Int?
    let title: String?
    let createdAt: String
    let durationMs: Double?
    let status: String
    let link: String
    let ref: String?
    /// "screenshot" for a screenshot; absent on recordings made before screenshots existed.
    let kind: String?

    var agentRef: String { ref ?? link }
    var isScreenshot: Bool { kind == "screenshot" }
}

/// What POST /api/screenshots answers with.
struct CreatedScreenshot: Decodable {
    let id: String
    let number: Int?
    let link: String
    let ref: String?

    var agentRef: String { ref ?? link }
}

/// How a screenshot was framed (ScreenshotMode in apps/daemon/src/core/types.ts).
enum CaptureMode: String {
    case area, window, screen
}

struct ResolvedRecording: Decodable {
    let id: String
    let number: Int?
    let ref: String
    let viewerPath: String
}

struct Health: Decodable {
    struct Source: Decodable { let name: String }
    /// The git checkout the daemon runs from (absent on daemons older than `npm run tape:use`).
    struct Checkout: Decodable {
        let path: String
        let branch: String?
        let commit: String?
    }
    let ok: Bool
    let recording: String?
    let extensions: [Source]
    let checkout: Checkout?
    /// Tape's version (absent on daemons older than auto-updates).
    let version: String?
    /// Stopped recordings still processing (absent on daemons older than auto-updates).
    let processing: Int?
}

/// The part of GET /api/setup the app acts on (SetupReport in apps/daemon/src/core/types.ts).
struct SetupSummary: Decodable {
    struct Model: Decodable {
        let id: String
        let required: Bool
        let status: String
    }
    struct Tool: Decodable {
        let name: String
        let path: String?
    }
    let models: [Model]
    let tools: [Tool]

    /// Transcription or processing cannot work yet.
    var missing: Bool { models.contains { $0.required && $0.status != "present" } || tools.contains { $0.path == nil } }
}

/// Talks to the Node daemon that stores recordings, serves the viewer and the browser extension.
/// Starts it as a child process when nothing answers on the port.
final class Daemon {
    let base: URL
    private var child: Process?
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 5
        return URLSession(configuration: c)
    }()

    init(port: Int = 47823) {
        base = URL(string: "http://127.0.0.1:\(port)")!
    }

    func health() async -> Health? {
        guard let (data, _) = try? await session.data(from: base.appendingPathComponent("api/health")) else { return nil }
        return try? JSONDecoder().decode(Health.self, from: data)
    }

    /// How the app starts the daemon: from a checkout in dev builds (TapeNode + TapeRoot in Info.plist,
    /// written by build.sh), from Contents/Helpers and Contents/Resources in release builds.
    struct Launch: Equatable {
        let node: String
        let script: String
        let directory: String
        /// The checkout link the daemon registers MCP servers under; nil for the bundled daemon.
        let root: String?
        /// Prepended to PATH: the bundle's own tools first, then Homebrew's (ffmpeg, whisper-cli).
        let path: String

        static func pick(info: [String: Any], resources: String?, exists: (String) -> Bool) -> Launch? {
            let brew = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
            if let node = info["TapeNode"] as? String, let root = info["TapeRoot"] as? String {
                return Launch(node: node, script: "\(root)/apps/daemon/src/daemon/main.ts", directory: root, root: root, path: brew)
            }
            guard let res = resources else { return nil }
            let helpers = URL(fileURLWithPath: res).deletingLastPathComponent().appendingPathComponent("Helpers").path
            let node = "\(helpers)/node", script = "\(res)/daemon/main.mjs"
            guard exists(node), exists(script) else { return nil }
            return Launch(node: node, script: script, directory: res, root: nil, path: "\(helpers):" + brew)
        }
    }

    /// Whether this app replaces the running daemon instead of using it: a bundled daemon (no
    /// checkout) of another Tape version, as an update leaves behind when the old app could not stop
    /// it (crash, force quit, or a slow exit). A dev build never replaces a daemon. One that is
    /// recording is replaced once it stops (replace and the daemon itself refuse until then).
    static func outdated(_ health: Health, launch: Launch?, appVersion: String?) -> Bool {
        guard let launch, launch.root == nil else { return false }
        return health.checkout == nil && health.version != appVersion
    }

    private var starting: Task<String?, Never>?
    /// Replacing happens at launch (retried until it works): later, another copy of Tape of another
    /// version may run, and the two would keep stopping each other's daemon.
    private var mayReplace = true

    /// Ensures a daemon is answering. Returns an error message for the menu if it cannot.
    /// Callers that overlap (launch, a tape:// link, the menu) share one start, so two daemons never
    /// race for the port or for the extension copy.
    @MainActor func ensureRunning() async -> String? {
        if let starting { return await starting.value }
        let task = Task { await self.startIfNeeded() }
        starting = task
        let result = await task.value
        starting = nil
        return result
    }

    private func startIfNeeded() async -> String? {
        let info = Bundle.main.infoDictionary ?? [:]
        let launch = Launch.pick(info: info, resources: Bundle.main.resourcePath, exists: FileManager.default.fileExists(atPath:))
        if let running = await health() {
            guard mayReplace, Self.outdated(running, launch: launch, appVersion: info["CFBundleShortVersionString"] as? String) else {
                mayReplace = false
                return nil
            }
            // On failure (or while it records) the menu shows why, and the next call (menu, recording) tries again.
            if running.recording != nil { return Self.recordingMessage(version: running.version) }
            if let err = await replace(version: running.version) { return err }
        }
        mayReplace = false
        guard let launch else {
            return "Daemon not running: no TapeNode/TapeRoot in Info.plist and no daemon in Contents/Resources"
        }
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Tape")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logURL = logs.appendingPathComponent("daemon.log")
        if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
        let log = try? FileHandle(forWritingTo: logURL)
        log?.seekToEndOfFile()

        let p = Process()
        p.executableURL = URL(fileURLWithPath: launch.node)
        p.arguments = [launch.script]
        p.currentDirectoryURL = URL(fileURLWithPath: launch.directory)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = launch.path + ":" + (env["PATH"] ?? "")
        // The stable link to the live checkout; the daemon registers MCP servers with paths under it.
        env["TAPE_ROOT"] = launch.root
        // This binary reads screen text for the daemon (`Tape --ocr`, TextRecognizer.swift); it is the same build, so it knows the flag.
        if let binary = Bundle.main.executablePath { env["TAPE_APP_BINARY"] = binary }
        p.environment = env
        p.standardOutput = log
        p.standardError = log
        do {
            try p.run()
        } catch {
            return "Could not start daemon: \(error.localizedDescription)"
        }
        child = p
        for _ in 0 ..< 50 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            if await health() != nil { return nil }
        }
        return "Daemon did not start; see ~/Library/Logs/Tape/daemon.log"
    }

    /// Asks an outdated daemon to stop (POST /api/shutdown; it refuses during a recording) and
    /// waits until the port is free. It stops listening at once and finishes processing in the background.
    private func replace(version: String?) async -> String? {
        let name = version.map { "Tape \($0)'s daemon" } ?? "an older Tape's daemon"
        NSLog("Tape: stopping \(name)")
        do {
            let _: [String: AnyDecodable] = try await post("api/shutdown", body: [:])
        } catch let error as NSError where error.code == 409 {
            return Self.recordingMessage(version: version)
        } catch let error as NSError where error.code == 404 {
            return "Quit \(name) (node in Activity Monitor), then reopen Tape"
        } catch {
            return "Could not stop \(name): \(error.localizedDescription); quit it and reopen Tape"
        }
        for _ in 0 ..< 100 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            if await health() == nil { return nil }
        }
        return "Could not stop \(name): it keeps answering; quit it and reopen Tape"
    }

    private static func recordingMessage(version: String?) -> String {
        "\(version.map { "Tape \($0)'s daemon" } ?? "An older Tape's daemon") is recording; Tape switches to its own daemon once it stops (or quit it: node in Activity Monitor)"
    }

    /// Returns once the daemon has no stopped recording left to process, stops answering, or after
    /// `timeout`: an update's relaunch waits for this, since Sparkle replaces the bundle whose
    /// ffprobe, ffmpeg and whisper-cli the processing runs.
    func waitUntilIdle() async {
        await Self.waitUntilIdle(processing: { await self.health().map { $0.processing ?? 0 } })
    }

    static func waitUntilIdle(
        timeout: TimeInterval = 30 * 60,
        poll: UInt64 = 1_000_000_000,
        now: () -> Date = Date.init,
        processing: () async -> Int?
    ) async {
        let deadline = now().addingTimeInterval(timeout)
        while now() < deadline, let jobs = await processing(), jobs > 0 {
            try? await Task.sleep(nanoseconds: poll)
        }
    }

    func stopChild() {
        child?.terminate()
        child = nil
    }

    func create(activeTabOnly: Bool) async throws -> CreatedRecording {
        try await post("api/recordings", body: ["captureScope": activeTabOnly ? "activeTab" : "allTabs"])
    }

    func stop(id: String, result: RecordingResult?, discard: Bool = false) async throws {
        var body: [String: Any] = ["discard": discard]
        if let r = result {
            body["startedAtMs"] = r.startedAtMs
            body["endedAtMs"] = r.endedAtMs
            body["width"] = r.width
            body["height"] = r.height
            body["hasAudio"] = r.hasAudio
        }
        let _: [String: AnyDecodable] = try await post("api/recordings/\(id)/stop", body: body)
    }

    func setup() async -> SetupSummary? {
        guard let (data, _) = try? await session.data(from: base.appendingPathComponent("api/setup")) else { return nil }
        return try? JSONDecoder().decode(SetupSummary.self, from: data)
    }

    /// The daemon's part of Copy Diagnostics, already redacted; nil when it does not answer.
    func diagnostics() async -> String? {
        var req = URLRequest(url: base.appendingPathComponent("api/diagnostics"))
        req.timeoutInterval = 10
        guard let (data, response) = try? await session.data(for: req),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func recent(limit: Int = 5) async -> [RecordingSummary] {
        guard let (data, _) = try? await session.data(from: base.appendingPathComponent("api/recordings")),
              let all = try? JSONDecoder().decode([RecordingSummary].self, from: data) else { return [] }
        return Array(all.prefix(limit))
    }

    /// One recording, with its ref named after its title once processing gave it one. nil when the daemon does not
    /// answer; throws when the recording is gone (404).
    func recording(id: String) async throws -> RecordingSummary? {
        guard let (data, response) = try? await session.data(from: base.appendingPathComponent("api/recordings/\(id)")) else { return nil }
        let status = (response as? HTTPURLResponse)?.statusCode
        if status == 404 { throw NSError(domain: "Tape", code: 404) }
        guard status == 200 else { return nil }
        return try? JSONDecoder().decode(RecordingSummary.self, from: data)
    }

    /// Resolves a tape:// ref (number, slug, @time, #event, latest, id) through the daemon into a viewer path.
    func resolve(ref: String) async -> ResolvedRecording? {
        var comps = URLComponents(url: base.appendingPathComponent("api/resolve"), resolvingAgainstBaseURL: false)
        comps?.queryItems = [URLQueryItem(name: "ref", value: ref)]
        guard let url = comps?.url,
              let (data, response) = try? await session.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(ResolvedRecording.self, from: data)
    }

    /// Dictation's settings (#98); nil when the daemon does not answer.
    func dictationStatus() async -> DictationStatus? {
        guard let (data, response) = try? await session.data(from: base.appendingPathComponent("api/dictation")),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(DictationStatus.self, from: data)
    }

    /// Starts loading the Whisper model while the person speaks. Best effort.
    func warmDictation() async {
        var req = URLRequest(url: base.appendingPathComponent("api/dictation/warm"))
        req.httpMethod = "POST"
        _ = try? await session.data(for: req)
    }

    /// Sends one dictation's WAV and returns the text. Long enough for whisper-cli to load the model on a slow day.
    func dictate(wav: Data) async throws -> DictationResult {
        var req = URLRequest(url: base.appendingPathComponent("api/dictate"))
        req.httpMethod = "POST"
        req.timeoutInterval = 120
        req.setValue("audio/wav", forHTTPHeaderField: "content-type")
        let (data, response) = try await session.upload(for: req, from: wav)
        if let http = response as? HTTPURLResponse, http.statusCode >= 300 {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw NSError(domain: "Tape", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg ?? "HTTP \(http.statusCode)"])
        }
        return try JSONDecoder().decode(DictationResult.self, from: data)
    }

    // MARK: Screenshots

    /// Stores a screenshot: the daemon numbers it, asks the browser in front for the page's recent
    /// errors and failed requests, and answers at once. `app` is the application in front, which says
    /// which browser to ask.
    func createScreenshot(png: Data, mode: CaptureMode, scale: Double, activeTabOnly: Bool, app: String?, capturedAtMs: Double) async throws -> CreatedScreenshot {
        var query = [
            URLQueryItem(name: "mode", value: mode.rawValue),
            URLQueryItem(name: "scale", value: String(scale)),
            URLQueryItem(name: "scope", value: activeTabOnly ? "activeTab" : "allTabs"),
            URLQueryItem(name: "capturedAtMs", value: String(Int(capturedAtMs))),
        ]
        if let app { query.append(URLQueryItem(name: "app", value: app)) }
        let data = try await send("POST", "api/screenshots", query: query, body: png, contentType: "image/png")
        return try JSONDecoder().decode(CreatedScreenshot.self, from: data)
    }

    /// The screenshot as it was taken, before any annotation.
    func screenshotOriginal(id: String) async throws -> Data {
        try await send("GET", "api/recordings/\(id)/original.png")
    }

    func screenshotAnnotations(id: String) async throws -> AnnotationDocument {
        try JSONDecoder().decode(AnnotationDocument.self, from: try await send("GET", "api/recordings/\(id)/annotations"))
    }

    /// Saves what the editor made. The annotations go first and wait at the daemon; the flattened picture
    /// then publishes both. A save that fails halfway changes nothing, so the annotations the editor opens
    /// next time are always the ones the stored picture was drawn from.
    func saveScreenshot(id: String, image: Data, annotations: AnnotationDocument) async throws {
        _ = try await send(
            "PUT", "api/recordings/\(id)/annotations", query: [URLQueryItem(name: "staged", value: "1")],
            body: try JSONEncoder().encode(annotations), contentType: "application/json")
        _ = try await send(
            "PUT", "api/recordings/\(id)/image", query: [URLQueryItem(name: "annotations", value: "staged")],
            body: image, contentType: "image/png")
    }

    private func post<T: Decodable>(_ path: String, body: [String: Any]) async throws -> T {
        let data = try await send("POST", path, body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json", timeout: 5)
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// One request to the daemon. An answer of 300 or above throws, with the daemon's `error` as the message.
    private func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil, contentType: String? = nil, timeout: TimeInterval = 30) async throws -> Data {
        var components = URLComponents(url: base.appendingPathComponent(path), resolvingAgainstBaseURL: false)
        if !query.isEmpty { components?.queryItems = query }
        guard let url = components?.url else { throw URLError(.badURL) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let contentType { req.setValue(contentType, forHTTPHeaderField: "content-type") }
        req.httpBody = body
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, http.statusCode >= 300 {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw NSError(domain: "Tape", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg ?? "HTTP \(http.statusCode)"])
        }
        return data
    }
}

/// Accepts any JSON value; used where the response body does not matter.
struct AnyDecodable: Decodable {
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { return }
        if (try? c.decode(Bool.self)) != nil { return }
        if (try? c.decode(Double.self)) != nil { return }
        if (try? c.decode(String.self)) != nil { return }
        if (try? c.decode([String: AnyDecodable].self)) != nil { return }
        _ = try c.decode([AnyDecodable].self)
    }
}
