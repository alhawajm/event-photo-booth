import CoreGraphics
import Foundation
import ImageIO

@main
struct WorkflowCheck {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "BoothChecks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let library = PhotoLibrary(root: root.appending(path: "Library"))
        let exports = root.appending(path: "Exports")
        try FileManager.default.createDirectory(at: exports, withIntermediateDirectories: true)

        var event = BoothEvent(name: "Workflow check")
        try library.save(event)
        let png = URL(fileURLWithPath: CommandLine.arguments[1])
        event.template.frame = try library.importFrame(png, for: event)
        event.template.frameLabel = png.lastPathComponent
        event.template.zoom = 1.35
        event.template.panX = 0.4
        event.template.panY = -0.3
        try library.save(event)
        let reloaded = try library.events().first!
        precondition(reloaded.template == event.template)

        let context = CGContext(data: nil, width: 640, height: 400, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(red: 0.2, green: 0.7, blue: 0.3, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 640, height: 400))
        context.setFillColor(CGColor(red: 0.8, green: 0.3, blue: 0.15, alpha: 1))
        context.fill(CGRect(x: 420, y: 0, width: 220, height: 400))
        let original = try Composition.jpeg(context.makeImage()!)
        let first = try library.saveShot(original, in: event, at: .now - 1)
        let second = try library.saveShot(original, in: event, at: .now)
        let shots = try library.shots(in: event)
        precondition(shots.map(\.id) == [second.id, first.id])
        do {
            try library.trash(first, in: BoothEvent(name: "Different event"))
            preconditionFailure("Trash must reject photos from a different event.")
        } catch let error as BoothError {
            precondition(error.localizedDescription == "This photo does not belong to the current event.")
            precondition(FileManager.default.fileExists(atPath: first.url.path))
        }

        let copied = try library.export(shots, as: .original, of: reloaded, to: exports)
        let copiedBytes = try copied.map { try Data(contentsOf: $0) }
        precondition(copiedBytes.allSatisfy { $0 == original })
        let framed = try library.export(shots, as: .framed, of: reloaded, to: exports)
        let framedAgain = try library.export(shots, as: .framed, of: reloaded, to: exports)
        precondition(framed.count == 2 && framedAgain.count == 2)
        precondition(Set(framed).isDisjoint(with: framedAgain))
        let expected = CGSize(width: 1200, height: 1800)
        let actual = try Composition.imageSize(framed[0])
        precondition(actual == expected)
        let byteForByte = try Data(contentsOf: second.url)
        precondition(byteForByte == original)

        let paper = PaperSize.choices[0].1
        let firstPaper = PrinterPaper(id: "normal", name: "4×6", size: paper, borderless: false)
        let secondPaper = PrinterPaper(id: "borderless", name: "4×6 Borderless", size: paper, borderless: true)
        precondition(BoothPrinting.matchingPaper(paper, [firstPaper, secondPaper])?.id == secondPaper.id)
        precondition(BoothPrinting.matchingPaper(PaperSize.choices[1].1, [firstPaper]) == nil)
        let rendered = try Composition.image(framed[0], maxPixels: 1800)
        let pageURL = root.appending(path: "PrintCheck.pdf")
        let media = CGRect(x: 0, y: 0, width: 612, height: 792)
        let imageable = CGRect(x: 18, y: 18, width: 576, height: 756)
        try BoothPrinting.writePage(rendered, intendedSize: event.template.canvas, page: media, imageable: imageable, to: pageURL)
        let pdf = CGPDFDocument(pageURL as CFURL)
        precondition(pdf?.numberOfPages == 1 && pdf?.page(at: 1)?.getBoxRect(.mediaBox) == media)
        if CommandLine.arguments.count == 4 {
            let captured = URL(fileURLWithPath: CommandLine.arguments[2])
            let cameraExport = URL(fileURLWithPath: CommandLine.arguments[3], isDirectory: true)
            try FileManager.default.createDirectory(at: cameraExport, withIntermediateDirectories: true)
            let initial = try Data(contentsOf: captured)
            let shot = Shot(url: captured, taken: .now)
            let rendered = try library.export([shot], as: .framed, of: reloaded, to: cameraExport)
            let originalSize = try Composition.imageSize(captured)
            let framedSize = try Composition.imageSize(rendered[0])
            let after = try Data(contentsOf: captured)
            precondition(after == initial && framedSize == expected)
            let tagged = CGImageSourceCreateWithURL(rendered[0] as CFURL, nil)!
            let metadata = CGImageSourceCopyPropertiesAtIndex(tagged, 0, nil) as! [CFString: Any]
            precondition(metadata[kCGImagePropertyDPIWidth] as? Int == 300)
            print("Real camera JPEG: \(Int(originalSize.width)) × \(Int(originalSize.height)) px; sample-framed export: \(Int(framedSize.width)) × \(Int(framedSize.height)) px at 300 DPI.")
            print("Verified camera original is byte-for-byte unchanged.")
        }
        let padel = png.deletingLastPathComponent().appending(path: "Padel A4.png")
        if FileManager.default.fileExists(atPath: padel.path) {
            try checkPadel(padel, event: event, first: first, second: second, library: library, exports: exports)
        }
        print("Passed template reload, two-shot ordering, batch export, JPEG preservation, collision handling, alternate-paper matching, and print PDF generation.")
        do {
            print("Configured printers visible through macOS PrintCore: \(try BoothPrinting.printers().count)")
        } catch {
            print("Printer availability could not be checked: \(error.localizedDescription)")
        }
    }

    private static func checkPadel(_ padel: URL, event: BoothEvent, first: Shot, second: Shot,
                                   library: PhotoLibrary, exports: URL) throws {
        var layout = event
        layout.template.paper = PaperSize.choices.first { $0.0 == "A4" }!.1
        layout.template.orientation = .landscape
        layout.template.frame = try library.importFrame(padel, for: event)
        layout.template.artworkBehindPhotos = true
        layout.template.slots = EventTemplate.padelSlots
        try library.save(layout)
        let restored = try library.events().first!
        precondition(restored.template == layout.template)

        let red = solid(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        let blue = solid(CGColor(red: 0, green: 0, blue: 1, alpha: 1))
        let art = try Composition.image(padel, maxPixels: 5250)
        let page = try Composition.renderPage([red, blue], artwork: art, template: restored.template)
        precondition(page.width == 3508 && page.height == 2480)
        let top = pixel(page, x: 2600, y: 540)
        let bottom = pixel(page, x: 2600, y: 1730)
        let artwork = pixel(page, x: 250, y: 200)
        precondition(top[0] > 240 && top[2] < 10)
        precondition(bottom[0] < 10 && bottom[2] > 240)
        precondition(artwork[0] > 180 && artwork[1] > 180 && artwork[2] > 180)
        let topSlot = restored.template.photoSlots[0]
        let bottomSlot = restored.template.photoSlots[1]
        let zoomed = PhotoCrop().scaled(by: 2)
        let moved = zoomed.moved(by: CGSize(width: 30, height: 20),
                                 source: CGSize(width: 640, height: 400),
                                 opening: CGSize(width: 400, height: 232))
        precondition(moved.zoom == 2 && moved.panX > 0 && moved.panY < 0)
        precondition(moved.scaled(by: 0.1).zoom == 0.2)
        precondition(moved.zoomed(to: 0).zoom == 0.01)
        precondition(moved.zoomed(to: 1000).zoom == 100)
        precondition(moved.zoomed(to: 12.5).zoom == 12.5)
        let draft = PageDraft(assignments: [topSlot.id: first.id, bottomSlot.id: second.id],
                              crops: [topSlot.id: [first.id: moved]])
        try library.savePageDraft(draft, for: restored)
        let reopened = try library.pageDraft(for: restored)
        precondition(reopened.crops[topSlot.id]?[first.id] == moved)
        precondition(reopened.crops[topSlot.id]?[second.id] == nil && reopened.crops[bottomSlot.id] == nil)

        let image = try Composition.image(first.url, maxPixels: 7200)
        let centered = try Composition.renderPage([image, image], artwork: art, template: restored.template)
        var edited = restored
        edited.template.slots![0].crop = moved
        let result = try Composition.renderPage([image, image], artwork: art, template: edited.template)
        precondition(pixel(centered, x: 2950, y: 350) != pixel(result, x: 2950, y: 350))
        precondition(pixel(centered, x: 2950, y: 1570) == pixel(result, x: 2950, y: 1570))
        precondition(pixel(centered, x: 250, y: 200) == pixel(result, x: 250, y: 200))
        var reduced = restored
        reduced.template.slots![0].zoom = 0.5
        let smaller = try Composition.renderPage([red, blue], artwork: nil, template: reduced.template)
        let uncovered = pixel(smaller, x: 1950, y: 160)
        let center = pixel(smaller, x: 2600, y: 540)
        precondition(uncovered[0] > 240 && uncovered[1] > 240 && uncovered[2] > 240)
        precondition(center == top)
        let square = CGSize(width: 240, height: 240)
        let opening = CGRect(origin: .zero, size: square)
        for zoom in [0.5, 1.0, 2.0] {
            let crop = PhotoCrop().zoomed(to: zoom)
            let start = crop.destination(source: square, opening: opening)
            for offset in [CGSize(width: 28, height: 37), CGSize(width: -28, height: -37)] {
                let dragged = crop.moved(by: offset, source: square, opening: square)
                let destination = dragged.destination(source: square, opening: opening)
                precondition(abs(destination.midX - start.midX - offset.width) < 0.01)
                precondition(abs(destination.midY - start.midY + offset.height) < 0.01)
            }
        }
        let original = PhotoCrop(zoom: 2, panX: 0.4, panY: -0.2)
        let oldDraft = try JSONDecoder().decode(PhotoCrop.self, from: Data(
            #"{ "zoom": 2, "panX": 0.4, "panY": -0.2 }"#.utf8
        ))
        precondition(original == oldDraft)
        precondition(oldDraft.destination(source: square, opening: opening) ==
            Composition.placement(square, in: opening, fill: true, zoom: 2, panX: 0.4, panY: -0.2))

        var shifted = restored
        let topOpening = topSlot.rect(in: CGRect(x: 0, y: 0, width: 3508, height: 2480))
        shifted.template.slots![0].crop = PhotoCrop().moved(
            by: CGSize(width: 245, height: -130), source: square, opening: topOpening.size
        )
        let shiftedPage = try Composition.renderPage([red, blue], artwork: art, template: shifted.template)
        precondition(pixel(shiftedPage, x: 2000, y: 450) != pixel(page, x: 2000, y: 450))
        precondition(pixel(shiftedPage, x: 2600, y: 1730) == bottom)
        print("Passed four-direction drag at 50%, 100%, and 200%, legacy crop compatibility, and independent placement.")
        let files = try library.export([first, second], as: .framed, of: edited, to: exports)
        precondition(files.count == 1)
        let exportSize = try Composition.imageSize(files[0])
        precondition(exportSize == CGSize(width: 3508, height: 2480))
        print("Passed imported Padel A4 artwork, distinct photos in both openings, template reload, and one-page export.")
    }

    private static func solid(_ color: CGColor) -> CGImage {
        let context = CGContext(data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(color)
        context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
        return context.makeImage()!
    }

    private static func pixel(_ image: CGImage, x: Int, y: Int) -> [UInt8] {
        let crop = image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1))!
        var bytes = [UInt8](repeating: 0, count: 4)
        bytes.withUnsafeMutableBytes { buffer in
            let context = CGContext(data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
                                    bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            context.draw(crop, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        return bytes
    }

}
