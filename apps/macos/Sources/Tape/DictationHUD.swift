import AppKit
import SwiftUI

/// What the pill shows.
enum DictationPhase: Equatable {
    /// Listening while the key is held.
    case listening
    /// Listening hands-free until the shortcut is pressed again (`label` names it).
    case latched(String)
    case transcribing
    case message(String, error: Bool)
}

final class DictationHUDModel: ObservableObject {
    static let bars = 11
    @Published var phase: DictationPhase = .listening
    @Published var levels: [CGFloat] = Array(repeating: 0, count: DictationHUDModel.bars)

    /// The newest level comes in at the right. A loud sound shows at once and fades over a few frames, so the bars
    /// move like speech instead of flickering with every buffer.
    func push(_ level: Float) {
        let last = levels.last ?? 0
        let value = CGFloat(max(0, min(1, level)))
        levels.removeFirst()
        levels.append(value >= last ? value : last * 0.55 + value * 0.45)
    }
}

/// The red dot while listening: it breathes, so the pill reads as live even in silence.
private struct LiveDot: View {
    let reduceMotion: Bool
    @State private var dim = false

    var body: some View {
        Circle().fill(Color(red: 1, green: 0.27, blue: 0.23)).frame(width: 8, height: 8)
            .opacity(dim ? 0.45 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { dim = true }
            }
    }
}

/// Three dots that light up in turn while Whisper works.
private struct WorkingDots: View {
    let reduceMotion: Bool

    /// Each dot peaks a third of a cycle after the one before it.
    private static func opacity(_ dot: Int, at time: TimeInterval, still: Bool) -> Double {
        if still { return 0.65 }
        let wave: Double = (sin((time * 2.2 - Double(dot) / 3) * 2 * Double.pi) + 1) / 2
        return 0.35 + 0.6 * wave
    }

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { context in
            let time = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 4) {
                ForEach(0 ..< 3, id: \.self) { dot in
                    Circle().fill(Color.white).frame(width: 5, height: 5)
                        .opacity(Self.opacity(dot, at: time, still: reduceMotion))
                }
            }
        }
    }
}

struct DictationHUDView: View {
    @ObservedObject var model: DictationHUDModel
    var reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    /// Bars near the middle reach higher, so the row looks like a waveform rather than a level meter.
    private func height(_ index: Int, _ level: CGFloat) -> CGFloat {
        let middle = CGFloat(DictationHUDModel.bars - 1) / 2
        let envelope = 1 - 0.55 * abs(CGFloat(index) - middle) / middle
        return max(3, 22 * min(1, level * 1.4) * envelope)
    }

    var body: some View {
        HStack(spacing: 10) {
            switch model.phase {
            case .listening, .latched:
                LiveDot(reduceMotion: reduceMotion)
                HStack(alignment: .center, spacing: 3) {
                    ForEach(Array(model.levels.enumerated()), id: \.offset) { index, level in
                        Capsule()
                            .fill(Color.white.opacity(0.92))
                            .frame(width: 3, height: height(index, level))
                    }
                }
                .frame(height: 22)
                .animation(reduceMotion ? nil : .linear(duration: 0.08), value: model.levels)
                if case let .latched(label) = model.phase {
                    Text("\(label) to finish").font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.75))
                }
                Text("esc").font(.system(size: 10, weight: .semibold, design: .rounded)).foregroundStyle(.white.opacity(0.5))
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .overlay(RoundedRectangle(cornerRadius: 3).stroke(Color.white.opacity(0.3), lineWidth: 1))
            case .transcribing:
                WorkingDots(reduceMotion: reduceMotion)
                Text("Transcribing").font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.85))
            case let .message(text, error):
                Image(systemName: error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(error ? Color.yellow : Color.green)
                Text(text).font(.system(size: 12, weight: .medium)).foregroundStyle(.white).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 38)
        .background(Capsule().fill(Color.black.opacity(0.85)))
        .overlay(Capsule().stroke(Color.white.opacity(0.14), lineWidth: 1))
        .fixedSize()
        .accessibilityElement(children: .combine)
    }
}

/// A small pill near the bottom of the screen under the pointer. It never takes focus: the text goes to the app
/// that had it before the shortcut.
final class DictationHUD {
    private let model = DictationHUDModel()
    private lazy var panel: NSPanel = {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 200, height: 40),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.contentView = NSHostingView(rootView: DictationHUDView(model: model))
        return panel
    }()

    private var hideGeneration = 0

    /// The pill rises this far as it fades in, and sinks back as it goes.
    private static let rise: CGFloat = 10
    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    func show(_ phase: DictationPhase) {
        hideGeneration += 1
        if case .listening = phase, !isListening { model.levels = Array(repeating: 0, count: DictationHUDModel.bars) }
        model.phase = phase
        let frame = place()
        let appearing = !panel.isVisible || panel.alphaValue < 1
        guard appearing, !reduceMotion else {
            panel.setFrame(frame, display: true)
            panel.alphaValue = 1
            panel.orderFrontRegardless()
            return
        }
        // Fades in from where it is: from below when it was hidden, or from mid-fade when it was on its way out.
        if !panel.isVisible {
            panel.alphaValue = 0
            panel.setFrame(frame.offsetBy(dx: 0, dy: -Self.rise), display: true)
        }
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.18
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.3, 1)
            panel.animator().alphaValue = 1
            panel.animator().setFrame(frame, display: true)
        }
    }

    /// Shows a message, then hides after `seconds`, unless something else was shown since.
    func flash(_ text: String, error: Bool = false, seconds: Double = 1.6) {
        show(.message(text, error: error))
        let generation = hideGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, self.hideGeneration == generation else { return }
            self.hide()
        }
    }

    func level(_ value: Float) {
        guard isListening else { return }
        model.push(value)
    }

    func hide() {
        hideGeneration += 1
        guard panel.isVisible else { return }
        guard !reduceMotion else { return panel.orderOut(nil) }
        let generation = hideGeneration
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.14
            context.timingFunction = CAMediaTimingFunction(name: .easeIn)
            panel.animator().alphaValue = 0
            panel.animator().setFrame(panel.frame.offsetBy(dx: 0, dy: -Self.rise / 2), display: true)
        }, completionHandler: { [weak self] in
            // Shown again while it faded: keep it.
            guard let self, self.hideGeneration == generation else { return }
            self.panel.orderOut(nil)
        })
    }

    private var isListening: Bool {
        switch model.phase {
        case .listening, .latched: return panel.isVisible
        default: return false
        }
    }

    /// Where the pill goes: bottom centre of the screen under the pointer, above the Dock.
    private func place() -> NSRect {
        guard let hosting = panel.contentView else { return panel.frame }
        hosting.layoutSubtreeIfNeeded()
        let size = hosting.fittingSize
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSRect(x: (area.midX - size.width / 2).rounded(), y: area.minY + 56, width: size.width, height: size.height)
    }
}
