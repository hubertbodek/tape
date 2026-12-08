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

    var agentRef: String { ref ?? link }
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

/// The part of GET /api/settings the app acts on: the post-stop panel and its targets (TapeSettings in types.ts).
struct AppSettings: Decodable {
    struct PostStopHud: Decodable {
        let enabled: Bool
        let focusOnStop: Bool
    }
    struct Dispatch: Decodable {
        let targets: [HUDTarget]
    }
    /// Absent until Settings saves it, which means off.
    let postStopHud: PostStopHud?
    let dispatch: Dispatch?

    var hudEnabled: Bool { postStopHud?.enabled ?? false }
}

/// POST /api/recordings/<id>/dispatch's answer (DispatchResult in types.ts).
struct DispatchReply: Decodable {
    let target: String
    let log: String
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
        processing: () async -> Int?
    ) async {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, let jobs = await processing(), jobs > 0 {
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

    /// Resolves a tape:// ref (number, slug, @time, #event, latest, id) through the daemon into a viewer path.
    func resolve(ref: String) async -> ResolvedRecording? {
        var comps = URLComponents(url: base.appendingPathComponent("api/resolve"), resolvingAgainstBaseURL: false)
        comps?.queryItems = [URLQueryItem(name: "ref", value: ref)]
        guard let url = comps?.url,
              let (data, response) = try? await session.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(ResolvedRecording.self, from: data)
    }

    func settings() async -> AppSettings? {
        guard let (data, response) = try? await session.data(from: base.appendingPathComponent("api/settings")),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(AppSettings.self, from: data)
    }

    /// Turns the post-stop panel on or off (Settings → Quick dispatch, or the menu).
    func setPostStopHud(enabled: Bool) async throws {
        let _: [String: AnyDecodable] = try await post("api/settings", body: ["postStopHud": ["enabled": enabled]], method: "PUT")
    }

    /// Runs a quick-dispatch target for a stopped recording; throws with the daemon's reason when it could not start.
    func dispatch(id: String, target: String, note: String) async throws -> DispatchReply {
        try await post("api/recordings/\(id)/dispatch", body: ["target": target, "note": note])
    }

    /// Moves a stopped recording to the Trash, like Delete in the library.
    func delete(id: String) async throws {
        let _: [String: AnyDecodable] = try await post("api/recordings/\(id)", body: [:], method: "DELETE")
    }

    private func post<T: Decodable>(_ path: String, body: [String: Any], method: String = "POST") async throws -> T {
        var req = URLRequest(url: base.appendingPathComponent(path))
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, http.statusCode >= 300 {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw NSError(domain: "Tape", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg ?? "HTTP \(http.statusCode)"])
        }
        return try JSONDecoder().decode(T.self, from: data)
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
