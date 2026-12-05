// Renders Tape's bitmap icons from the mark's geometry (assets/brand/tape-mark.svg):
//   apps/macos/Resources/AppIcon.icns          the app icon: ink squircle, white roll, red hub
//   apps/extension/icons/{16,32,48,128}.png    the extension tile, idle
//   apps/extension/icons/rec-{16,32,48,128}.png the extension tile while recording (red tile, ink hub)
// Run from the repo root after changing the mark:  swift assets/brand/render-icons.swift
import AppKit

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let ink = CGColor(srgbRed: 0x11 / 255, green: 0x11 / 255, blue: 0x11 / 255, alpha: 1)
let white = CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
let lamp = CGColor(srgbRed: 0xE5 / 255, green: 0x34 / 255, blue: 0x2B / 255, alpha: 1)
let lampOnInk = CGColor(srgbRed: 0xFF / 255, green: 0x4A / 255, blue: 0x3D / 255, alpha: 1)

/// The roll on the 32-unit master grid, y down like the SVG: ring r 7.5, stroke 5, centre (13, 16);
/// tail 17 × 5 from the ring's centre line to the right; hub r 2.25. The drawing spans x 3…30, y 6…26.
struct Mark {
    var cx = 13.0, cy = 16.0, r = 7.5, stroke = 5.0, tailEnd = 30.0, tailTop = 21.0, hub = 2.25
    var minX = 3.0, minY = 6.0, maxX = 30.0, maxY = 26.0
    static let master = Mark()
    /// Hand-hinted for a 16 px tile, where the master's hub would vanish. Coordinates are tile pixels.
    static let tile16 = Mark(cx: 6.5, cy: 7.5, r: 3.5, stroke: 2, tailEnd: 13.5, tailTop: 10, hub: 1.1, minX: 2, minY: 3, maxX: 13.5, maxY: 12)
}

func png(_ size: Int, _ draw: (CGContext, Double) -> Void) -> Data {
    let ctx = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    // Flip so drawing code uses the SVG's y-down coordinates.
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: 1, y: -1)
    ctx.setShouldAntialias(true)
    draw(ctx, Double(size))
    let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    return rep.representation(using: .png, properties: [:])!
}

/// Draws `m` scaled by `s` with its drawing box centred on (x, y).
func drawMark(_ ctx: CGContext, _ m: Mark, scale s: Double, centerX x: Double, centerY y: Double, body: CGColor, hub: CGColor?) {
    let ox = x - (m.minX + m.maxX) / 2 * s
    let oy = y - (m.minY + m.maxY) / 2 * s
    func p(_ v: Double, _ o: Double) -> CGFloat { CGFloat(o + v * s) }
    ctx.setStrokeColor(body)
    ctx.setFillColor(body)
    ctx.setLineWidth(CGFloat(m.stroke * s))
    ctx.strokeEllipse(in: CGRect(x: p(m.cx - m.r, ox), y: p(m.cy - m.r, oy), width: CGFloat(2 * m.r * s), height: CGFloat(2 * m.r * s)))
    let tailBottom = m.cy + m.r + m.stroke / 2
    ctx.fill(CGRect(x: p(m.cx, ox), y: p(m.tailTop, oy), width: CGFloat((m.tailEnd - m.cx) * s), height: CGFloat((tailBottom - m.tailTop) * s)))
    if let hub {
        ctx.setFillColor(hub)
        ctx.fillEllipse(in: CGRect(x: p(m.cx - m.hub, ox), y: p(m.cy - m.hub, oy), width: CGFloat(2 * m.hub * s), height: CGFloat(2 * m.hub * s)))
    }
}

func roundedRect(_ ctx: CGContext, _ rect: CGRect, radius: Double, fill: CGColor) {
    ctx.setFillColor(fill)
    ctx.addPath(CGPath(roundedRect: rect, cornerWidth: CGFloat(radius), cornerHeight: CGFloat(radius), transform: nil))
    ctx.fillPath()
}

func write(_ data: Data, _ path: String) {
    let url = root.appendingPathComponent(path)
    try! FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try! data.write(to: url)
    print("wrote \(path)")
}

// Extension tile: the whole canvas is the tile, corners at 22 %.
for size in [16, 32, 48, 128] {
    for recording in [false, true] {
        let data = png(size) { ctx, s in
            roundedRect(ctx, CGRect(x: 0, y: 0, width: s, height: s), radius: s * 0.22, fill: recording ? lamp : ink)
            let hub = recording ? ink : lamp
            if size == 16 {
                drawMark(ctx, .tile16, scale: 1, centerX: 8, centerY: 8, body: white, hub: hub)
            } else {
                // The roll fills about two thirds of the tile's width.
                drawMark(ctx, .master, scale: s * 0.66 / 27, centerX: s / 2, centerY: s / 2, body: white, hub: hub)
            }
        }
        write(data, "apps/extension/icons/\(recording ? "rec-" : "")\(size).png")
    }
}

// App icon on Apple's macOS grid: an 824 pt rounded square inset 100 pt in a 1024 canvas.
let iconset = FileManager.default.temporaryDirectory.appendingPathComponent("Tape-\(UUID().uuidString).iconset")
try! FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
for (name, size) in [
    ("16x16", 16), ("16x16@2x", 32), ("32x32", 32), ("32x32@2x", 64), ("128x128", 128),
    ("128x128@2x", 256), ("256x256", 256), ("256x256@2x", 512), ("512x512", 512), ("512x512@2x", 1024),
] {
    let data = png(size) { ctx, s in
        let k = s / 1024
        roundedRect(ctx, CGRect(x: 100 * k, y: 100 * k, width: 824 * k, height: 824 * k), radius: 185 * k, fill: ink)
        drawMark(ctx, .master, scale: 824 * k * 0.58 / 27, centerX: s / 2, centerY: s / 2, body: white, hub: size >= 32 ? lampOnInk : nil)
    }
    try! data.write(to: iconset.appendingPathComponent("icon_\(name).png"))
}
let icns = root.appendingPathComponent("apps/macos/Resources/AppIcon.icns")
try! FileManager.default.createDirectory(at: icns.deletingLastPathComponent(), withIntermediateDirectories: true)
let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["-c", "icns", iconset.path, "-o", icns.path]
try! iconutil.run()
iconutil.waitUntilExit()
try? FileManager.default.removeItem(at: iconset)
print(iconutil.terminationStatus == 0 ? "wrote apps/macos/Resources/AppIcon.icns" : "iconutil failed")
