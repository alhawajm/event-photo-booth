import AppKit
@preconcurrency import AVFoundation
import SwiftUI

@main
struct BoothApp: App {
    @StateObject private var model = BoothModel()

    var body: some Scene {
        Window("Event Photo Booth", id: "booth") {
            BoothView(model: model)
                .frame(minWidth: 1000, minHeight: 640)
                .preferredColorScheme(.dark)
                .task { await model.start() }
        }
        .defaultSize(width: 1180, height: 760)
        .commands {
            CommandGroup(replacing: .saveItem) {
                Button("Save Event Template") { model.saveTemplate() }
                    .keyboardShortcut("s")
                    .disabled(!model.dirty)
            }
        }
    }
}

private enum Palette {
    static let background = Color(red: 0.07, green: 0.075, blue: 0.105)
    static let surface = Color(red: 0.105, green: 0.112, blue: 0.155)
    static let stage = Color(red: 0.052, green: 0.057, blue: 0.08)
    static let border = Color.white.opacity(0.10)
    static let muted = Color(red: 0.68, green: 0.69, blue: 0.76)
    static let accent = Color(red: 0.76, green: 0.68, blue: 1)
    static let green = Color(red: 0.50, green: 0.84, blue: 0.69)
    static let orange = Color(red: 1, green: 0.74, blue: 0.47)
}

private enum Inspector: String, CaseIterable, Identifiable {
    case template = "Template"
    case print = "Print"
    var id: Self { self }
}

private enum Sheet: String, Identifiable {
    case newEvent, renameEvent, customPaper
    var id: Self { self }
}

struct BoothView: View {
    @ObservedObject var model: BoothModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var inspector = Inspector.template
    @State private var sheet: Sheet?
    @State private var showTrashConfirmation = false
    @State private var pendingTrash: [Shot] = []
    @State private var eventName = ""
    @State private var customWidth = ""
    @State private var customHeight = ""

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            HStack(alignment: .top, spacing: 16) {
                VStack(spacing: 16) {
                    HStack(spacing: 14) {
                        cameraCard
                        previewCard
                    }
                    .frame(minHeight: 272, maxHeight: .infinity)
                    gallery
                        .frame(height: 194)
                }
                inspectorCard
                    .frame(width: 320)
            }
            .padding(16)
            .frame(maxHeight: .infinity)
        }
        .background(Palette.background)
        .tint(Palette.accent)
        .sheet(item: $sheet) { active in editSheet(active) }
        .onChange(of: model.template.paper) { _, _ in model.updatePaperMatch() }
        .onChange(of: scenePhase) { _, value in
            if value == .active { model.refreshLibrary() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureDevice.wasConnectedNotification)) { _ in
            Task { await model.refreshCameras() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureDevice.wasDisconnectedNotification)) { _ in
            Task { await model.refreshCameras() }
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Image(systemName: "camera.aperture")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(Palette.accent)
                .frame(width: 38, height: 38)
                .background(Palette.accent.opacity(0.13), in: RoundedRectangle(cornerRadius: 11))
                .accessibilityHidden(true)
            Text("Event Photo Booth").font(.system(size: 19, weight: .semibold))
            Spacer()
            Text("Event").foregroundStyle(Palette.muted)
            Picker("Event", selection: Binding(get: { model.eventID }, set: { id in model.changeEvent(id) })) {
                ForEach(model.events) { Text($0.name).tag(Optional($0.id)) }
            }
            .labelsHidden()
            .frame(minWidth: 130, maxWidth: 205)
            .accessibilityLabel("Event")
            Button {
                eventName = ""
                sheet = .newEvent
            } label: {
                Label("New Event", systemImage: "plus")
            }
            Menu {
                Button("Rename Event…") {
                    eventName = model.event?.name ?? ""
                    sheet = .renameEvent
                }
                .disabled(model.event == nil)
                Button("Refresh Library") { model.refreshLibrary() }
                Button("Reveal Library in Finder") { model.revealLibrary() }
                Button("Choose Library Folder…") { model.chooseLibrary() }
            } label: {
                Label("Library", systemImage: "folder")
            }
            .fixedSize()
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 13)
    }

    private var cameraCard: some View {
        VStack(spacing: 11) {
            HStack(spacing: 8) {
                Text("Camera").font(.headline)
                Spacer()
                if model.cameraMode != nil {
                    Circle().fill(Palette.green).frame(width: 6, height: 6).accessibilityHidden(true)
                    Text("Live").font(.caption.weight(.semibold)).foregroundStyle(Palette.green)
                }
                Button {
                    Task { await model.refreshCameras() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help("Refresh cameras")
                .accessibilityLabel("Refresh Cameras")
            }
            Picker("Camera", selection: Binding(get: { model.cameraID }, set: { id in
                Task { await model.changeCamera(id) }
            })) {
                if model.cameraID.isEmpty { Text("Choose camera").tag("") }
                ForEach(model.cameras) { Text($0.name).tag($0.id) }
            }
            .labelsHidden()
            .accessibilityLabel("Camera")
            .disabled(model.cameraBusy || model.captureBusy)
            ZStack {
                Palette.stage
                LiveCameraView(session: model.camera.session)
                if model.cameraMode == nil {
                    VStack(spacing: 9) {
                        if model.cameraBusy { ProgressView().controlSize(.small) }
                        else { Image(systemName: "video").font(.system(size: 28, weight: .light)) }
                        Text(model.cameraStatus)
                            .font(.caption)
                            .multilineTextAlignment(.center)
                    }
                    .foregroundStyle(Palette.muted)
                    .padding(15)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 110, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            HStack(spacing: 8) {
                Text(model.cameraMode?.name ?? "Camera unavailable")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if let controls = model.cameraMode?.controls, !controls.isEmpty {
                    Menu("Controls") {
                        ForEach(controls) { control in
                            Picker(control.key.rawValue, selection: Binding(get: { control.selected }, set: { value in
                                Task { await model.setCameraControl(control.key, to: value) }
                            })) {
                                ForEach(control.options, id: \.value) { Text($0.label).tag($0.value) }
                            }
                        }
                    }
                    .fixedSize()
                }
            }
            Button { model.capture() } label: {
                HStack {
                    Spacer()
                    Label(model.captureBusy ? "Capturing…" : "Capture", systemImage: "camera.fill")
                    Spacer()
                    Text("⌘↩").font(.caption.weight(.medium))
                }
                .padding(.horizontal, 4)
            }
            .buttonStyle(ActionButton())
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(!model.captureReady)
            if model.cameraMode != nil && model.cameraStatus != "Live" {
                Text(model.cameraStatus)
                    .font(.caption)
                    .foregroundStyle(model.cameraStatus == "JPEG saved" ? Palette.green : Palette.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(12)
        .boothCard()
    }

    private var previewCard: some View {
        VStack(spacing: 11) {
            HStack {
                Text(model.showOriginal ? "Original photo" : "Print preview").font(.headline)
                Spacer(minLength: 0)
                Picker("Preview", selection: $model.showOriginal) {
                    Text("Framed").tag(false)
                    Text("Original").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
                .accessibilityLabel("Preview")
                .disabled(model.primary == nil)
            }
            ZStack {
                RoundedRectangle(cornerRadius: 8).fill(Palette.stage)
                if !model.showOriginal && (!model.framedPhotos.isEmpty || model.framedArtwork != nil) {
                    PrintPreviewEditor(model: model)
                } else if let preview = model.preview {
                    GeometryReader { geometry in
                        let bounds = CGRect(origin: .zero, size: geometry.size)
                        let placement = Composition.placement(CGSize(width: preview.width, height: preview.height), in: bounds.insetBy(dx: 10, dy: 10), fill: false)
                        Image(decorative: preview, scale: 1)
                            .resizable()
                            .frame(width: placement.width, height: placement.height)
                            .position(x: placement.midX, y: placement.midY)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(model.showOriginal ? "Original photo preview" : "Framed photo preview")
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "photo").font(.system(size: 26, weight: .light)).accessibilityHidden(true)
                        Text(model.primary == nil ? "Capture or select a photo" : "Preparing preview…").font(.callout)
                    }
                    .foregroundStyle(Palette.muted)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 145, maxHeight: .infinity)
            HStack {
                Text(model.showOriginal ? "Original JPEG" : model.template.paper.inches + " · " + model.template.orientation.rawValue)
                Spacer(minLength: 0)
                Text(model.photoInfo)
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(Palette.muted)
            HStack(spacing: 8) {
                Text(model.previewOutputStatus)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .lineLimit(2)
                    .help(model.previewOutputStatus)
                Spacer(minLength: 0)
                Button { model.airDropPreview() } label: {
                    Label("AirDrop", systemImage: "airdrop")
                }
                .disabled(!model.canOutputPreview)
                Button { model.exportPreview() } label: {
                    Label("Export…", systemImage: "square.and.arrow.up")
                }
                .disabled(!model.canOutputPreview)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(12)
        .boothCard()
    }

    private var gallery: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                Text("Gallery").font(.headline)
                Text("\(model.selection.count) selected · \(model.shots.count) photos")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
                Button("Select All") { model.selectAll() }.disabled(model.shots.isEmpty)
                Button("Clear") { model.clearSelection() }.disabled(model.selection.isEmpty)
                Button(role: .destructive) { confirmTrash(model.selectedShots) } label: {
                    Label("Delete", systemImage: "trash")
                }
                .disabled(model.selection.isEmpty || !model.canTrashPhotos)
            }
            if model.shots.isEmpty {
                Text("Captured JPEGs appear here, newest first.")
                    .foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Palette.stage, in: RoundedRectangle(cornerRadius: 8))
            } else {
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 8) {
                        ForEach(model.shots) { shot in
                            Button {
                                model.select(shot, extending: NSEvent.modifierFlags.contains(.command))
                            } label: {
                                GalleryPhoto(shot: shot, selected: model.selection.contains(shot.id))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Photo taken at \(shot.taken.formatted(date: .omitted, time: .standard))")
                            .accessibilityAddTraits(model.selection.contains(shot.id) ? .isSelected : [])
                            .contextMenu {
                                Button(model.selection.contains(shot.id) ? "Deselect" : "Add to Selection") {
                                    model.select(shot, extending: true)
                                }
                                Button("Delete Photo…", role: .destructive) { confirmTrash([shot]) }
                                    .disabled(!model.canTrashPhotos)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                    .padding(.horizontal, 1)
                }
                .scrollIndicators(.automatic)
                .help("Command-click to select multiple photos.")
            }
            HStack(spacing: 8) {
                Menu {
                    Button(model.template.photoSlots.isEmpty ? "Framed copies…" : "Current layout…") { model.chooseExport(.framed) }
                        .disabled(model.template.photoSlots.isEmpty ? model.selection.isEmpty : !model.layoutReady)
                    Button("Original JPEGs…") { model.chooseExport(.original) }.disabled(model.selection.isEmpty)
                } label: {
                    Label(model.exporting ? "Exporting…" : "Export", systemImage: "square.and.arrow.up")
                }
                .fixedSize()
                .disabled((model.selection.isEmpty && !model.layoutReady) || model.exporting)
                Button("Reveal in Finder") { model.revealSelected() }
                    .disabled(model.selection.isEmpty)
                if !model.lastExports.isEmpty {
                    Button("Reveal Exports") { model.revealExported() }
                }
                Spacer(minLength: 0)
                Text(model.trashStatus.isEmpty ? model.exportStatus : model.trashStatus)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .lineLimit(2)
                    .help(model.trashStatus.isEmpty ? model.exportStatus : model.trashStatus)
            }
        }
        .padding(12)
        .boothCard()
        .alert("Move photos to Trash?", isPresented: $showTrashConfirmation) {
            Button("Cancel", role: .cancel) { pendingTrash = [] }
            Button("Move to Trash", role: .destructive) {
                model.trashPhotos(pendingTrash)
                pendingTrash = []
            }
        } message: {
            Text(pendingTrash.count == 1 ?
                 "This photo will be removed from the gallery and any slots using it." :
                 "\(pendingTrash.count) photos will be removed from the gallery and any slots using them.")
        }
    }

    private func confirmTrash(_ photos: [Shot]) {
        guard !photos.isEmpty else { return }
        pendingTrash = photos
        showTrashConfirmation = true
    }

    private var inspectorCard: some View {
        VStack(spacing: 11) {
            Picker("Inspector", selection: $inspector) {
                ForEach(Inspector.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .accessibilityLabel("Inspector")
            .padding([.top, .horizontal], 13)
            Divider()
            ScrollView {
                switch inspector {
                case .template: templateInspector
                case .print: printInspector
                }
            }
            .contentMargins(.horizontal, 13, for: .scrollContent)
            .contentMargins(.bottom, 12, for: .scrollContent)
            if inspector == .template {
                Divider()
                templateFooter
                    .padding([.horizontal, .bottom], 13)
            }
        }
        .frame(maxHeight: .infinity)
        .boothCard()
    }

    private var templateInspector: some View {
        VStack(alignment: .leading, spacing: 17) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Frame").font(.headline)
                Label(model.frameName, systemImage: "photo.on.rectangle")
                    .font(.callout)
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
                    .help(model.frameName)
                HStack {
                    Button("Import Artwork…") { model.importFrame() }
                    Menu("Samples") {
                        Button("Padel A4 · Two photos") { model.usePadelFrame() }
                        Button("Single-photo frame") { model.useSampleFrame() }
                    }
                    .fixedSize()
                    if model.template.frame != nil {
                        Button { model.removeFrame() } label: { Image(systemName: "xmark.circle") }
                            .buttonStyle(.borderless)
                            .help("Remove frame")
                            .accessibilityLabel("Remove Frame")
                    }
                }
                if model.template.frame != nil {
                    Picker("Frame fit", selection: $model.template.frameFit) {
                        ForEach(FrameFit.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .help("Fit shows all the artwork. Fill crops the artwork to cover the paper.")
                    Toggle("Place photos above artwork", isOn: Binding(
                        get: { model.template.artworkBehindPhotos == true },
                        set: { model.template.artworkBehindPhotos = $0 }
                    ))
                }
            }
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                Text("Print size").font(.headline)
                HStack {
                    Picker("Paper size", selection: Binding(get: {
                        PaperSize.choices.firstIndex { $0.1 == model.template.paper } ?? -1
                    }, set: { index in
                        if PaperSize.choices.indices.contains(index) { model.template.paper = PaperSize.choices[index].1 }
                        else { showCustomPaper() }
                    })) {
                        ForEach(Array(PaperSize.choices.enumerated()), id: \.offset) { index, choice in
                            Text(choice.0).tag(index)
                        }
                        Text(PaperSize.choices.contains { $0.1 == model.template.paper } ? "Custom…" : model.template.paper.inches + " (Custom)").tag(-1)
                    }
                    .labelsHidden()
                    .accessibilityLabel("Template Paper Size")
                    if !PaperSize.choices.contains(where: { $0.1 == model.template.paper }) {
                        Button("Edit…") { showCustomPaper() }
                    }
                }
                Picker("Orientation", selection: $model.template.orientation) {
                    ForEach(Orientation.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .accessibilityLabel("Orientation")
            }
            Divider()
            HStack {
                Text("Photo slots").font(.headline)
                Spacer()
                Button("Add Photo Slot") { model.addSlot() }
            }
            if !model.template.photoSlots.isEmpty {
                Text("New captures fill empty slots in order. You can also assign any gallery photo.")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                ForEach(Array(model.template.photoSlots.enumerated()), id: \.element.id) { index, slot in
                    slotEditor(slot, number: index + 1)
                }
            } else {
            VStack(alignment: .leading, spacing: 10) {
                Text("Photo crop").font(.headline)
                if let slot = model.previewSlots.first, model.shotID(for: slot.id) != nil {
                    photoCropSliders(slot)
                }
                Text("Click a photo in the print preview to drag or resize it.")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
            }
            }
        }
        .disabled(model.event == nil)
    }

    private func slotEditor(_ slot: PhotoSlot, number: Int) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text("Photo \(number)").font(.subheadline.bold())
                Spacer()
                Button(role: .destructive) { model.removeSlot(slot.id) } label: {
                    Image(systemName: "minus.circle")
                }
                .accessibilityLabel("Remove photo slot \(number)")
            }
            Picker("Photo \(number)", selection: Binding(
                get: { model.slotAssignments[slot.id] ?? "" },
                set: { model.assignPhoto($0, to: slot.id) }
            )) {
                Text("Choose photo").tag("")
                ForEach(model.shots) { shot in
                    Text(shot.taken.formatted(date: .abbreviated, time: .standard)).tag(shot.id)
                }
            }
            .labelsHidden()
            .accessibilityLabel("Photo \(number)")
            DisclosureGroup("Position and crop") {
                slotSlider("Left", slot: slot, field: \.x, range: 0...max(0.01, 1 - slot.width))
                slotSlider("Top", slot: slot, field: \.y, range: 0...max(0.01, 1 - slot.height))
                slotSlider("Width", slot: slot, field: \.width, range: 0.01...max(0.01, 1 - slot.x))
                slotSlider("Height", slot: slot, field: \.height, range: 0.01...max(0.01, 1 - slot.y))
                if model.shotID(for: slot.id) != nil { photoCropSliders(slot) }
            }
        }
    }

    private func photoCropSliders(_ slot: PhotoSlot) -> some View {
        ForEach(["Zoom", "Crop horizontal", "Crop vertical"], id: \.self) { label in
            let field: WritableKeyPath<PhotoCrop, Double> = label == "Zoom" ? \.zoom : (label == "Crop horizontal" ? \.panX : \.panY)
            let zoom = label == "Zoom"
            let range: ClosedRange<Double> = zoom ? -2...2 : -1...1
            let value = Binding<Double>(get: {
                let current = model.crop(for: slot)[keyPath: field]
                return zoom ? log10(current) : current
            }, set: { value in
                guard let id = model.shotID(for: slot.id) else { return }
                var adjusted = model.crop(for: slot)
                adjusted[keyPath: field] = zoom ? pow(10, value) : value
                model.setCrop(adjusted, for: slot.id, photoID: id)
            })
            let percent = model.crop(for: slot)[keyPath: field] * 100
            cropSlider(label, value: value, range: range, readout: "\(Int(percent.rounded()))%",
                       onEditingChanged: { if !$0 { model.savePageDraft() } })
        }
    }

    private func slotSlider(_ label: String, slot: PhotoSlot, field: WritableKeyPath<PhotoSlot, Double>,
                            range: ClosedRange<Double>) -> some View {
        let value = Binding<Double>(get: {
            model.template.photoSlots.first(where: { $0.id == slot.id })?[keyPath: field] ?? slot[keyPath: field]
        }, set: { newValue in
            var slots = model.template.photoSlots
            guard let index = slots.firstIndex(where: { $0.id == slot.id }) else { return }
            slots[index][keyPath: field] = newValue
            model.template.slots = slots
        })
        return cropSlider(label, value: value, range: range, readout: "\(Int((value.wrappedValue * 100).rounded()))%")
    }

    private func cropSlider(_ label: String, value: Binding<Double>, range: ClosedRange<Double>, readout: String,
                            onEditingChanged: @escaping (Bool) -> Void = { _ in }) -> some View {
        VStack(spacing: 2) {
            HStack {
                Text(label)
                Spacer()
                Text(readout).monospacedDigit().foregroundStyle(Palette.muted)
            }
            .font(.caption)
            Slider(value: value, in: range, step: 0.01, label: { Text(label) }, onEditingChanged: onEditingChanged)
                .labelsHidden()
                .accessibilityLabel(label)
        }
    }

    private var templateFooter: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !model.libraryStatus.isEmpty {
                Text(model.libraryStatus).font(.caption).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("Save Template") { model.saveTemplate() }
                    .buttonStyle(ActionButton())
                    .disabled(!model.dirty)
                Spacer()
                Button("Revert") { model.resetTemplate() }.disabled(!model.dirty)
            }
        }
    }

    private var printInspector: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack {
                Text("Printer").font(.headline)
                Spacer()
                Button { model.refreshPrinters() } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Refresh Printers")
                    .disabled(model.loadingPrinters)
            }
            Picker("Printer", selection: Binding(get: { model.printerID }, set: { id in model.changePrinter(id) })) {
                if model.printerID.isEmpty { Text("No printer selected").tag("") }
                ForEach(model.printers) { Text($0.name).tag($0.id) }
            }
            .labelsHidden()
            .accessibilityLabel("Printer")
            .disabled(model.printers.isEmpty || model.loadingPrinters)
            Divider()
            Text("Printer paper").font(.headline)
            if model.loadingPapers || model.loadingPrinters {
                ProgressView().controlSize(.small)
            } else {
                Picker("Printer paper", selection: $model.paperID) {
                    if model.paperID.isEmpty { Text("Choose supported paper").tag("") }
                    ForEach(model.papers) { Text($0.label).tag($0.id) }
                }
                .labelsHidden()
                .accessibilityLabel("Printer Paper")
                .disabled(model.papers.isEmpty)
                if !model.papers.isEmpty && BoothPrinting.matchingPaper(model.template.paper, model.papers) == nil {
                    Text("The printer doesn’t list \(model.template.paper.inches). Choose another supported paper to print.")
                        .font(.caption)
                        .foregroundStyle(Palette.orange)
                }
                if model.alternatePaper {
                    Text("The full composition will fit on the selected paper.")
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                } else if let paper = model.activePaper, !paper.borderless {
                    Text("The full composition will fit inside the printer margins.")
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                }
            }
            Divider()
            if !model.layoutReady {
                Text(model.template.photoSlots.isEmpty ? "Select a gallery photo to print." : "Assign a photo to each slot before printing.")
                    .font(.callout)
                    .foregroundStyle(Palette.muted)
            }
            HStack {
                Button("Test Print") { model.printPhoto(test: true) }
                    .disabled(!model.printReady)
                Spacer()
                Button { model.printPhoto(test: false) } label: {
                    Label("Print", systemImage: "printer.fill")
                        .frame(minWidth: 74)
                }
                .buttonStyle(ActionButton())
                .disabled(!model.printReady)
            }
            if !model.printStatus.isEmpty {
                Text(model.printStatus)
                    .font(.callout)
                    .foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func showCustomPaper() {
        customWidth = (model.template.paper.width / 72).formatted(.number.precision(.fractionLength(0...3)))
        customHeight = (model.template.paper.height / 72).formatted(.number.precision(.fractionLength(0...3)))
        sheet = .customPaper
    }

    private var customPaper: PaperSize? {
        let style = FloatingPointFormatStyle<Double>.number
        guard let width = try? style.parseStrategy.parse(customWidth),
              let height = try? style.parseStrategy.parse(customHeight) else { return nil }
        let paper = PaperSize(width: width * 72, height: height * 72)
        return paper.isValid ? paper : nil
    }

    private func editSheet(_ active: Sheet) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(active == .customPaper ? "Custom paper size" : active == .newEvent ? "New event" : "Rename event")
                .font(.title2.weight(.semibold))
            if active == .customPaper {
                Text("Enter dimensions in inches. Orientation controls which edge goes across.")
                    .font(.callout)
                    .foregroundStyle(Palette.muted)
                TextField("Width (in)", text: $customWidth)
                TextField("Height (in)", text: $customHeight)
                Text("Each edge can be 1–24 inches.").font(.caption).foregroundStyle(Palette.muted)
            } else {
                TextField("Event name", text: $eventName)
            }
            HStack {
                Spacer()
                Button("Cancel") { sheet = nil }.keyboardShortcut(.cancelAction)
                Button(active == .newEvent ? "Create Event" : "Save") {
                    switch active {
                    case .newEvent: model.newEvent(eventName)
                    case .renameEvent: model.renameEvent(eventName)
                    case .customPaper:
                        if let customPaper { model.template.paper = customPaper }
                    }
                    sheet = nil
                }
                .keyboardShortcut(.defaultAction)
                .disabled(active == .customPaper ? customPaper == nil : eventName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(22)
        .frame(width: 370)
        .background(Palette.surface)
    }
}

private struct GalleryPhoto: View {
    let shot: Shot
    let selected: Bool
    @State private var thumbnail: CGImage?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ZStack(alignment: .topTrailing) {
                Rectangle().fill(Palette.stage)
                if let thumbnail {
                    Image(decorative: thumbnail, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 105, height: 64)
                        .clipped()
                }
                if selected {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Palette.accent)
                        .padding(5)
                }
            }
            .frame(width: 105, height: 64)
            .clipShape(RoundedRectangle(cornerRadius: 5))
            Text(shot.taken.formatted(date: .omitted, time: .standard))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(Palette.muted)
                .lineLimit(1)
        }
        .padding(4)
        .background(RoundedRectangle(cornerRadius: 8).fill(selected ? Palette.accent.opacity(0.12) : .clear))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(selected ? Palette.accent : Palette.border))
        .task(id: shot.id) {
            let url = shot.url
            thumbnail = await Task.detached(priority: .utility) { try? Composition.image(url, maxPixels: 230) }.value
        }
    }
}

private struct ActionButton: ButtonStyle {
    @Environment(\.isEnabled) var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .foregroundStyle(enabled ? Color(red: 0.13, green: 0.08, blue: 0.23) : Palette.muted)
            .background(enabled ? Palette.accent.opacity(configuration.isPressed ? 0.72 : 1) : Palette.border,
                        in: RoundedRectangle(cornerRadius: 7))
    }
}

private extension View {
    func boothCard() -> some View {
        background(Palette.surface, in: RoundedRectangle(cornerRadius: 13))
            .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Palette.border).allowsHitTesting(false))
    }
}
