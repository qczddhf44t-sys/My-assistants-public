import AppKit
import Foundation

let sageLight = NSColor(calibratedRed: 0x8A/255, green: 0x98/255, blue: 0x76/255, alpha: 1)
let sageDark  = NSColor(calibratedRed: 0x5D/255, green: 0x6A/255, blue: 0x4D/255, alpha: 1)
let goldLight = NSColor(calibratedRed: 0xFF/255, green: 0xE0/255, blue: 0x8A/255, alpha: 1)
let goldDark  = NSColor(calibratedRed: 0xE0/255, green: 0xB0/255, blue: 0x4A/255, alpha: 1)
let halo      = NSColor(calibratedRed: 0xF7/255, green: 0xF7/255, blue: 0xF5/255, alpha: 0.14)

func drawIcon(size: CGFloat, maskable: Bool) -> NSImage {
    return NSImage(size: NSSize(width: size, height: size), flipped: true) { rect in
        guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
        let bg = CGGradient(
            colorsSpace: CGColorSpaceCreateDeviceRGB(),
            colors: [sageLight.cgColor, sageDark.cgColor] as CFArray,
            locations: [0, 1]
        )!
        ctx.drawRadialGradient(
            bg,
            startCenter: CGPoint(x: size * 0.38, y: size * 0.32),
            startRadius: 0,
            endCenter: CGPoint(x: size * 0.50, y: size * 0.52),
            endRadius: size * 0.85,
            options: [.drawsAfterEndLocation]
        )

        ctx.saveGState()
        if maskable {
            // Keep glyph + accent inside the typical 80% maskable safe zone.
            ctx.translateBy(x: size * 0.5, y: size * 0.5)
            ctx.scaleBy(x: 0.72, y: 0.72)
            ctx.translateBy(x: -size * 0.5, y: -size * 0.5)
        }

        let s = size / 1024
        halo.setFill()
        ctx.fillEllipse(in: CGRect(x: (512 - 300) * s, y: (486 - 300) * s, width: 600 * s, height: 600 * s))

        let a = NSBezierPath()
        func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: x * s, y: y * s) }
        a.move(to: pt(300, 650))
        a.curve(to: pt(492, 170), controlPoint1: pt(356, 473), controlPoint2: pt(420, 313))
        a.curve(to: pt(554, 170), controlPoint1: pt(505, 145), controlPoint2: pt(541, 145))
        a.curve(to: pt(746, 650), controlPoint1: pt(626, 313), controlPoint2: pt(690, 473))
        a.curve(to: pt(710, 700), controlPoint1: pt(754, 675), controlPoint2: pt(736, 700))
        a.line(to: pt(627, 700))
        a.line(to: pt(594, 595))
        a.line(to: pt(451, 595))
        a.line(to: pt(417, 700))
        a.line(to: pt(335, 700))
        a.curve(to: pt(300, 650), controlPoint1: pt(309, 700), controlPoint2: pt(291, 675))
        a.close()
        a.move(to: pt(491, 468))
        a.line(to: pt(553, 468))
        a.line(to: pt(522, 364))
        a.close()
        a.windingRule = .evenOdd
        NSColor.white.setFill()
        a.fill()

        let goldRect = CGRect(x: (744 - 66) * s, y: (280 - 66) * s, width: 132 * s, height: 132 * s)
        let gold = CGGradient(
            colorsSpace: CGColorSpaceCreateDeviceRGB(),
            colors: [goldLight.cgColor, goldDark.cgColor] as CFArray,
            locations: [0, 1]
        )!
        ctx.addEllipse(in: goldRect)
        ctx.clip()
        ctx.drawRadialGradient(
            gold,
            startCenter: CGPoint(x: goldRect.midX - goldRect.width * 0.15, y: goldRect.midY - goldRect.height * 0.2),
            startRadius: 0,
            endCenter: CGPoint(x: goldRect.midX, y: goldRect.midY),
            endRadius: goldRect.width * 0.55,
            options: [.drawsAfterEndLocation]
        )
        ctx.restoreGState()
        return true
    }
}

func writePNG(_ image: NSImage, to path: URL, size: Int) throws {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    rep.size = NSSize(width: size, height: size)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSColor.clear.setFill()
    NSRect(x: 0, y: 0, width: size, height: size).fill()
    image.draw(
        in: NSRect(x: 0, y: 0, width: size, height: size),
        from: .zero,
        operation: .sourceOver,
        fraction: 1
    )
    NSGraphicsContext.restoreGraphicsState()
    guard let data = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "render-icons", code: 1)
    }
    try data.write(to: path, options: .atomic)
}

var outDir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
var i = 1
let args = CommandLine.arguments
while i < args.count {
    if args[i] == "--out" && i + 1 < args.count {
        outDir = URL(fileURLWithPath: args[i + 1], isDirectory: true)
        i += 2
    } else {
        i += 1
    }
}
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let regular = [
    ("icon-1024.png", 1024, false),
    ("icon-512.png", 512, false),
    ("icon-192.png", 192, false),
    ("apple-touch-icon.png", 180, false),
    ("icon-maskable-512.png", 512, true),
    ("icon-maskable-192.png", 192, true),
]
for (name, size, maskable) in regular {
    let image = drawIcon(size: CGFloat(size * 2), maskable: maskable) // 2x supersample
    try writePNG(image, to: outDir.appendingPathComponent(name), size: size)
    fputs("wrote \(name)\n", stderr)
}
