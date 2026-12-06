import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

enum BoothError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case let .message(text): return text }
    }
}

struct PaperSize: Codable, Equatable, Sendable {
    var width: Double
    var height: Double

    static let choices: [(String, Self)] = [
        ("4 × 6 in", .init(width: 288, height: 432)),
        ("5 × 7 in", .init(width: 360, height: 504)),
        ("6 × 8 in", .init(width: 432, height: 576)),
        ("8 × 10 in", .init(width: 576, height: 720)),
        ("A5", .init(width: 148 * 72 / 25.4, height: 210 * 72 / 25.4)),
        ("A4", .init(width: 210 * 72 / 25.4, height: 297 * 72 / 25.4)),
        ("US Letter", .init(width: 612, height: 792))
    ]

    func oriented(_ orientation: Orientation) -> CGSize {
        let short = min(width, height)
        let long = max(width, height)
        return orientation == .portrait ? CGSize(width: short, height: long) : CGSize(width: long, height: short)
    }

    func matches(_ size: CGSize, tolerance: Double = 1.5) -> Bool {
        abs(min(width, height) - min(size.width, size.height)) <= tolerance
            && abs(max(width, height) - max(size.width, size.height)) <= tolerance
    }

    var inches: String {
        let dimensions = [width, height].map { ($0 / 72).formatted(.number.precision(.fractionLength(0...2))) }
        return dimensions.joined(separator: " × ") + " in"
    }

    var isValid: Bool {
        (72...1728).contains(width) && (72...1728).contains(height)
    }
}

enum Orientation: String, Codable, CaseIterable, Sendable {
    case portrait = "Portrait"
    case landscape = "Landscape"
}

enum FrameFit: String, Codable, CaseIterable, Sendable {
    case fit = "Fit"
    case fill = "Fill"
}

struct PhotoCrop: Codable, Equatable, Sendable {
    static let zoomRange = 0.01...100.0

    var zoom = 1.0
    var panX = 0.0
    var panY = 0.0

    // Older drafts store pan as a fraction of the image overflow.
    var freePan: Bool?

    private func travel(photo: CGSize, opening: CGSize, freely: Bool) -> CGSize {
        CGSize(width: max(freely ? opening.width / 2 : 0, (photo.width - opening.width) / 2),
               height: max(freely ? opening.height / 2 : 0, (photo.height - opening.height) / 2))
    }

    func destination(source: CGSize, opening: CGRect) -> CGRect {
        let centered = Composition.placement(source, in: opening, fill: true, zoom: zoomed(to: zoom).zoom)
        let limit = travel(photo: centered.size, opening: opening.size, freely: freePan == true)
        return centered.offsetBy(dx: limit.width * bounded(panX), dy: limit.height * bounded(panY))
    }

    func moved(by translation: CGSize, source: CGSize, opening: CGSize) -> Self {
        guard opening.width > 0, opening.height > 0 else { return self }
        let bounds = CGRect(origin: .zero, size: opening)
        let current = destination(source: source, opening: bounds)
        let limit = travel(photo: current.size, opening: opening, freely: true)
        var moved = self
        moved.freePan = true
        moved.panX = bounded((current.midX - bounds.midX + translation.width) / limit.width)
        moved.panY = bounded((current.midY - bounds.midY - translation.height) / limit.height)
        return moved
    }

    private func bounded(_ pan: Double) -> Double { min(1, max(-1, pan)) }

    func scaled(by factor: Double) -> Self {
        zoomed(to: zoom * factor)
    }

    func zoomed(to value: Double) -> Self {
        var adjusted = self
        adjusted.zoom = min(Self.zoomRange.upperBound, max(Self.zoomRange.lowerBound, value))
        return adjusted
    }
}

struct PageDraft: Codable, Sendable {
    var assignments: [UUID: String] = [:]
    var crops: [UUID: [String: PhotoCrop]] = [:]
}

struct PhotoSlot: Codable, Equatable, Identifiable, Sendable {
    var id = UUID()
    var x = 0.15
    var y = 0.15
    var width = 0.7
    var height = 0.7
    var zoom = 1.0
    var panX = 0.0
    var panY = 0.0

    var freePan: Bool?

    var crop: PhotoCrop {
        get { PhotoCrop(zoom: zoom, panX: panX, panY: panY, freePan: freePan) }
        set {
            zoom = newValue.zoom
            panX = newValue.panX
            panY = newValue.panY
            freePan = newValue.freePan
        }
    }

    func rect(in artwork: CGRect) -> CGRect {
        CGRect(x: artwork.minX + x * artwork.width,
               y: artwork.maxY - (y + height) * artwork.height,
               width: width * artwork.width, height: height * artwork.height)
    }
}

struct EventTemplate: Codable, Equatable, Sendable {
    var paper = PaperSize.choices[0].1
    var orientation = Orientation.portrait
    var frameFit = FrameFit.fit
    var frame: String?
    var frameLabel: String?
    var zoom = 1.0
    var panX = 0.0
    var panY = 0.0
    var freePan: Bool?
    var crop: PhotoCrop {
        get { PhotoCrop(zoom: zoom, panX: panX, panY: panY, freePan: freePan) }
        set {
            zoom = newValue.zoom
            panX = newValue.panX
            panY = newValue.panY
            freePan = newValue.freePan
        }
    }
    var slots: [PhotoSlot]?
    var artworkBehindPhotos: Bool?
    var photoSlots: [PhotoSlot] { slots ?? [] }

    static var padelSlots: [PhotoSlot] {
        [
            PhotoSlot(x: 1111.0 / 2048, y: 75.0 / 1448, width: 818.0 / 2048, height: 475.0 / 1448),
            PhotoSlot(x: 1111.0 / 2048, y: 784.0 / 1448, width: 818.0 / 2048, height: 474.0 / 1448)
        ]
    }

    var canvas: CGSize { paper.oriented(orientation) }
}

struct BoothEvent: Codable, Identifiable, Sendable {
    var id = UUID()
    var name: String
    var template = EventTemplate()
}

struct Shot: Identifiable, Hashable, Sendable {
    let url: URL
    let taken: Date
    var id: String { url.lastPathComponent }
    var name: String { url.deletingPathExtension().lastPathComponent }
}

struct PhotoLibrary: Sendable {
    let root: URL
    private var fm: FileManager { .default }

    func folder(_ event: BoothEvent) -> URL {
        root.appending(path: event.id.uuidString, directoryHint: .isDirectory)
    }

    func frame(_ event: BoothEvent) -> URL? {
        event.template.frame.map { folder(event).appending(path: $0) }
    }

    func events() throws -> [BoothEvent] {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let directories = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)
        return try directories.compactMap { directory in
            guard let id = UUID(uuidString: directory.lastPathComponent) else { return nil }
            let manifest = directory.appending(path: "Event.json")
            guard fm.fileExists(atPath: manifest.path) else { return nil }
            let event = try JSONDecoder().decode(BoothEvent.self, from: Data(contentsOf: manifest))
            guard event.id == id else { throw BoothError.message("An event folder does not match its manifest.") }
            return event
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func save(_ event: BoothEvent) throws {
        guard event.template.paper.isValid else {
            throw BoothError.message("Paper dimensions must each be between 1 and 24 inches.")
        }
        let directory = folder(event)
        try fm.createDirectory(at: directory.appending(path: "Originals"), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(event).write(to: directory.appending(path: "Event.json"), options: .atomic)
    }

    func pageDraft(for event: BoothEvent) throws -> PageDraft {
        let url = folder(event).appending(path: "PageDraft.json")
        guard fm.fileExists(atPath: url.path) else { return PageDraft() }
        return try JSONDecoder().decode(PageDraft.self, from: Data(contentsOf: url))
    }

    func savePageDraft(_ draft: PageDraft, for event: BoothEvent) throws {
        let data = try JSONEncoder().encode(draft)
        try data.write(to: folder(event).appending(path: "PageDraft.json"), options: .atomic)
    }

    func importFrame(_ source: URL, for event: BoothEvent) throws -> String {
        let data = try Data(contentsOf: source)
        let ext = try Composition.artworkExtension(data)
        let name = "Frame-\(UUID().uuidString).\(ext)"
        try data.write(to: folder(event).appending(path: name), options: .atomic)
        return name
    }

    func saveShot(_ data: Data, in event: BoothEvent, at date: Date) throws -> Shot {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
              CGImageSourceGetCount(source) > 0 else {
            throw BoothError.message("The camera did not return a JPEG.")
        }
        let stamp = date.formatted(.iso8601.year().month().day().dateSeparator(.dash)
            .time(includingFractionalSeconds: true).timeSeparator(.colon).timeZone(separator: .omitted))
            .replacingOccurrences(of: ":", with: "-")
        let directory = folder(event).appending(path: "Originals")
        let url = directory.appending(path: "Photo-\(stamp)-\(UUID().uuidString.prefix(8)).jpg")
        try data.write(to: url, options: .atomic)
        return Shot(url: url, taken: date)
    }

    func shots(in event: BoothEvent) throws -> [Shot] {
        let directory = folder(event).appending(path: "Originals")
        let keys: Set<URLResourceKey> = [.creationDateKey, .contentModificationDateKey, .isRegularFileKey]
        return try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys), options: .skipsHiddenFiles)
            .filter { ["jpg", "jpeg"].contains($0.pathExtension.lowercased()) }
            .compactMap { url in
                let values = try url.resourceValues(forKeys: keys)
                guard values.isRegularFile == true else { return nil }
                return Shot(url: url, taken: values.creationDate ?? values.contentModificationDate ?? .distantPast)
            }
            .sorted { ($0.taken, $0.name) > ($1.taken, $1.name) }
    }

    func trash(_ shot: Shot, in event: BoothEvent) throws {
        let originals = folder(event).appending(path: "Originals").standardizedFileURL
        guard shot.url.deletingLastPathComponent().standardizedFileURL.path == originals.path else {
            throw BoothError.message("This photo does not belong to the current event.")
        }
        try fm.trashItem(at: shot.url, resultingItemURL: nil)
    }

    enum ExportKind: String, Sendable {
        case original = "Originals"
        case framed = "Framed copies"
    }

    func export(_ shots: [Shot], as kind: ExportKind, of event: BoothEvent, to destination: URL, singlePhotoCrops: [String: PhotoCrop] = [:]) throws -> [URL] {
        let overlay = try kind == .framed ? frame(event).map { try Composition.image($0, maxPixels: 7200) } : nil
        if kind == .framed, !event.template.photoSlots.isEmpty {
            let images = try shots.map { try Composition.image($0.url, maxPixels: 7200) }
            guard images.count == event.template.photoSlots.count else {
                throw BoothError.message("Assign a photo to every slot before exporting.")
            }
            let composed = try Composition.renderPage(images, artwork: overlay, template: event.template)
            let data = try Composition.jpeg(composed, dpi: 300)
            let url = destination.appending(path: "Layout-\(UUID().uuidString.prefix(8)).jpg")
            try data.write(to: url, options: .withoutOverwriting)
            return [url]
        }
        var exported: [URL] = []
        do {
            for shot in shots {
                let name = kind == .original ? shot.name : shot.name + "-Framed"
                let data: Data
                switch kind {
                case .original:
                    data = try Data(contentsOf: shot.url)
                case .framed:
                    let photo = try Composition.image(shot.url, maxPixels: 7200)
                    var template = event.template
                    if let crop = singlePhotoCrops[shot.id] {
                        template.crop = crop
                    }
                    let composed = try Composition.render(photo, frame: overlay, template: template)
                    data = try Composition.jpeg(composed, dpi: 300)
                }
                var index = 1
                while true {
                    let suffix = index == 1 ? "" : "-\(index)"
                    let url = destination.appending(path: name + suffix + ".jpg")
                    do {
                        try data.write(to: url, options: .withoutOverwriting)
                        exported.append(url)
                        break
                    } catch let error as CocoaError where error.code == .fileWriteFileExists {
                        index += 1
                    }
                }
            }
        } catch {
            let count = exported.count
            throw BoothError.message("Export stopped after \(count) of \(shots.count) photos. \(error.localizedDescription)")
        }
        return exported
    }
}
