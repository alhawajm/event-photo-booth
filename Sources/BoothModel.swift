import AppKit
@preconcurrency import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class BoothModel: ObservableObject {
    @Published var events: [BoothEvent] = []
    @Published var event: BoothEvent?
    @Published var template = EventTemplate() { didSet { schedulePreview() } }
    @Published var shots: [Shot] = []
    @Published var selection: Set<String> = []
    @Published var primary: Shot?
    @Published var slotAssignments: [UUID: String] = [:]
    @Published var preview: CGImage?
    @Published var framedPhotos: [String: CGImage] = [:]
    @Published var framedArtwork: CGImage?
    @Published private var placementCrops: [UUID: [String: PhotoCrop]] = [:]
    @Published var showOriginal = false { didSet { schedulePreview() } }
    @Published var photoInfo = ""
    @Published var cameras: [CameraChoice] = []
    @Published var cameraID = ""
    @Published var cameraMode: CameraMode?
    @Published var cameraBusy = false
    @Published var captureBusy = false
    @Published var cameraStatus = "Checking camera access…"
    @Published var libraryStatus = ""
    @Published var exporting = false
    @Published var exportStatus = ""
    @Published var lastExports: [URL] = []
    @Published var previewOutputStatus = ""
    @Published var sharingPreview = false
    @Published var deletingPhotos = false
    @Published var trashStatus = ""
    @Published var printers: [PrinterChoice] = []
    @Published var printerID = ""
    @Published var papers: [PrinterPaper] = []
    @Published var paperID = ""
    @Published var loadingPrinters = false
    @Published var loadingPapers = false
    @Published var printing = false
    @Published var printStatus = ""

    let camera = CameraEngine()
    private let defaults = UserDefaults.standard
    private(set) var library: PhotoLibrary
    private var previewTask: Task<Void, Never>?
    private var printerTask: Task<Void, Never>?
    private var started = false
    private var airDropService: NSSharingService?

    init() {
        let defaultRoot = URL.picturesDirectory.appending(path: "Event Photo Booth Library", directoryHint: .isDirectory)
        library = PhotoLibrary(root: defaults.url(forKey: "library") ?? defaultRoot)
    }

    var eventID: UUID? { event?.id }
    var dirty: Bool { event.map { $0.template != template } ?? false }
    var selectedShots: [Shot] { shots.filter { selection.contains($0.id) } }
    var activePaper: PrinterPaper? { papers.first { $0.id == paperID } }
    var alternatePaper: Bool {
        activePaper.map { !template.paper.matches(CGSize(width: $0.size.width, height: $0.size.height)) } ?? false
    }
    var captureReady: Bool { event != nil && cameraMode != nil && !cameraBusy && !captureBusy }
    var layoutShots: [Shot?] {
        if template.photoSlots.isEmpty { return [primary] }
        return template.photoSlots.map { slot in shots.first { $0.id == slotAssignments[slot.id] } }
    }
    var previewSlots: [PhotoSlot] {
        if !template.photoSlots.isEmpty { return template.photoSlots }
        guard let eventID else { return [] }
        return [PhotoSlot(id: eventID, x: 0, y: 0, width: 1, height: 1,
                          zoom: template.zoom, panX: template.panX, panY: template.panY, freePan: template.freePan)]
    }

    func shotID(for slot: UUID) -> String? {
        template.photoSlots.isEmpty ? primary?.id : slotAssignments[slot]
    }

    func crop(for slot: PhotoSlot) -> PhotoCrop {
        guard let id = shotID(for: slot.id) else { return slot.crop }
        return placementCrops[slot.id]?[id] ?? slot.crop
    }

    func setCrop(_ crop: PhotoCrop, for slot: UUID, photoID: String) {
        guard shotID(for: slot) == photoID else { return }
        var photos = placementCrops[slot, default: [:]]
        photos[photoID] = crop
        placementCrops[slot] = photos
    }

    func savePageDraft() {
        guard let event else { return }
        let slots = Set(previewSlots.map(\.id))
        let draft = PageDraft(assignments: slotAssignments.filter { slots.contains($0.key) },
                              crops: placementCrops.filter { slots.contains($0.key) })
        do { try library.savePageDraft(draft, for: event) }
        catch { libraryStatus = "Could not save the page: \(error.localizedDescription)" }
    }

    private var outputSnapshot: BoothEvent? {
        guard var item = snapshot else { return nil }
        if var slots = item.template.slots, !slots.isEmpty {
            for index in slots.indices {
                slots[index].crop = crop(for: slots[index])
            }
            item.template.slots = slots
        } else if let slot = previewSlots.first {
            item.template.crop = crop(for: slot)
        }
        return item
    }

    private struct PreviewOutput: Sendable {
        let kind: PhotoLibrary.ExportKind
        let event: BoothEvent
        let shots: [Shot]
    }

    private var previewOutput: PreviewOutput? {
        if showOriginal {
            guard let primary, let item = snapshot else { return nil }
            return PreviewOutput(kind: .original, event: item, shots: [primary])
        }
        guard layoutReady, let item = outputSnapshot else { return nil }
        return PreviewOutput(kind: .framed, event: item, shots: layoutShots.compactMap { $0 })
    }

    var canOutputPreview: Bool { previewOutput != nil && !exporting && !sharingPreview && !deletingPhotos }
    var canTrashPhotos: Bool { !deletingPhotos && !exporting && !sharingPreview && !printing }

    var layoutReady: Bool { layoutShots.allSatisfy { $0 != nil } }
    var printReady: Bool { !deletingPhotos && layoutReady && activePaper != nil && !loadingPrinters && !loadingPapers && !printing }
    var frameName: String { template.frameLabel ?? "No frame" }

    private var snapshot: BoothEvent? {
        guard var event else { return nil }
        event.template = template
        return event
    }

    func start() async {
        guard !started else { return }
        started = true
        openLibrary(library)
        refreshPrinters()
        await refreshCameras()
    }

    private func openLibrary(_ target: PhotoLibrary) {
        do {
            var items = try target.events()
            if items.isEmpty {
                let initial = BoothEvent(name: "First Event")
                try target.save(initial)
                items = [initial]
            }
            library = target
            defaults.set(target.root, forKey: "library")
            events = items
            let previous = defaults.string(forKey: "event").flatMap(UUID.init(uuidString:))
            if let initial = items.first(where: { $0.id == previous }) ?? items.first {
                selectEvent(initial)
            }
        } catch { libraryStatus = error.localizedDescription }
    }

    func refreshLibrary() {
        do {
            let items = try library.events()
            events = items
            if !dirty, let current = items.first(where: { $0.id == eventID }), current.template != template {
                event = current
                template = current.template
                updatePaperMatch()
            }
            if let event {
                shots = try library.shots(in: event)
                selection.formIntersection(shots.map(\.id))
                if let current = primary, !selection.contains(current.id) {
                    primary = shots.first { selection.contains($0.id) }
                }
                slotAssignments = slotAssignments.filter { assignment in shots.contains { $0.id == assignment.value } }
                schedulePreview()
            }
        } catch { libraryStatus = error.localizedDescription }
    }

    func chooseLibrary() {
        guard saveIfNeeded() else { return }
        let panel = directoryPanel(title: "Choose Booth Library", prompt: "Use Library")
        panel.directoryURL = library.root
        present(panel) { [weak self, weak panel] in
            if let url = panel?.url { self?.openLibrary(PhotoLibrary(root: url)) }
        }
    }

    func revealLibrary() { NSWorkspace.shared.activateFileViewerSelecting([library.root]) }

    func changeEvent(_ id: UUID?) {
        guard id != eventID, let item = events.first(where: { $0.id == id }), saveIfNeeded() else { return }
        selectEvent(item)
    }

    private func selectEvent(_ item: BoothEvent) {
        event = item
        slotAssignments = [:]
        placementCrops = [:]
        framedPhotos = [:]
        framedArtwork = nil
        template = item.template
        defaults.set(item.id.uuidString, forKey: "event")
        selection = []
        primary = nil
        preview = nil
        previewOutputStatus = ""
        trashStatus = ""
        photoInfo = ""
        do {
            shots = try library.shots(in: item)
            libraryStatus = ""
            if let first = shots.first { select(first, extending: false) }
            do {
                let draft = try library.pageDraft(for: item)
                let available = Set(shots.map(\.id))
                slotAssignments = draft.assignments.filter { available.contains($0.value) }
                placementCrops = draft.crops
            } catch { libraryStatus = "Could not open the saved page: \(error.localizedDescription)" }
        } catch {
            shots = []
            libraryStatus = error.localizedDescription
        }
        schedulePreview()
        updatePaperMatch()
    }

    func newEvent(_ name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, saveIfNeeded() else { return }
        do {
            let item = BoothEvent(name: name)
            try library.save(item)
            events = try library.events()
            selectEvent(item)
        } catch { libraryStatus = error.localizedDescription }
    }

    func renameEvent(_ name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, var item = snapshot else { return }
        do {
            item.name = name
            try library.save(item)
            event = item
            events = try library.events()
            libraryStatus = "Event renamed."
        } catch { libraryStatus = error.localizedDescription }
    }

    func saveTemplate() {
        guard let item = snapshot else { return }
        do {
            try library.save(item)
            event = item
            events = try library.events()
            libraryStatus = "Template saved for \(item.name)."
        } catch { libraryStatus = error.localizedDescription }
    }

    func saveIfNeeded() -> Bool {
        if dirty { saveTemplate() }
        return !dirty
    }

    func resetTemplate() {
        guard let event else { return }
        template = event.template
        libraryStatus = "Saved template restored."
        updatePaperMatch()
    }

    func importFrame() {
        let panel = NSOpenPanel()
        panel.title = "Import Template Artwork"
        panel.prompt = "Import"
        panel.allowedContentTypes = [.png, .jpeg]
        present(panel) { [weak self] in
            if let url = panel.url { self?.loadFrame(url) }
        }
    }

    func useSampleFrame() {
        guard let url = Bundle.main.url(forResource: "Sample Frame", withExtension: "png") else {
            libraryStatus = "The sample frame is missing from the app bundle."
            return
        }
        loadFrame(url)
    }

    func usePadelFrame() {
        guard let url = Bundle.main.url(forResource: "Padel A4", withExtension: "png") else {
            libraryStatus = "The padel design is missing from the app bundle."
            return
        }
        loadFrame(url, padel: true)
    }

    func assignPhoto(_ id: String, to slot: UUID) {
        slotAssignments[slot] = id.isEmpty ? nil : id
        schedulePreview()
        savePageDraft()
    }

    func addSlot() {
        var slot = PhotoSlot()
        slot.x = 0.1
        slot.y = 0.1
        slot.width = 0.4
        slot.height = 0.35
        template.slots = template.photoSlots + [slot]
        showOriginal = false
    }

    func removeSlot(_ id: UUID) {
        slotAssignments[id] = nil
        placementCrops[id] = nil
        template.slots = template.photoSlots.filter { $0.id != id }
        savePageDraft()
    }

    private func loadFrame(_ url: URL, padel: Bool = false) {
        guard let event else { return }
        do {
            var revised = template
            revised.frame = try library.importFrame(url, for: event)
            revised.frameLabel = url.lastPathComponent
            if padel {
                revised.paper = PaperSize.choices.first { $0.0 == "A4" }!.1
                revised.orientation = .landscape
                revised.frameFit = .fit
                revised.artworkBehindPhotos = true
                revised.slots = EventTemplate.padelSlots
                slotAssignments = [:]
                for (slot, shot) in zip(revised.photoSlots, shots.prefix(2).reversed()) {
                    slotAssignments[slot.id] = shot.id
                }
            }
            template = revised
            if padel { updatePaperMatch(); savePageDraft() }
            showOriginal = false
            libraryStatus = "Frame loaded. Save Template to keep it for this event."
        } catch { libraryStatus = error.localizedDescription }
    }

    func removeFrame() {
        var revised = template
        revised.frame = nil
        revised.frameLabel = nil
        template = revised
    }

    func select(_ shot: Shot, extending: Bool) {
        if extending {
            if selection.remove(shot.id) != nil {
                if primary?.id == shot.id { primary = shots.first { selection.contains($0.id) } }
            } else {
                selection.insert(shot.id)
                primary = shot
            }
        } else {
            selection = [shot.id]
            primary = shot
        }
        schedulePreview()
    }

    func selectAll() {
        selection = Set(shots.map(\.id))
        if primary == nil { primary = shots.first }
        schedulePreview()
    }

    func clearSelection() {
        selection = []
        primary = nil
        if showOriginal { showOriginal = false }
        schedulePreview()
    }

    private func schedulePreview() {
        previewTask?.cancel()
        let original = showOriginal
        let shots = layoutShots.compactMap { $0 }
        let primaryURL = primary?.url
        guard let event = snapshot, original ? primaryURL != nil :
                (!shots.isEmpty || template.frame != nil || !template.photoSlots.isEmpty) else {
            framedPhotos = [:]
            framedArtwork = nil
            preview = nil
            photoInfo = ""
            return
        }
        let library = library
        previewTask = Task {
            do {
                try await Task.sleep(for: .milliseconds(35))
                let (image, photos, artwork, dimensions) = try await Task.detached(priority: .userInitiated) { () throws -> (CGImage?, [String: CGImage], CGImage?, CGSize) in
                    let size = try primaryURL.map { try Composition.imageSize($0) } ?? .zero
                    if original, let primaryURL {
                        return (try Composition.image(primaryURL, maxPixels: 1250), [String: CGImage](), nil as CGImage?, size)
                    }
                    var photos: [String: CGImage] = [:]
                    for shot in shots where photos[shot.id] == nil {
                        photos[shot.id] = try Composition.image(shot.url, maxPixels: 1600)
                    }
                    let frame = try library.frame(event).map { try Composition.image($0, maxPixels: 1600) }
                    return (nil, photos, frame, size)
                }.value
                guard !Task.isCancelled else { return }
                preview = image
                framedPhotos = photos
                framedArtwork = artwork
                photoInfo = dimensions == .zero ? "" : "\(Int(dimensions.width)) × \(Int(dimensions.height)) px"
            } catch {
                guard !Task.isCancelled else { return }
                preview = nil
                libraryStatus = error.localizedDescription
            }
        }
    }

    func refreshCameras() async {
        guard !cameraBusy, !captureBusy else { return }
        let granted: Bool
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: granted = true
        case .notDetermined: granted = await AVCaptureDevice.requestAccess(for: .video)
        default: granted = false
        }
        cameras = CameraEngine.devices().map { CameraChoice(id: $0.uniqueID, name: $0.localizedName) }
        guard granted else {
            cameraStatus = "Allow Event Photo Booth in System Settings → Privacy & Security → Camera, then refresh."
            return
        }
        if cameras.contains(where: { $0.id == cameraID }), cameraMode != nil { return }
        let previous = defaults.string(forKey: "camera")
        guard let selected = cameras.first(where: { $0.id == previous }) ?? cameras.first else {
            cameraID = ""
            cameraMode = nil
            cameraStatus = "Connect a compatible camera, then refresh."
            return
        }
        await changeCamera(selected.id)
    }

    func changeCamera(_ id: String) async {
        guard !cameraBusy, !captureBusy else { return }
        cameraBusy = true
        cameraID = id
        cameraMode = nil
        cameraStatus = "Starting camera…"
        defer { cameraBusy = false }
        do {
            cameraMode = try await camera.configure(id)
            defaults.set(id, forKey: "camera")
            cameraStatus = "Live"
        } catch { cameraStatus = error.localizedDescription }
    }

    func setCameraControl(_ key: CameraControl.Key, to value: Int) async {
        do {
            let controls = try await camera.set(key, to: value)
            if let mode = cameraMode { cameraMode = CameraMode(name: mode.name, controls: controls) }
        } catch { cameraStatus = error.localizedDescription }
    }

    func capture() {
        guard captureReady, let event else { return }
        captureBusy = true
        let library = library
        let date = Date()
        Task {
            defer { captureBusy = false }
            do {
                let data = try await camera.capture()
                let shot = try await Task.detached(priority: .userInitiated) { try library.saveShot(data, in: event, at: date) }.value
                if self.library.root == library.root && event.id == eventID {
                    shots.removeAll { $0.id == shot.id }
                    shots.insert(shot, at: 0)
                    if let empty = template.photoSlots.first(where: { slotAssignments[$0.id] == nil }) {
                        assignPhoto(shot.id, to: empty.id)
                    }
                    select(shot, extending: false)
                }
                cameraStatus = "JPEG saved"
            } catch { cameraStatus = error.localizedDescription }
        }
    }

    func trashPhotos(_ requested: [Shot]) {
        guard canTrashPhotos, let event else { return }
        let items = requested.filter { shots.contains($0) }
        guard !items.isEmpty else { return }
        let library = library
        deletingPhotos = true
        trashStatus = ""
        Task {
            defer { deletingPhotos = false }
            let (trashed, errorMessage) = await Task.detached(priority: .utility) {
                var trashed: Set<String> = []
                var errorMessage: String?
                for shot in items {
                    do {
                        try library.trash(shot, in: event)
                        trashed.insert(shot.id)
                    } catch { errorMessage = error.localizedDescription }
                }
                return (trashed, errorMessage)
            }.value
            guard eventID == event.id, self.library.root == library.root else { return }
            shots.removeAll { trashed.contains($0.id) }
            selection.subtract(trashed)
            if let primary, trashed.contains(primary.id) {
                self.primary = selectedShots.first
            }
            if primary == nil && showOriginal { showOriginal = false }
            slotAssignments = slotAssignments.filter { !trashed.contains($0.value) }
            placementCrops = placementCrops.mapValues { $0.filter { !trashed.contains($0.key) } }
            schedulePreview()
            let count = trashed.count
            if let errorMessage {
                trashStatus = "Moved \(count) of \(items.count) to Trash. \(errorMessage)"
            } else {
                trashStatus = count == 1 ? "Photo moved to Trash." : "\(count) photos moved to Trash."
            }
            if count > 0 { savePageDraft() }
        }
    }

    func chooseExport(_ kind: PhotoLibrary.ExportKind) {
        let isLayout = kind == .framed && !template.photoSlots.isEmpty
        guard !exporting, !deletingPhotos, let event = isLayout ? outputSnapshot : snapshot,
              isLayout ? layoutReady : !selectedShots.isEmpty else { return }
        let items = isLayout ? layoutShots.compactMap { $0 } : selectedShots
        presentExport(PreviewOutput(kind: kind, event: event, shots: items), fromPreview: false)
    }

    func exportPreview() {
        guard canOutputPreview, let output = previewOutput else { return }
        presentExport(output, fromPreview: true)
    }

    private func presentExport(_ output: PreviewOutput, fromPreview: Bool) {
        let singlePhotoCrops = fromPreview ? [:] : placementCrops[output.event.id] ?? [:]
        let library = library
        let panel = directoryPanel(title: fromPreview ? "Export Preview" : "Export \(output.kind.rawValue)", prompt: "Export")
        if let path = defaults.url(forKey: "export") { panel.directoryURL = path }
        present(panel) { [weak self] in
            guard let self, let url = panel.url else { return }
            defaults.set(url, forKey: "export")
            exporting = true
            if !fromPreview { trashStatus = "" }
            setExportStatus("Exporting…", fromPreview: fromPreview)
            Task {
                defer { exporting = false }
                do {
                    lastExports = try await Task.detached(priority: .utility) {
                        try library.export(output.shots, as: output.kind, of: output.event, to: url,
                                           singlePhotoCrops: singlePhotoCrops)
                    }.value
                    setExportStatus("Exported \(lastExports.count) to \(url.lastPathComponent).", fromPreview: fromPreview)
                } catch { setExportStatus(error.localizedDescription, fromPreview: fromPreview) }
            }
        }
    }

    private func setExportStatus(_ text: String, fromPreview: Bool) {
        if fromPreview { previewOutputStatus = text }
        else { exportStatus = text }
    }

    func airDropPreview() {
        guard canOutputPreview, let output = previewOutput else { return }
        guard let service = NSSharingService(named: .sendViaAirDrop) else {
            previewOutputStatus = "AirDrop is unavailable on this Mac."
            return
        }
        let library = library
        sharingPreview = true
        previewOutputStatus = "Preparing AirDrop…"
        Task {
            defer { sharingPreview = false }
            do {
                let files = try await Task.detached(priority: .utility) {
                    let folder = FileManager.default.temporaryDirectory
                        .appending(path: "EventPhotoBooth-AirDrop", directoryHint: .isDirectory)
                        .appending(path: UUID().uuidString, directoryHint: .isDirectory)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    return try library.export(output.shots, as: output.kind, of: output.event, to: folder)
                }.value
                guard service.canPerform(withItems: files) else {
                    previewOutputStatus = "AirDrop is unavailable for this preview."
                    return
                }
                airDropService = service
                service.perform(withItems: files)
                previewOutputStatus = ""
            } catch { previewOutputStatus = error.localizedDescription }
        }
    }

    func revealSelected() {
        let urls = selectedShots.map(\.url)
        if !urls.isEmpty { NSWorkspace.shared.activateFileViewerSelecting(urls) }
    }

    func revealExported() {
        if !lastExports.isEmpty { NSWorkspace.shared.activateFileViewerSelecting(lastExports) }
    }

    func refreshPrinters() {
        guard !loadingPrinters else { return }
        loadingPrinters = true
        Task {
            defer { loadingPrinters = false }
            do {
                printers = try await Task.detached(priority: .utility) { try BoothPrinting.printers() }.value
                let stored = defaults.string(forKey: "printer")
                let selected = printers.first { $0.id == printerID } ?? printers.first { $0.id == stored }
                    ?? printers.first { $0.isDefault } ?? printers.first
                if let selected { changePrinter(selected.id) }
                else {
                    printerTask?.cancel()
                    printerID = ""
                    paperID = ""
                    papers = []
                    loadingPapers = false
                    printStatus = "No printers set up in macOS. Add one in Printers & Scanners, then refresh."
                }
            } catch { printStatus = error.localizedDescription }
        }
    }

    func changePrinter(_ id: String) {
        printerTask?.cancel()
        printerID = id
        paperID = ""
        papers = []
        printStatus = ""
        defaults.set(id, forKey: "printer")
        loadingPapers = true
        printerTask = Task {
            do {
                let options = try await Task.detached(priority: .utility) { try BoothPrinting.papers(of: id) }.value
                guard !Task.isCancelled else { return }
                papers = options
                updatePaperMatch()
                if options.isEmpty { printStatus = "This printer did not report any paper sizes." }
            } catch {
                guard !Task.isCancelled else { return }
                printStatus = error.localizedDescription
            }
            loadingPapers = false
        }
    }

    func updatePaperMatch() {
        paperID = BoothPrinting.matchingPaper(template.paper, papers)?.id ?? ""
    }

    func printPhoto(test: Bool) {
        guard printReady, let event = outputSnapshot else { return }
        let photos = layoutShots.compactMap { $0 }
        let library = library
        let printer = printerID
        let paper = paperID
        let printerName = printers.first { $0.id == printer }?.name ?? "the printer"
        printing = true
        printStatus = "Preparing \(test ? "test print" : "print")…"
        Task {
            defer { printing = false }
            do {
                try await Task.detached(priority: .utility) {
                    try BoothPrinting.submit(shots: photos, event: event, library: library, printerID: printer, paperID: paper, test: test)
                }.value
                printStatus = "\(test ? "Test print" : "Print") sent to \(printerName)."
            } catch { printStatus = error.localizedDescription }
        }
    }

    private func directoryPanel(title: String, prompt: String) -> NSOpenPanel {
        let panel = NSOpenPanel()
        panel.title = title
        panel.prompt = prompt
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        return panel
    }

    private func present(_ panel: NSOpenPanel, selection: @escaping () -> Void) {
        if let window = NSApp.keyWindow {
            panel.beginSheetModal(for: window) { result in
                if result == .OK { selection() }
            }
        } else if panel.runModal() == .OK { selection() }
    }
}
