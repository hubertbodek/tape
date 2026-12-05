import AVFoundation
import CoreMedia
import ScreenCaptureKit

/// Size and bitrate choices for one capture, kept pure so they can be tested.
struct CapturePlan: Equatable {
    let width: Int
    let height: Int
    let bitrate: Int

    /// Native pixels of the display, capped so the long side is at most `maxLongSide`, both sides even.
    static func make(pointsWidth: Int, pointsHeight: Int, scale: Double, maxLongSide: Int = 4096, fps: Int = 30) -> CapturePlan {
        var w = Double(pointsWidth) * scale
        var h = Double(pointsHeight) * scale
        let long = max(w, h)
        if long > Double(maxLongSide) {
            let f = Double(maxLongSide) / long
            w *= f
            h *= f
        }
        let width = max(2, Int(w) & ~1)
        let height = max(2, Int(h) & ~1)
        // Screen content is mostly static: ~0.02 bits per pixel per frame is plenty for legible text.
        let raw = Double(width * height * fps) * 0.02
        let bitrate = Int(min(10_000_000, max(2_000_000, raw)))
        return CapturePlan(width: width, height: height, bitrate: bitrate)
    }
}

/// Converts a host-clock sample time to epoch milliseconds, given "now" on both clocks.
func wallClockMs(of pts: CMTime, hostNow: CMTime, wallNowMs: Double) -> Double {
    wallNowMs - CMTimeGetSeconds(CMTimeSubtract(hostNow, pts)) * 1000
}

enum RecorderError: LocalizedError {
    case noDisplay
    case writer(String)

    var errorDescription: String? {
        switch self {
        case .noDisplay: return "No display to record"
        case let .writer(msg): return "Could not write the video: \(msg)"
        }
    }
}

struct RecordingResult {
    let startedAtMs: Double
    let endedAtMs: Double
    let width: Int
    let height: Int
    let hasAudio: Bool
}

/// Records one display plus the microphone into an MP4 with ScreenCaptureKit and AVAssetWriter.
final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "tasma.capture", qos: .userInitiated)
    private var stream: SCStream?
    private var writer: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var audioInput: AVAssetWriterInput?
    private var firstPTS: CMTime?
    private var lastVideo: CMSampleBuffer?
    private var startedAtMs: Double = 0
    private var audioSamples = 0
    private var plan = CapturePlan(width: 0, height: 0, bitrate: 0)
    var onStreamError: ((Error) -> Void)?

    static func displayUnderMouse() async throws -> SCDisplay {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        let wanted = screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
        if let wanted, let match = content.displays.first(where: { $0.displayID == wanted }) { return match }
        guard let first = content.displays.first else { throw RecorderError.noDisplay }
        return first
    }

    func start(display: SCDisplay, to url: URL, microphone: Bool) async throws {
        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        plan = CapturePlan.make(pointsWidth: display.width, pointsHeight: display.height, scale: Double(filter.pointPixelScale))

        let config = SCStreamConfiguration()
        config.width = plan.width
        config.height = plan.height
        config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorSpaceName = CGColorSpace.sRGB
        config.showsCursor = true
        config.queueDepth = 8
        config.capturesAudio = false
        config.captureMicrophone = microphone

        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        writer.shouldOptimizeForNetworkUse = true
        let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: plan.width,
            AVVideoHeightKey: plan.height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: plan.bitrate,
                AVVideoExpectedSourceFrameRateKey: 30,
                AVVideoMaxKeyFrameIntervalKey: 60,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ])
        video.expectsMediaDataInRealTime = true
        guard writer.canAdd(video) else { throw RecorderError.writer("video input rejected") }
        writer.add(video)

        var audio: AVAssetWriterInput?
        if microphone {
            let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 96_000,
            ])
            input.expectsMediaDataInRealTime = true
            if writer.canAdd(input) {
                writer.add(input)
                audio = input
            }
        }
        guard writer.startWriting() else { throw RecorderError.writer(writer.error?.localizedDescription ?? "startWriting failed") }

        self.writer = writer
        videoInput = video
        audioInput = audio
        firstPTS = nil
        lastVideo = nil
        audioSamples = 0

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        if microphone { try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: queue) }
        self.stream = stream
        try await stream.startCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let writer, writer.status == .writing, sb.isValid else { return }
        switch type {
        case .screen:
            guard
                let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
                let raw = attachments.first?[.status] as? Int,
                SCFrameStatus(rawValue: raw) == .complete
            else { return }
            let pts = sb.presentationTimeStamp
            if firstPTS == nil {
                writer.startSession(atSourceTime: pts)
                firstPTS = pts
                startedAtMs = wallClockMs(of: pts, hostNow: CMClockGetTime(CMClockGetHostTimeClock()), wallNowMs: Date().timeIntervalSince1970 * 1000)
            }
            if let input = videoInput, input.isReadyForMoreMediaData, input.append(sb) {
                lastVideo = sb
            }
        case .microphone:
            guard let first = firstPTS, CMTimeCompare(sb.presentationTimeStamp, first) >= 0 else { return }
            if let input = audioInput, input.isReadyForMoreMediaData, input.append(sb) {
                audioSamples += 1
            }
        default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        onStreamError?(error)
    }

    func stop() async throws -> RecordingResult {
        let stopHost = CMClockGetTime(CMClockGetHostTimeClock())
        let endedAtMs = Date().timeIntervalSince1970 * 1000
        if let stream { try? await stream.stopCapture() }
        stream = nil

        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<RecordingResult, Error>) in
            queue.async { [self] in
                guard let writer, let videoInput, firstPTS != nil else {
                    writer?.cancelWriting()
                    cont.resume(throwing: RecorderError.writer("no frames were captured"))
                    return
                }
                // ScreenCaptureKit only sends frames when the screen changes. Repeat the last frame at
                // the stop time so the video lasts as long as the recording did.
                if let last = lastVideo, CMTimeCompare(stopHost, last.presentationTimeStamp) > 0 {
                    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: stopHost, decodeTimeStamp: .invalid)
                    var copy: CMSampleBuffer?
                    if CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: last, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleBufferOut: &copy) == noErr,
                       let copy, videoInput.isReadyForMoreMediaData {
                        videoInput.append(copy)
                    }
                }
                videoInput.markAsFinished()
                audioInput?.markAsFinished()
                writer.endSession(atSourceTime: stopHost)
                let result = RecordingResult(startedAtMs: startedAtMs, endedAtMs: endedAtMs, width: plan.width, height: plan.height, hasAudio: audioSamples > 0)
                writer.finishWriting {
                    if writer.status == .completed {
                        cont.resume(returning: result)
                    } else {
                        cont.resume(throwing: RecorderError.writer(writer.error?.localizedDescription ?? "finishWriting failed"))
                    }
                }
                self.writer = nil
                self.videoInput = nil
                self.audioInput = nil
                self.lastVideo = nil
            }
        }
    }
}
