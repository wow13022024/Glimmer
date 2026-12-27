import Foundation
import CoreGraphics
import ImageIO

// Match the Windows logo's 16% corner radius and CSS superellipse(1.35).
// Render the mask at each target size so even the tray icon has antialiased edges.
let radius = 0.16
let power = 2 / pow(2.0, 1.35)
let outline = CGMutablePath()
outline.move(to: CGPoint(x: 1, y: 1 - radius))
for quadrant in 0..<4 {
    let transform = CGAffineTransform(translationX: 0.5, y: 0.5)
        .rotated(by: Double(quadrant) * .pi / 2)
        .translatedBy(x: 0.5 - radius, y: 0.5 - radius)
    for step in 0...64 {
        let angle = Double(step) * .pi / 128
        let point = CGPoint(x: radius * pow(cos(angle), power),
                            y: radius * pow(sin(angle), power))
        outline.addLine(to: point.applying(transform))
    }
}
outline.closeSubpath()

let args = CommandLine.arguments
let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil)!
let artwork = CGImageSourceCreateImageAtIndex(source, 0, nil)!
let folder = URL(fileURLWithPath: args[2], isDirectory: true)
for size in args.dropFirst(3) {
    let side = Int(size)!
    let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8,
                            bytesPerRow: side * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.scaleBy(x: CGFloat(side), y: CGFloat(side))
    context.addPath(outline)
    context.clip()
    context.interpolationQuality = .high
    context.draw(artwork, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    let url = folder.appendingPathComponent("Icon-\(size).png")
    let output = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
    CGImageDestinationAddImage(output, context.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(output), "Failed to write \(url.path)")
}
