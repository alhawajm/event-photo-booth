import AppKit
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

func bitmap(_ width: Int, _ height: Int) -> CGContext {
    CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
              space: CGColorSpace(name: CGColorSpace.sRGB)!,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
}

func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(red: r, green: g, blue: b, alpha: alpha)
}

func text(_ value: String, at x: CGFloat, _ y: CGFloat, size: CGFloat, color: CGColor, in context: CGContext) {
    let attributed = NSAttributedString(string: value, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("HelveticaNeue-Bold" as CFString, size, nil),
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): color
    ])
    context.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(CTLineCreateWithAttributedString(attributed as CFAttributedString), context)
}

func png(_ image: CGImage, at url: URL) {
    let output = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, image, nil)
    precondition(CGImageDestinationFinalize(output))
}

let resources = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let sample = bitmap(1200, 1800)
let lavender = color(0.78, 0.71, 1)
let ink = color(0.10, 0.075, 0.19)
sample.setFillColor(ink)
sample.fill(CGRect(x: 0, y: 0, width: 1200, height: 172))
sample.fill(CGRect(x: 0, y: 172, width: 24, height: 1628))
sample.fill(CGRect(x: 1176, y: 172, width: 24, height: 1628))
sample.fill(CGRect(x: 24, y: 1776, width: 1152, height: 24))
sample.setStrokeColor(lavender)
sample.setLineWidth(3)
sample.stroke(CGRect(x: 39, y: 38, width: 1122, height: 1724))
sample.setLineWidth(8)
for (x, y, dx, dy) in [(54.0, 1739.0, 1.0, -1.0), (1146.0, 1739.0, -1.0, -1.0),
                      (54.0, 195.0, 1.0, 1.0), (1146.0, 195.0, -1.0, 1.0)] {
    sample.beginPath()
    sample.move(to: CGPoint(x: x + dx * 74, y: y))
    sample.addLine(to: CGPoint(x: x, y: y))
    sample.addLine(to: CGPoint(x: x, y: y + dy * 74))
    sample.strokePath()
}
text("PHOTO BOOTH", at: 77, 76, size: 51, color: lavender, in: sample)
sample.setFillColor(lavender)
sample.fillEllipse(in: CGRect(x: 1074, y: 80, width: 22, height: 22))
sample.setStrokeColor(lavender)
sample.setLineWidth(3)
sample.strokeEllipse(in: CGRect(x: 1063, y: 69, width: 44, height: 44))
png(sample.makeImage()!, at: resources.appending(path: "Sample Frame.png"))

let icon = bitmap(1024, 1024)
let tile = CGPath(roundedRect: CGRect(x: 98, y: 98, width: 828, height: 828), cornerWidth: 185, cornerHeight: 185, transform: nil)
icon.saveGState()
icon.addPath(tile)
icon.clip()
let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
                          colors: [color(0.31, 0.20, 0.52), ink] as CFArray, locations: [0, 1])!
icon.drawLinearGradient(gradient, start: CGPoint(x: 210, y: 905), end: CGPoint(x: 775, y: 100), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
icon.restoreGState()
icon.addPath(tile)
icon.setStrokeColor(color(0.72, 0.57, 0.95, 0.6))
icon.setLineWidth(6)
icon.strokePath()
icon.setStrokeColor(lavender)
icon.setLineWidth(25)
icon.setLineCap(.round)
icon.setLineJoin(.round)
for (x, y, dx, dy) in [(260.0, 742.0, 1.0, -1.0), (764.0, 742.0, -1.0, -1.0),
                      (260.0, 282.0, 1.0, 1.0), (764.0, 282.0, -1.0, 1.0)] {
    icon.beginPath()
    icon.move(to: CGPoint(x: x + dx * 104, y: y))
    icon.addLine(to: CGPoint(x: x, y: y))
    icon.addLine(to: CGPoint(x: x, y: y + dy * 104))
    icon.strokePath()
}
icon.setFillColor(lavender)
icon.fillEllipse(in: CGRect(x: 419, y: 419, width: 186, height: 186))
icon.setStrokeColor(lavender)
icon.setLineWidth(15)
icon.strokeEllipse(in: CGRect(x: 369, y: 369, width: 286, height: 286))
png(icon.makeImage()!, at: resources.appending(path: "AppIcon-1024.png"))
