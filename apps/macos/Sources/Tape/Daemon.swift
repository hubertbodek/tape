import Foundation

struct CreatedRecording: Decodable {
    let id: String
    let videoPath: String
    let link: String
}

struct RecordingSummary: Decodable {
    let id: String
    let title: String?
    let createdAt: String
    let durationMs: Double?
    let status: String
    let link: String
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

    /// Ensures a daemon is answering. Returns an error message for the menu if it cannot.
    func ensureRunning() async -> String? {
        if await health() != nil { return nil }
        let info = Bundle.main.infoDictionary ?? [:]
        guard let node = info["TapeNode"] as? String, let root = info["TapeRoot"] as? String else {
            return "Daemon not running and no TapeNode/TapeRoot in Info.plist"
        }
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Tape")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logURL = logs.appendingPathComponent("daemon.log")
        if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
        let log = try? FileHandle(forWritingTo: logURL)
        log?.seekToEndOfFile()

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["\(root)/apps/daemon/src/daemon/main.ts"]
        p.currentDirectoryURL = URL(fileURLWithPath: root)
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (env["PATH"] ?? "")
        // The stable link to the live checkout; the daemon registers MCP servers with paths under it.
        env["TAPE_ROOT"] = root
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

    func recent(limit: Int = 5) async -> [RecordingSummary] {
        guard let (data, _) = try? await session.data(from: base.appendingPathComponent("api/recordings")),
              let all = try? JSONDecoder().decode([RecordingSummary].self, from: data) else { return [] }
        return Array(all.prefix(limit))
    }

    private func post<T: Decodable>(_ path: String, body: [String: Any]) async throws -> T {
        var req = URLRequest(url: base.appendingPathComponent(path))
        req.httpMethod = "POST"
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
