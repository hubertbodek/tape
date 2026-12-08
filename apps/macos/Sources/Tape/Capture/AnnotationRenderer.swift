import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Draws a screenshot with its annotations. The editor's canvas and the flattened image.png both come
/// from `draw`, so what the editor shows is what the clipboard and agents get.
///
/// Every context it draws into has the original's pixel coordinates with the origin at the top-left
/// corner (`flatten` sets that up; the editor's canvas is a flipped view scaled to fit).
enum AnnotationRenderer {
    /// What replaces the pixels under a blur or pixelate annotation.
    struct Patch {
        let image: CGImage
        let rect: CGRect
        let blocky: Bool
    }

    static let sRGB = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    /// image.png: the original with the annotations drawn in, cut to the crop.
    static func flatten(original: CGImage, document: AnnotationDocument) -> CGImage? {
        let visible = document.visible.integral.intersection(document.bounds)
        guard !visible.isNull, visible.width >= 1, visible.height >= 1,
              let context = CGContext(
                  data: nil, width: Int(visible.width), height: Int(visible.height), bitsPerComponent: 8, bytesPerRow: 0,
                  space: sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        context.translateBy(x: 0, y: visible.height)
        context.scaleBy(x: 1, y: -1)
        context.translateBy(x: -visible.minX, y: -visible.minY)
        draw(original: original, document: document, in: context)
        return context.makeImage()
    }

    /// The original, then the hidden areas, then the shapes: a shape is never hidden by a blur drawn later.
    /// `patch` lets the editor reuse the patches between redraws.
    static func draw(original: CGImage, document: AnnotationDocument, in context: CGContext, patch: ((Annotation) -> Patch?)? = nil) {
        drawImage(original, in: document.bounds, context: context)
        for item in document.items where item.isRedaction {
            guard let made = patch?(item) ?? self.patch(for: item, original: original, scale: document.scale) else { continue }
            context.saveGState()
            // Copy, not blend: where the original is see-through (a window's round corners), nothing of it may show through.
            context.setBlendMode(.copy)
            context.interpolationQuality = made.blocky ? .none : .high
            drawImage(made.image, in: made.rect, context: context)
            context.restoreGState()
        }
        for item in document.items where !item.isRedaction { drawShape(item, in: context) }
    }

    // MARK: Hidden areas

    /// The side of one pixelate block, in pixels: 12 points of the display the screenshot came from.
    static func blockSize(scale: Double?) -> Int { max(4, Int((12 * (scale ?? 2)).rounded())) }
    /// How many pixels a blur averages into one sample: 10 points.
    static func blurStep(scale: Double?) -> Int { max(4, Int((10 * (scale ?? 2)).rounded())) }

    /// The replacement for the pixels under a blur or pixelate annotation: the area shrunk until each
    /// sample is the average of a block of the original, then stretched back when drawn. The detail
    /// is gone from the patch itself, so the flattened picture cannot give it back.
    static func patch(for annotation: Annotation, original: CGImage, scale: Double?) -> Patch? {
        let rect: CGRect, step: Int, blocky: Bool
        switch annotation {
        case let .pixelate(r): (rect, step, blocky) = (r, blockSize(scale: scale), true)
        case let .blur(r): (rect, step, blocky) = (r, blurStep(scale: scale), false)
        default: return nil
        }
        let area = rect.standardized.integral.intersection(CGRect(x: 0, y: 0, width: original.width, height: original.height))
        guard !area.isNull, area.width >= 1, area.height >= 1, let source = original.cropping(to: area) else { return nil }
        // A blur keeps at least two samples a side, or a small one would be a flat block.
        let least = blocky ? 1 : 2
        let columns = max(least, Int((area.width / Double(step)).rounded(.up)))
        let rows = max(least, Int((area.height / Double(step)).rounded(.up)))
        guard let small = CGContext(
            data: nil, width: columns, height: rows, bitsPerComponent: 8, bytesPerRow: 0,
            space: sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        small.interpolationQuality = .high
        small.draw(source, in: CGRect(x: 0, y: 0, width: columns, height: rows))
        guard let image = small.makeImage() else { return nil }
        return Patch(image: image, rect: area, blocky: blocky)
    }

    // MARK: Shapes

    private static func drawShape(_ annotation: Annotation, in context: CGContext) {
        context.saveGState()
        defer { context.restoreGState() }
        switch annotation {
        case let .arrow(from, to, color, width):
            let dx = to.x - from.x, dy = to.y - from.y
            let length = hypot(dx, dy)
            guard length > 0 else { return }
            let ux = dx / length, uy = dy / length
            let head = min(length, max(width * 4.5, 12))
            let base = CGPoint(x: to.x - ux * head, y: to.y - uy * head)
            context.setStrokeColor(color.cgColor)
            context.setFillColor(color.cgColor)
            context.setLineWidth(width)
            context.setLineCap(.round)
            if length > head {
                context.move(to: from)
                // Into the head a little, so no gap shows where they meet.
                context.addLine(to: CGPoint(x: base.x + ux * min(1, head / 2), y: base.y + uy * min(1, head / 2)))
                context.strokePath()
            }
            let half = head * 0.42
            context.move(to: to)
            context.addLine(to: CGPoint(x: base.x - uy * half, y: base.y + ux * half))
            context.addLine(to: CGPoint(x: base.x + uy * half, y: base.y - ux * half))
            context.closePath()
            context.fillPath()
        case let .rectangle(rect, color, width):
            context.setStrokeColor(color.cgColor)
            context.setLineWidth(width)
            context.setLineJoin(.round)
            context.stroke(rect.standardized)
        case let .text(origin, text, color, size):
            drawText(text, at: origin, color: color, size: size, in: context)
        case .blur, .pixelate:
            break
        }
    }

    // MARK: Text

    static func font(size: Double) -> CTFont {
        CTFontCreateUIFontForLanguage(.emphasizedSystem, size, nil) ?? CTFontCreateWithName("Helvetica-Bold" as CFString, size, nil)
    }

    private static func lineHeight(_ font: CTFont) -> Double {
        (CTFontGetAscent(font) + CTFontGetDescent(font) + CTFontGetLeading(font)).rounded(.up)
    }

    private static func line(_ text: String, attributes: [CFString: Any]) -> CTLine {
        let keyed = Dictionary(uniqueKeysWithValues: attributes.map { (NSAttributedString.Key($0.key as String), $0.value) })
        return CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: keyed))
    }

    /// The box a text annotation takes, in pixels.
    static func textSize(_ text: String, size: Double) -> CGSize {
        let font = font(size: size)
        let lines = text.components(separatedBy: "\n")
        let width = lines.map { CTLineGetTypographicBounds(line($0, attributes: [kCTFontAttributeName: font]), nil, nil, nil) }.max() ?? 0
        return CGSize(width: max(width.rounded(.up), size / 2), height: lineHeight(font) * Double(lines.count))
    }

    /// The text with an outline of the opposite lightness, so it reads on any background.
    private static func drawText(_ text: String, at origin: CGPoint, color: AnnotationColor, size: Double, in context: CGContext) {
        let font = font(size: size)
        let height = lineHeight(font)
        let ascent = CTFontGetAscent(font)
        // The context's y grows downward; glyphs are flipped back upright.
        context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        context.setLineJoin(.round)
        for (index, text) in text.components(separatedBy: "\n").enumerated() {
            let baseline = CGPoint(x: origin.x, y: origin.y + ascent + Double(index) * height)
            let outline = line(text, attributes: [
                kCTFontAttributeName: font, kCTStrokeColorAttributeName: color.halo, kCTStrokeWidthAttributeName: 14.0,
            ])
            context.textPosition = baseline
            CTLineDraw(outline, context)
            let fill = line(text, attributes: [kCTFontAttributeName: font, kCTForegroundColorAttributeName: color.cgColor])
            context.textPosition = baseline
            CTLineDraw(fill, context)
        }
    }

    // MARK: Images

    /// Draws `image` upright into `rect` of a context whose y grows downward.
    static func drawImage(_ image: CGImage, in rect: CGRect, context: CGContext) {
        context.saveGState()
        context.translateBy(x: rect.minX, y: rect.maxY)
        context.scaleBy(x: 1, y: -1)
        context.draw(image, in: CGRect(origin: .zero, size: rect.size))
        context.restoreGState()
    }
}

enum PNG {
    /// `scale` (pixels per point) is written as the resolution, so the picture opens at its size on screen.
    static func encode(_ image: CGImage, scale: Double? = nil) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        var properties: [CFString: Any] = [:]
        if let scale, scale > 0 {
            properties[kCGImagePropertyDPIWidth] = 72 * scale
            properties[kCGImagePropertyDPIHeight] = 72 * scale
        }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    static func decode(_ data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }
}
