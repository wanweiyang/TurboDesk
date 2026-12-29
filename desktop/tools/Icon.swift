// swift desktop/tools/Icon.swift /path/to/AppIcon.icns
import AppKit

private let space = CGColorSpace(name: CGColorSpace.sRGB)!

private func color(_ rgb: Int, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha)
}

private func draw(_ ctx: CGContext, pixels: Int) {
    // Design in top-left coordinates on the 1024 pt macOS icon grid.
    let scale = CGFloat(pixels) / 1024
    ctx.translateBy(x: 0, y: CGFloat(pixels))
    ctx.scaleBy(x: scale, y: -scale)
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
    func fill(_ path: CGPath, _ colors: [CGColor], from: CGPoint, to: CGPoint) {
        ctx.saveGState()
        ctx.addPath(path)
        ctx.clip()
        let gradient = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: nil)!
        ctx.drawLinearGradient(gradient, start: from, end: to,
                               options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        ctx.restoreGState()
    }

    // Continuous corners with a 100 pt transparent margin.
    let tile = CGMutablePath()
    tile.move(to: p(390, 100))
    tile.addLine(to: p(634, 100))
    tile.addCurve(to: p(924, 390), control1: p(862, 100), control2: p(924, 162))
    tile.addLine(to: p(924, 634))
    tile.addCurve(to: p(634, 924), control1: p(924, 862), control2: p(862, 924))
    tile.addLine(to: p(390, 924))
    tile.addCurve(to: p(100, 634), control1: p(162, 924), control2: p(100, 862))
    tile.addLine(to: p(100, 390))
    tile.addCurve(to: p(390, 100), control1: p(100, 162), control2: p(162, 100))
    tile.closeSubpath()
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -12 * scale), blur: 24 * scale,
                  color: color(0x030626, 0.32))
    ctx.setFillColor(color(0x121443))
    ctx.addPath(tile)
    ctx.fillPath()
    ctx.restoreGState()
    fill(tile, [color(0x38449D), color(0x191E59), color(0x0B1035)], from: p(290, 90), to: p(533, 890))

    ctx.addPath(tile)
    ctx.clip()
    let glow = CGGradient(colorsSpace: space, colors: [color(0x08EFDB, 0.43), color(0x126AFF, 0)] as CFArray,
                          locations: nil)!
    ctx.drawRadialGradient(glow, startCenter: p(842, 240), startRadius: 0,
                           endCenter: p(842, 240), endRadius: 511, options: [])
    ctx.setStrokeColor(color(0xCCF9FF, 0.21))
    ctx.setLineWidth(9)
    ctx.addPath(tile)
    ctx.strokePath()

    // A bent stream of light crosses behind the forward-leaning T.
    let wake = CGMutablePath()
    wake.move(to: p(173, 704))
    wake.addCurve(to: p(752, 427), control1: p(423, 652), control2: p(647, 532))
    wake.addQuadCurve(to: p(768, 441), control: p(776, 406))
    wake.addCurve(to: p(173, 704), control1: p(704, 659), control2: p(390, 716))
    fill(wake, [color(0x3A48FF), color(0x06C8FF), color(0x54FFDE)], from: p(204, 716), to: p(744, 455))

    let mark = CGMutablePath()
    mark.move(to: p(249, 436))
    mark.addQuadCurve(to: p(234, 405), control: p(211, 436))
    mark.addLine(to: p(297, 326))
    mark.addQuadCurve(to: p(352, 301), control: p(315, 301))
    mark.addLine(to: p(783, 276))
    mark.addQuadCurve(to: p(798, 306), control: p(820, 274))
    mark.addLine(to: p(732, 384))
    mark.addQuadCurve(to: p(686, 408), control: p(713, 406))
    mark.addLine(to: p(613, 413))
    mark.addLine(to: p(418, 757))
    mark.addQuadCurve(to: p(378, 744), control: p(385, 804))
    mark.addLine(to: p(457, 423))
    mark.closeSubpath()
    fill(mark, [color(0xFFFFFF), color(0xECFAFF), color(0x85EAFE)], from: p(465, 329), to: p(570, 721))
}

private func png(pixels: Int) throws -> Data {
    guard let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                              space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw CocoaError(.fileWriteUnknown)
    }
    draw(ctx, pixels: pixels)
    guard let image = ctx.makeImage(),
          let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        throw CocoaError(.fileWriteUnknown)
    }
    return data
}

private func buildIcon(at output: URL) throws {
    let fm = FileManager.default
    let iconset = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".iconset")
    try fm.createDirectory(at: iconset, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: iconset) }
    for size in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let name = "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"
            try png(pixels: size * scale).write(to: iconset.appendingPathComponent(name))
        }
    }
    try fm.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: true)
    let tool = Process()
    tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
    tool.arguments = ["-c", "icns", "-o", output.path, iconset.path]
    try tool.run()
    tool.waitUntilExit()
    guard tool.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }
}

guard CommandLine.arguments.count == 2, CommandLine.arguments[1].hasSuffix(".icns") else {
    fputs("Usage: swift desktop/tools/Icon.swift /path/to/AppIcon.icns\n", stderr)
    exit(64)
}
do {
    try buildIcon(at: URL(fileURLWithPath: CommandLine.arguments[1]))
} catch {
    fputs("Failed to generate TurboDesk icon: \(error)\n", stderr)
    exit(1)
}
