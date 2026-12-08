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
    static let bars = 9
    @Published var phase: DictationPhase = .listening
    @Published var levels: [CGFloat] = Array(repeating: 0, count: DictationHUDModel.bars)

    func push(_ level: Float) {
        levels.removeFirst()
        levels.append(CGFloat(level))
    }
}

struct DictationHUDView: View {
    @ObservedObject var model: DictationHUDModel

    var body: some View {
        HStack(spacing: 10) {
            switch model.phase {
            case .listening, .latched:
                Circle().fill(Color.red).frame(width: 8, height: 8)
                HStack(alignment: .center, spacing: 3) {
                    ForEach(Array(model.levels.enumerated()), id: \.offset) { _, level in
                        Capsule()
                            .fill(Color.white.opacity(0.9))
                            .frame(width: 3, height: max(3, 20 * level))
                    }
                }
                .frame(height: 20)
                .animation(.linear(duration: 0.08), value: model.levels)
                if case let .latched(label) = model.phase {
                    Text("\(label) to finish").font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.75))
                }
                Text("esc").font(.system(size: 10, weight: .semibold, design: .rounded)).foregroundStyle(.white.opacity(0.5))
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .overlay(RoundedRectangle(cornerRadius: 3).stroke(Color.white.opacity(0.3), lineWidth: 1))
            case .transcribing:
                ProgressView().controlSize(.small).tint(.white)
                Text("Transcribing").font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.85))
            case let .message(text, error):
                Image(systemName: error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(error ? Color.yellow : Color.green)
                Text(text).font(.system(size: 12, weight: .medium)).foregroundStyle(.white).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 36)
        .background(Capsule().fill(Color.black.opacity(0.82)))
        .overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 1))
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

    func show(_ phase: DictationPhase) {
        hideGeneration += 1
        if case .listening = phase, !isListening { model.levels = Array(repeating: 0, count: DictationHUDModel.bars) }
        model.phase = phase
        place()
        panel.orderFrontRegardless()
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
        panel.orderOut(nil)
    }

    private var isListening: Bool {
        switch model.phase {
        case .listening, .latched: return panel.isVisible
        default: return false
        }
    }

    private func place() {
        guard let hosting = panel.contentView else { return }
        hosting.layoutSubtreeIfNeeded()
        let size = hosting.fittingSize
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        panel.setFrame(NSRect(x: area.midX - size.width / 2, y: area.minY + 56, width: size.width, height: size.height), display: true)
    }
}
