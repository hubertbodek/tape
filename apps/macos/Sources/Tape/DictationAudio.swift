import AVFoundation

enum DictationError: LocalizedError {
    case noMicrophone
    case notRecording

    var errorDescription: String? {
        switch self {
        case .noMicrophone: return "No microphone to listen to"
        case .notRecording: return "Not listening"
        }
    }
}

/// One take: a 16 kHz mono 16-bit WAV in the temp folder, which the caller deletes once it is sent.
struct DictationTake {
    let url: URL
    let seconds: Double
    /// The loudest moment, 0…1: a take that never rose above the room's hiss has no speech in it.
    let peak: Float
}

/// Records the microphone only, with AVAudioEngine, straight into the WAV whisper.cpp reads. No ScreenCaptureKit,
/// no recording in the library: the file lives only until the daemon has transcribed it.
final class DictationRecorder {
    static let sampleRate: Double = 16_000

    private var engine: AVAudioEngine?
    private var file: AVAudioFile?
    private var url: URL?
    private var frames: AVAudioFramePosition = 0
    private var peak: Float = 0
    private let queue = DispatchQueue(label: "tape.dictation.audio", qos: .userInitiated)

    var isRecording: Bool { engine != nil }

    /// `level` gets 0…1 about 20 times a second, on the audio thread.
    func start(level: @escaping (Float) -> Void) throws {
        guard engine == nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0,
              let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inFormat, to: outFormat)
        else { throw DictationError.noMicrophone }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tape-dictation-\(UUID().uuidString).wav")
        let file = try AVAudioFile(forWriting: url, settings: outFormat.settings, commonFormat: .pcmFormatInt16, interleaved: true)
        self.url = url
        self.file = file
        frames = 0
        peak = 0
        let ratio = Self.sampleRate / inFormat.sampleRate
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 20), format: inFormat) { [weak self] buffer, _ in
            guard let self else { return }
            let rms = Self.rms(buffer)
            level(rms)
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
            var fed = false
            var error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if fed {
                    status.pointee = .noDataNow
                    return nil
                }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            guard error == nil, out.frameLength > 0 else { return }
            self.queue.async {
                guard let file = self.file else { return }
                try? file.write(from: out)
                self.frames += AVAudioFramePosition(out.frameLength)
                self.peak = max(self.peak, rms)
            }
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            discard()
            throw error
        }
        self.engine = engine
    }

    /// Stops listening and closes the WAV.
    func stop() throws -> DictationTake {
        guard let engine, let url else { throw DictationError.notRecording }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        self.engine = nil
        var take: DictationTake!
        queue.sync {
            take = DictationTake(url: url, seconds: Double(frames) / Self.sampleRate, peak: peak)
            file = nil // closes the file and finishes its header
        }
        self.url = nil
        return take
    }

    /// Stops and deletes what was recorded (Esc, or an error).
    func cancel() {
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            self.engine = nil
        }
        discard()
    }

    private func discard() {
        let url = self.url
        queue.sync { file = nil }
        self.url = nil
        if let url { try? FileManager.default.removeItem(at: url) }
    }

    private static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData, buffer.frameLength > 0 else { return 0 }
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0 ..< n { sum += data[0][i] * data[0][i] }
        // Speech sits around 0.02–0.2 RMS; a square root spreads it across the bars.
        return min(1, sqrt(sqrt(sum / Float(n))) * 1.4)
    }
}
