import CoreGraphics
import Foundation

/// What the editor drew on a screenshot, as data: annotations.json next to original.png
/// (AnnotationsFile in apps/daemon/src/core/types.ts). Coordinates are pixels of the original, with
/// the origin at its top-left corner. The flattened image.png is rendered from this and the original,
/// so a saved screenshot can be opened and changed again.
struct AnnotationDocument: Codable, Equatable {
    var version = 1
    /// Pixels of original.png.
    var width: Int
    var height: Int
    /// Pixels per point of the display it was taken on.
    var scale: Double?
    /// The part of the original that image.png keeps; nil for all of it.
    var crop: CGRect?
    var items: [Annotation] = []

    var bounds: CGRect { CGRect(x: 0, y: 0, width: width, height: height) }
    var isEmpty: Bool { items.isEmpty && crop == nil }
    /// What image.png shows: the crop, or the whole original.
    var visible: CGRect { crop ?? bounds }

    enum CodingKeys: String, CodingKey { case version, width, height, scale, crop, items }

    init(width: Int, height: Int, scale: Double? = nil, crop: CGRect? = nil, items: [Annotation] = []) {
        self.width = width
        self.height = height
        self.scale = scale
        self.crop = crop
        self.items = items
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decode(Int.self, forKey: .version)
        guard version == 1 else {
            throw DecodingError.dataCorruptedError(forKey: .version, in: c, debugDescription: "annotations version \(version) is newer than this Tape")
        }
        width = try c.decode(Int.self, forKey: .width)
        height = try c.decode(Int.self, forKey: .height)
        scale = try c.decodeIfPresent(Double.self, forKey: .scale)
        crop = try c.decodeIfPresent(PixelRect.self, forKey: .crop)?.cgRect
        items = try c.decode([Annotation].self, forKey: .items)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(version, forKey: .version)
        try c.encode(width, forKey: .width)
        try c.encode(height, forKey: .height)
        try c.encodeIfPresent(scale, forKey: .scale)
        // An explicit null, as the daemon stores it.
        if let crop { try c.encode(PixelRect(crop), forKey: .crop) } else { try c.encodeNil(forKey: .crop) }
        try c.encode(items, forKey: .items)
    }
}

enum Annotation: Equatable {
    case arrow(from: CGPoint, to: CGPoint, color: AnnotationColor, width: Double)
    case rectangle(rect: CGRect, color: AnnotationColor, width: Double)
    case text(origin: CGPoint, text: String, color: AnnotationColor, size: Double)
    /// Hides what is under it: the flattened picture holds no original pixels there.
    case blur(rect: CGRect)
    case pixelate(rect: CGRect)

    var isRedaction: Bool {
        switch self {
        case .blur, .pixelate: true
        default: false
        }
    }

    /// The same annotation moved by (dx, dy) pixels.
    func moved(dx: Double, dy: Double) -> Annotation {
        switch self {
        case let .arrow(from, to, color, width):
            .arrow(from: CGPoint(x: from.x + dx, y: from.y + dy), to: CGPoint(x: to.x + dx, y: to.y + dy), color: color, width: width)
        case let .rectangle(rect, color, width): .rectangle(rect: rect.offsetBy(dx: dx, dy: dy), color: color, width: width)
        case let .text(origin, text, color, size): .text(origin: CGPoint(x: origin.x + dx, y: origin.y + dy), text: text, color: color, size: size)
        case let .blur(rect): .blur(rect: rect.offsetBy(dx: dx, dy: dy))
        case let .pixelate(rect): .pixelate(rect: rect.offsetBy(dx: dx, dy: dy))
        }
    }

    /// The box around what is drawn. `textSize` measures a text annotation (the renderer does it).
    func frame(textSize: (String, Double) -> CGSize) -> CGRect {
        switch self {
        case let .arrow(from, to, _, width):
            CGRect(x: min(from.x, to.x), y: min(from.y, to.y), width: abs(to.x - from.x), height: abs(to.y - from.y)).insetBy(dx: -2 * width, dy: -2 * width)
        case let .rectangle(rect, _, width): rect.insetBy(dx: -width / 2, dy: -width / 2)
        case let .text(origin, text, _, size): CGRect(origin: origin, size: textSize(text, size))
        case let .blur(rect), let .pixelate(rect): rect
        }
    }

    /// Whether a click at `point` lands on the annotation, with `slop` pixels of tolerance: on the
    /// line of an arrow, on the border of a rectangle, anywhere inside a text or a hidden area.
    func hit(_ point: CGPoint, slop: Double, textSize: (String, Double) -> CGSize) -> Bool {
        switch self {
        case let .arrow(from, to, _, width):
            return Self.distance(from: point, toSegment: from, to) <= max(width, slop)
        case let .rectangle(rect, _, width):
            let reach = max(width / 2, slop)
            return rect.insetBy(dx: -reach, dy: -reach).contains(point) && !rect.insetBy(dx: reach, dy: reach).contains(point)
        case .text, .blur, .pixelate:
            return frame(textSize: textSize).insetBy(dx: -slop, dy: -slop).contains(point)
        }
    }

    static func distance(from p: CGPoint, toSegment a: CGPoint, _ b: CGPoint) -> Double {
        let dx = b.x - a.x, dy = b.y - a.y
        let lengthSquared = dx * dx + dy * dy
        guard lengthSquared > 0 else { return hypot(p.x - a.x, p.y - a.y) }
        let t = max(0, min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared))
        return hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
    }
}

extension AnnotationDocument {
    /// The topmost annotation under `point`. Drawn shapes lie above hidden areas, as they are rendered.
    func topItem(at point: CGPoint, slop: Double, textSize: (String, Double) -> CGSize) -> Int? {
        let hits = items.indices.filter { items[$0].hit(point, slop: slop, textSize: textSize) }
        return hits.last { !items[$0].isRedaction } ?? hits.last
    }
}

/// A colour as "#rrggbb", the way annotations.json stores it.
struct AnnotationColor: Equatable, Codable {
    let hex: String

    static let red = AnnotationColor(hex: "#ff3b30")
    static let yellow = AnnotationColor(hex: "#ffcc00")
    static let green = AnnotationColor(hex: "#34c759")
    static let blue = AnnotationColor(hex: "#0a84ff")
    static let black = AnnotationColor(hex: "#111111")
    static let white = AnnotationColor(hex: "#ffffff")
    static let palette: [AnnotationColor] = [.red, .yellow, .green, .blue, .black, .white]

    init(hex: String) { self.hex = hex.lowercased() }

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self).lowercased()
        guard raw.count == 7, raw.hasPrefix("#"), UInt32(raw.dropFirst(), radix: 16) != nil else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not a #rrggbb colour: \(raw)"))
        }
        hex = raw
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(hex)
    }

    /// Red, green and blue from 0 to 1.
    var components: (red: Double, green: Double, blue: Double) {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0
        return (Double((value >> 16) & 0xff) / 255, Double((value >> 8) & 0xff) / 255, Double(value & 0xff) / 255)
    }

    var cgColor: CGColor {
        let c = components
        return CGColor(srgbRed: c.red, green: c.green, blue: c.blue, alpha: 1)
    }

    /// Black or white, whichever a text of this colour reads against.
    var halo: CGColor {
        let c = components
        let luminance = 0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue
        return luminance > 0.6 ? CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.75) : CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.9)
    }
}

// MARK: JSON shapes

private struct PixelPoint: Codable {
    let x: Double, y: Double
    init(_ p: CGPoint) { x = p.x; y = p.y }
    var cgPoint: CGPoint { CGPoint(x: x, y: y) }
}

private struct PixelRect: Codable {
    let x: Double, y: Double, width: Double, height: Double
    init(_ r: CGRect) { x = r.minX; y = r.minY; width = r.width; height = r.height }
    var cgRect: CGRect { CGRect(x: x, y: y, width: width, height: height) }
}

extension Annotation: Codable {
    private enum Kind: String, Codable { case arrow, rectangle, text, blur, pixelate }
    private enum CodingKeys: String, CodingKey { case type, from, to, rect, origin, text, color, width, size }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(Kind.self, forKey: .type) {
        case .arrow:
            self = .arrow(
                from: try c.decode(PixelPoint.self, forKey: .from).cgPoint, to: try c.decode(PixelPoint.self, forKey: .to).cgPoint,
                color: try c.decode(AnnotationColor.self, forKey: .color), width: try c.decode(Double.self, forKey: .width))
        case .rectangle:
            self = .rectangle(
                rect: try c.decode(PixelRect.self, forKey: .rect).cgRect, color: try c.decode(AnnotationColor.self, forKey: .color),
                width: try c.decode(Double.self, forKey: .width))
        case .text:
            self = .text(
                origin: try c.decode(PixelPoint.self, forKey: .origin).cgPoint, text: try c.decode(String.self, forKey: .text),
                color: try c.decode(AnnotationColor.self, forKey: .color), size: try c.decode(Double.self, forKey: .size))
        case .blur: self = .blur(rect: try c.decode(PixelRect.self, forKey: .rect).cgRect)
        case .pixelate: self = .pixelate(rect: try c.decode(PixelRect.self, forKey: .rect).cgRect)
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .arrow(from, to, color, width):
            try c.encode(Kind.arrow, forKey: .type)
            try c.encode(PixelPoint(from), forKey: .from)
            try c.encode(PixelPoint(to), forKey: .to)
            try c.encode(color, forKey: .color)
            try c.encode(width, forKey: .width)
        case let .rectangle(rect, color, width):
            try c.encode(Kind.rectangle, forKey: .type)
            try c.encode(PixelRect(rect), forKey: .rect)
            try c.encode(color, forKey: .color)
            try c.encode(width, forKey: .width)
        case let .text(origin, text, color, size):
            try c.encode(Kind.text, forKey: .type)
            try c.encode(PixelPoint(origin), forKey: .origin)
            try c.encode(text, forKey: .text)
            try c.encode(color, forKey: .color)
            try c.encode(size, forKey: .size)
        case let .blur(rect):
            try c.encode(Kind.blur, forKey: .type)
            try c.encode(PixelRect(rect), forKey: .rect)
        case let .pixelate(rect):
            try c.encode(Kind.pixelate, forKey: .type)
            try c.encode(PixelRect(rect), forKey: .rect)
        }
    }
}

/// Undo and redo for the editor. The document is a value, so a step back is the document as it was.
struct EditHistory: Equatable {
    private(set) var current: AnnotationDocument
    private var past: [AnnotationDocument] = []
    private var future: [AnnotationDocument] = []

    init(_ document: AnnotationDocument) { current = document }

    var canUndo: Bool { !past.isEmpty }
    var canRedo: Bool { !future.isEmpty }

    /// Applies one edit as one undo step. An edit that changes nothing is no step.
    mutating func apply(_ edit: (inout AnnotationDocument) -> Void) {
        var next = current
        edit(&next)
        guard next != current else { return }
        past.append(current)
        current = next
        future.removeAll()
    }

    mutating func undo() {
        guard let previous = past.popLast() else { return }
        future.append(current)
        current = previous
    }

    mutating func redo() {
        guard let next = future.popLast() else { return }
        past.append(current)
        current = next
    }
}
