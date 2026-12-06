import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum Composition {
    static func artworkExtension(_ data: Data) throws -> String {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let type = CGImageSourceGetType(source),
              transformedImage(from: source, maxPixels: 512) != nil else {
            throw BoothError.message("Choose a readable PNG or JPEG design.")
        }
        if type as String == UTType.png.identifier { return "png" }
        if type as String == UTType.jpeg.identifier { return "jpg" }
        throw BoothError.message("Choose a PNG or JPEG design.")
    }

    static func validatePNG(_ data: Data) throws {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == UTType.png.identifier,
              let image = transformedImage(from: source, maxPixels: 1024) else {
            throw BoothError.message("Choose a readable PNG frame.")
        }
        switch image.alphaInfo {
        case .first, .last, .premultipliedFirst, .premultipliedLast: break
        default: throw BoothError.message("The PNG needs an alpha channel so the photo can show through.")
        }
    }

    static func image(_ url: URL, maxPixels: Int) throws -> CGImage {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = transformedImage(from: source, maxPixels: maxPixels) else {
            throw BoothError.message("Could not read \(url.lastPathComponent).")
        }
        return image
    }

    private static func transformedImage(from source: CGImageSource, maxPixels: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary)
    }

    static func imageSize(_ url: URL) throws -> CGSize {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else {
            throw BoothError.message("Could not read the resolution of \(url.lastPathComponent).")
        }
        let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
        return (5...8).contains(orientation) ? CGSize(width: height, height: width) : CGSize(width: width, height: height)
    }

    static func placement(_ source: CGSize, in canvas: CGRect, fill: Bool, zoom: Double = 1,
                          panX: Double = 0, panY: Double = 0) -> CGRect {
        let scaleX = canvas.width / source.width
        let scaleY = canvas.height / source.height
        let scale = (fill ? max(scaleX, scaleY) : min(scaleX, scaleY)) * zoom
        let width = source.width * scale
        let height = source.height * scale
        let overflowX = max(0, (width - canvas.width) / 2)
        let overflowY = max(0, (height - canvas.height) / 2)
        return CGRect(x: canvas.midX - width / 2 + overflowX * panX,
                      y: canvas.midY - height / 2 + overflowY * panY,
                      width: width, height: height)
    }

    static func render(_ photo: CGImage, frame: CGImage?, template: EventTemplate,
                       previewLimit: Int? = nil) throws -> CGImage {
        try renderPage([photo], artwork: frame, template: template, previewLimit: previewLimit)
    }

    static func renderPage(_ photos: [CGImage?], artwork frame: CGImage?, template: EventTemplate,
                           previewLimit: Int? = nil) throws -> CGImage {
        guard template.paper.isValid else { throw BoothError.message("Invalid template paper size.") }
        let canvas = template.canvas
        let fullWidth = Int((canvas.width * 300 / 72).rounded())
        let fullHeight = Int((canvas.height * 300 / 72).rounded())
        let ratio = min(1, Double(previewLimit ?? max(fullWidth, fullHeight)) / Double(max(fullWidth, fullHeight)))
        let width = max(1, Int((Double(fullWidth) * ratio).rounded()))
        let height = max(1, Int((Double(fullHeight) * ratio).rounded()))
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: colorSpace,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw BoothError.message("Could not allocate the composition.")
        }
        context.interpolationQuality = .high
        context.scaleBy(x: Double(width) / Double(fullWidth), y: Double(height) / Double(fullHeight))
        let bounds = CGRect(x: 0, y: 0, width: fullWidth, height: fullHeight)
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(bounds)
        let slots = template.photoSlots
        let artwork = frame.map {
            placement(CGSize(width: $0.width, height: $0.height), in: bounds, fill: template.frameFit == .fill)
        } ?? bounds
        if template.artworkBehindPhotos == true, let frame { context.draw(frame, in: artwork) }
        if slots.isEmpty {
            if let photo = photos.first ?? nil {
                drawPhoto(photo, in: bounds, crop: template.crop, context: context)
            }
        } else {
            for (slot, photo) in zip(slots, photos) {
                guard let photo else { continue }
                drawPhoto(photo, in: slot.rect(in: artwork), crop: slot.crop, context: context)
            }
        }
        if template.artworkBehindPhotos != true, let frame { context.draw(frame, in: artwork) }
        guard let output = context.makeImage() else { throw BoothError.message("Could not render the composition.") }
        return output
    }

    private static func drawPhoto(_ photo: CGImage, in bounds: CGRect, crop: PhotoCrop, context: CGContext) {
        context.saveGState()
        context.clip(to: bounds)
        let source = CGSize(width: photo.width, height: photo.height)
        context.draw(photo, in: crop.destination(source: source, opening: bounds))
        context.restoreGState()
    }

    static func jpeg(_ image: CGImage, dpi: Int? = nil) throws -> Data {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw BoothError.message("Could not create a JPEG.")
        }
        var properties: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.98]
        if let dpi {
            properties[kCGImagePropertyDPIWidth] = dpi
            properties[kCGImagePropertyDPIHeight] = dpi
        }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw BoothError.message("Could not encode a JPEG.") }
        return data as Data
    }
}
