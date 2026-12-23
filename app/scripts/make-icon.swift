import AppKit

// Renders a 1024px app icon: a plain near-black rounded square with a white downward arrow.
let size = 1024.0
let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { _ in
    let tile = NSRect(x: 0, y: 0, width: size, height: size).insetBy(dx: 100, dy: 100)
    NSColor(white: 0.11, alpha: 1).setFill()
    NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185).fill()
    let config = NSImage.SymbolConfiguration(pointSize: 420, weight: .light)
        .applying(.init(paletteColors: [.white]))
    if let arrow = NSImage(systemSymbolName: "arrow.down", accessibilityDescription: nil)?
        .withSymbolConfiguration(config) {
        let s = arrow.size
        arrow.draw(in: NSRect(x: (size - s.width) / 2, y: (size - s.height) / 2, width: s.width, height: s.height))
    }
    return true
}
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8,
                           samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                           colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
