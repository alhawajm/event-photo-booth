import SwiftUI

struct PrintPreviewEditor: View {
    @ObservedObject var model: BoothModel
    @State private var activeSlot: UUID?

    var body: some View {
        VStack(spacing: 0) {
            pagePreview
            zoomControls
        }
        .id(model.eventID)
    }

    private var pagePreview: some View {
        GeometryReader { geometry in
            let viewport = CGRect(origin: .zero, size: geometry.size).insetBy(dx: 10, dy: 10)
            let page = Composition.placement(model.template.canvas, in: viewport, fill: false)
            let bounds = CGRect(origin: .zero, size: page.size)
            let artwork = model.framedArtwork.map {
                Composition.placement($0.size, in: bounds, fill: model.template.frameFit == .fill)
            } ?? bounds
            ZStack(alignment: .topLeading) {
                Canvas { context, _ in
                    var context = context
                    context.clip(to: Path(bounds))
                    context.fill(Path(bounds), with: .color(.white))
                    if model.template.artworkBehindPhotos == true {
                        drawArtwork(in: context, rect: artwork, page: bounds)
                    }
                    for slot in model.previewSlots {
                        guard let id = model.shotID(for: slot.id), let photo = model.framedPhotos[id] else { continue }
                        var layer = context
                        let opening = opening(for: slot, artwork: artwork, page: bounds)
                        layer.clip(to: Path(flipped(opening, in: bounds)))
                        let crop = model.crop(for: slot)
                        let photoRect = crop.destination(source: photo.size, opening: opening)
                        layer.draw(Image(decorative: photo, scale: 1), in: flipped(photoRect, in: bounds))
                    }
                    if model.template.artworkBehindPhotos != true {
                        drawArtwork(in: context, rect: artwork, page: bounds)
                    }
                }
                .allowsHitTesting(false)

                ForEach(model.previewSlots) { slot in
                    if let id = model.shotID(for: slot.id), let photo = model.framedPhotos[id] {
                        let rect = opening(for: slot, artwork: artwork, page: bounds)
                        let visible = rect.intersection(bounds)
                        if !visible.isEmpty {
                            let hit = flipped(visible, in: bounds)
                            PhotoCropControls(
                                crop: model.crop(for: slot), source: photo.size, opening: rect.size,
                                selected: activeSlot == slot.id, select: { activeSlot = slot.id },
                                change: { model.setCrop($0, for: slot.id, photoID: id) },
                                finish: { model.savePageDraft() }
                            )
                            .id(id)
                            .frame(width: hit.width, height: hit.height)
                            .position(x: hit.midX, y: hit.midY)
                        }
                    }
                }
            }
            .frame(width: page.width, height: page.height)
            .position(x: page.midX, y: page.midY)
        }
    }

    private var zoomControls: some View {
        HStack(spacing: 8) {
            Spacer()
            if let slot = model.previewSlots.first(where: { $0.id == activeSlot }),
               let id = model.shotID(for: slot.id), model.framedPhotos[id] != nil {
                let crop = model.crop(for: slot)
                Button { setZoom(crop.scaled(by: 1 / 1.1), slot: slot, photoID: id) } label: {
                    Image(systemName: "minus")
                }
                .accessibilityLabel("Zoom out")
                .help("Zoom out")
                .disabled(crop.zoom <= PhotoCrop.zoomRange.lowerBound)
                HStack(spacing: 2) {
                    TextField("Zoom", value: Binding(
                        get: { model.crop(for: slot).zoom * 100 },
                        set: { setZoom(model.crop(for: slot).zoomed(to: $0 / 100), slot: slot, photoID: id) }
                    ), format: .number.grouping(.never).precision(.fractionLength(0...1)))
                    .multilineTextAlignment(.trailing)
                    .monospacedDigit()
                    .frame(width: 57)
                    .accessibilityLabel("Photo zoom percentage")
                    Text("%").accessibilityHidden(true)
                }
                .id(id)
                Button { setZoom(crop.scaled(by: 1.1), slot: slot, photoID: id) } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("Zoom in")
                .help("Zoom in")
                .disabled(crop.zoom >= PhotoCrop.zoomRange.upperBound)
                Button("Reset Crop") { setZoom(PhotoCrop(), slot: slot, photoID: id) }
            } else {
                Text("Select a photo to zoom")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(height: 28)
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
    }

    private func setZoom(_ crop: PhotoCrop, slot: PhotoSlot, photoID: String) {
        model.setCrop(crop, for: slot.id, photoID: photoID)
        model.savePageDraft()
    }

    private func opening(for slot: PhotoSlot, artwork: CGRect, page: CGRect) -> CGRect {
        model.template.photoSlots.isEmpty ? page : slot.rect(in: artwork)
    }

    private func drawArtwork(in context: GraphicsContext, rect: CGRect, page: CGRect) {
        if let image = model.framedArtwork {
            context.draw(Image(decorative: image, scale: 1), in: flipped(rect, in: page))
        }
    }

    private func flipped(_ rect: CGRect, in page: CGRect) -> CGRect {
        CGRect(x: rect.minX, y: page.maxY - rect.maxY, width: rect.width, height: rect.height)
    }
}

private struct PhotoCropControls: View {
    let crop: PhotoCrop
    let source: CGSize
    let opening: CGSize
    let selected: Bool
    let select: () -> Void
    let change: (PhotoCrop) -> Void
    let finish: () -> Void
    @State private var dragStart: PhotoCrop?
    @State private var zoomStart: PhotoCrop?
    @State private var resizeStart: PhotoCrop?

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Color.clear
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        if dragStart == nil { dragStart = crop; select() }
                        guard let dragStart, value.translation != .zero || crop != dragStart else { return }
                        change(value.translation == .zero ? dragStart :
                            dragStart.moved(by: value.translation, source: source, opening: opening))
                    }
                    .onEnded { _ in dragStart = nil; finish() })
                .simultaneousGesture(MagnifyGesture()
                    .onChanged { value in
                        if zoomStart == nil { zoomStart = crop; select() }
                        if let zoomStart { change(zoomStart.scaled(by: value.magnification)) }
                    }
                    .onEnded { _ in zoomStart = nil; finish() })
            if selected {
                Rectangle().strokeBorder(Color.accentColor, lineWidth: 2).allowsHitTesting(false)
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 10, weight: .bold))
                    .frame(width: 24, height: 24)
                    .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 4))
                    .foregroundStyle(.white)
                    .contentShape(Rectangle())
                    .help("Drag outward to zoom in, or inward to zoom out")
                    .gesture(DragGesture(minimumDistance: 1)
                        .onChanged { value in
                            if resizeStart == nil { resizeStart = crop }
                            if let resizeStart {
                                let dx = value.translation.width
                                let dy = value.translation.height
                                let offset = (dx + dy) / max(1, hypot(opening.width, opening.height)) * 2
                                change(resizeStart.scaled(by: exp(offset)))
                            }
                        }
                        .onEnded { _ in resizeStart = nil; finish() })
            }
        }
    }
}

private extension CGImage {
    var size: CGSize { CGSize(width: width, height: height) }
}
