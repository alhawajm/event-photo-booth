import ApplicationServices
import Foundation

struct PrinterChoice: Identifiable, Sendable {
    let id: String
    let name: String
    let isDefault: Bool
}

struct PrinterPaper: Identifiable, Sendable {
    let id: String
    let name: String
    let size: PaperSize
    let borderless: Bool
    var label: String { "\(name) · \(size.inches)" }
}

enum BoothPrinting {
    static func printers() throws -> [PrinterChoice] {
        try withPrinters { list in
            list.compactMap { printer -> PrinterChoice? in
                guard let id = PMPrinterGetID(printer), let name = PMPrinterGetName(printer) else { return nil }
                return PrinterChoice(id: id.takeUnretainedValue() as String, name: name.takeUnretainedValue() as String, isDefault: PMPrinterIsDefault(printer))
            }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        }
    }

    static func papers(of printerID: String) throws -> [PrinterPaper] {
        try withPrinter(printerID) { printer in
            try paperList(printer).map(\.0)
        }
    }

    static func matchingPaper(_ target: PaperSize, _ candidates: [PrinterPaper]) -> PrinterPaper? {
        candidates.filter { target.matches(CGSize(width: $0.size.width, height: $0.size.height)) }
            .sorted { $0.borderless && !$1.borderless }.first
    }

    static func submit(shots: [Shot], event: BoothEvent, library: PhotoLibrary,
                       printerID: String, paperID: String, test: Bool) throws {
        try withPrinter(printerID) { printer in
            guard let (_, paper) = try paperList(printer).first(where: { $0.0.id == paperID }) else {
                throw BoothError.message("The printer no longer lists the selected paper size. Refresh the printer and choose again.")
            }
            var pageFormat: PMPageFormat?
            try check(PMCreatePageFormatWithPMPaper(&pageFormat, paper), "Could not set the printer paper")
            guard let pageFormat else { throw BoothError.message("macOS did not create a page format.") }
            defer { PMRelease(UnsafeRawPointer(pageFormat)) }
            let orientation = event.template.orientation == .portrait ? kPMPortrait : kPMLandscape
            try check(PMSetOrientation(pageFormat, PMOrientation(orientation), false), "Could not set print orientation")
            var settings: PMPrintSettings?
            try check(PMCreatePrintSettings(&settings), "Could not create print settings")
            guard let settings else { throw BoothError.message("macOS did not create print settings.") }
            defer { PMRelease(UnsafeRawPointer(settings)) }
            let title = "\(test ? "Test Print" : "Photo") – \(event.name)"
            try check(PMPrintSettingsSetJobName(settings, title as CFString), "Could not name the print job")
            try check(PMSetCopies(settings, 1, false), "Could not set the copy count")

            var page = PMRect()
            var printable = PMRect()
            try check(PMGetAdjustedPaperRect(pageFormat, &page), "Could not read the printer paper")
            try check(PMGetAdjustedPageRect(pageFormat, &printable), "Could not read the printable area")
            let media = CGRect(x: 0, y: 0, width: page.right - page.left, height: page.bottom - page.top)
            let imageable = CGRect(x: printable.left - page.left, y: page.bottom - printable.bottom,
                                   width: printable.right - printable.left, height: printable.bottom - printable.top)
            let photos = try shots.map { try Composition.image($0.url, maxPixels: 7200) }
            let overlay = try library.frame(event).map { try Composition.image($0, maxPixels: 7200) }
            let image = try Composition.renderPage(photos, artwork: overlay, template: event.template)

            let url = FileManager.default.temporaryDirectory.appending(path: "EventPhotoBooth-\(UUID().uuidString).pdf")
            defer { try? FileManager.default.removeItem(at: url) }
            try writePage(image, intendedSize: event.template.canvas, page: media, imageable: imageable, to: url)
            try check(PMPrinterPrintWithFile(printer, settings, pageFormat, "application/pdf" as CFString, url as CFURL),
                      "The macOS print system rejected this job")
        }
    }

    static func writePage(_ image: CGImage, intendedSize: CGSize, page: CGRect, imageable: CGRect, to url: URL) throws {
        let printable = page.intersection(imageable)
        guard page.width > 0, page.height > 0, printable.width > 0, printable.height > 0 else {
            throw BoothError.message("The selected printer reports an empty printable area.")
        }
        var media = page
        guard let pdf = CGContext(url as CFURL, mediaBox: &media, nil) else {
            throw BoothError.message("Could not prepare the print page.")
        }
        pdf.beginPDFPage(nil)
        let scale = min(1, printable.width / intendedSize.width, printable.height / intendedSize.height)
        let size = CGSize(width: intendedSize.width * scale, height: intendedSize.height * scale)
        let centerX = min(printable.maxX - size.width / 2, max(printable.minX + size.width / 2, page.midX))
        let centerY = min(printable.maxY - size.height / 2, max(printable.minY + size.height / 2, page.midY))
        pdf.interpolationQuality = .high
        pdf.draw(image, in: CGRect(x: centerX - size.width / 2, y: centerY - size.height / 2, width: size.width, height: size.height))
        pdf.endPDFPage()
        pdf.closePDF()
    }

    private static func withPrinters<T>(_ body: ([PMPrinter]) throws -> T) throws -> T {
        var list: Unmanaged<CFArray>?
        try check(PMServerCreatePrinterList(nil, &list), "Could not read macOS printers")
        guard let array = list?.takeRetainedValue() else { return try body([]) }
        return try withExtendedLifetime(array) {
            try body((0..<CFArrayGetCount(array)).compactMap { index in
                CFArrayGetValueAtIndex(array, index).map { OpaquePointer($0) }
            })
        }
    }

    private static func withPrinter<T>(_ id: String, _ body: (PMPrinter) throws -> T) throws -> T {
        try withPrinters { printers in
            guard let printer = printers.first(where: { PMPrinterGetID($0).map { ($0.takeUnretainedValue() as String) == id } == true }) else {
                throw BoothError.message("That printer is no longer set up in macOS.")
            }
            return try body(printer)
        }
    }

    private static func paperList(_ printer: PMPrinter) throws -> [(PrinterPaper, PMPaper)] {
        var list: Unmanaged<CFArray>?
        try check(PMPrinterGetPaperList(printer, &list), "Could not read the printer’s paper sizes")
        guard let array = list?.takeUnretainedValue() else { return [] }
        return (0..<CFArrayGetCount(array)).compactMap { index in
            guard let entry = CFArrayGetValueAtIndex(array, index) else { return nil }
            let paper = OpaquePointer(entry)
            var id: Unmanaged<CFString>?
            var name: Unmanaged<CFString>?
            var width = 0.0
            var height = 0.0
            var margins = PMPaperMargins()
            guard PMPaperGetID(paper, &id) == noErr, let id = id?.takeUnretainedValue(),
                  PMPaperGetWidth(paper, &width) == noErr, PMPaperGetHeight(paper, &height) == noErr,
                  width > 0, height > 0 else { return nil }
            let localized = PMPaperCreateLocalizedName(paper, printer, &name) == noErr ? name?.takeRetainedValue() : nil
            let borderless = PMPaperGetMargins(paper, &margins) == noErr
                && [margins.top, margins.bottom, margins.left, margins.right].allSatisfy { abs($0) < 0.5 }
            return (PrinterPaper(id: id as String, name: (localized ?? id) as String,
                                 size: .init(width: width, height: height), borderless: borderless), paper)
        }
    }

    private static func check(_ status: OSStatus, _ action: String) throws {
        guard status == noErr else { throw BoothError.message("\(action) (macOS error \(status)).") }
    }
}
