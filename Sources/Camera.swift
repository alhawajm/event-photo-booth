import AppKit
@preconcurrency import AVFoundation
import CoreImage
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

struct CameraChoice: Identifiable, Sendable {
    let id: String
    let name: String
}

struct CameraControl: Identifiable, Sendable {
    enum Key: String, Sendable { case focus = "Focus", exposure = "Exposure", whiteBalance = "White balance", flash = "Flash", torch = "Torch" }
    struct Option: Hashable, Sendable {
        let value: Int
        let label: String
    }
    var id: Key { key }
    let key: Key
    let options: [Option]
    let selected: Int
}

struct CameraMode: Sendable {
    let name: String
    let controls: [CameraControl]
}

final class CameraEngine: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "EventPhotoBooth.camera", qos: .userInitiated)
    private var input: AVCaptureDeviceInput?
    private var still: AVCapturePhotoOutput?
    private var video: AVCaptureVideoDataOutput?
    private var delegate: StillDelegate?
    private var nextFrame: (id: UUID, continuation: CheckedContinuation<Data, Error>)?
    private var flash = AVCaptureDevice.FlashMode.off
    private lazy var ci = CIContext()

    static func devices() -> [AVCaptureDevice] {
        AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera, .external, .continuityCamera],
                                        mediaType: .video, position: .unspecified).devices
    }

    func configure(_ id: String) async throws -> CameraMode {
        try await perform {
            guard self.delegate == nil, self.nextFrame == nil else {
                throw BoothError.message("Wait for the current shot to finish.")
            }
            guard let device = Self.devices().first(where: { $0.uniqueID == id }) else {
                throw BoothError.message("That camera is no longer connected.")
            }
            let input = try AVCaptureDeviceInput(device: device)
            self.session.beginConfiguration()
            var committed = false
            defer { if !committed { self.session.commitConfiguration() } }
            self.session.inputs.forEach(self.session.removeInput)
            self.session.outputs.forEach(self.session.removeOutput)
            self.input = nil
            self.still = nil
            self.video = nil
            self.flash = .off
            guard self.session.canAddInput(input) else { throw BoothError.message("macOS cannot open that camera.") }
            self.session.addInput(input)
            self.input = input

            let output = AVCapturePhotoOutput()
            if self.session.canSetSessionPreset(.photo) { self.session.sessionPreset = .photo }
            if self.session.canAddOutput(output) {
                self.session.addOutput(output)
                if output.connection(with: .video) != nil {
                    self.still = output
                    if let largest = device.activeFormat.supportedMaxPhotoDimensions.max(by: {
                        Int64($0.width) * Int64($0.height) < Int64($1.width) * Int64($1.height)
                    }), largest.width > 0, largest.height > 0 {
                        output.maxPhotoDimensions = largest
                    }
                    output.maxPhotoQualityPrioritization = .quality
                } else {
                    self.session.removeOutput(output)
                }
            }
            if self.still == nil {
                if self.session.canSetSessionPreset(.high) { self.session.sessionPreset = .high }
                let video = AVCaptureVideoDataOutput()
                video.alwaysDiscardsLateVideoFrames = true
                guard self.session.canAddOutput(video) else {
                    throw BoothError.message("The camera has no compatible photo or video capture mode.")
                }
                self.session.addOutput(video)
                video.setSampleBufferDelegate(self, queue: self.queue)
                self.video = video
            }

            self.session.commitConfiguration()
            committed = true
            if !self.session.isRunning { self.session.startRunning() }
            guard self.session.isRunning else { throw BoothError.message("The camera could not start.") }

            let dimensions = self.still?.maxPhotoDimensions ?? CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
            let resolution = dimensions.width > 0 && dimensions.height > 0 ? " · \(dimensions.width) × \(dimensions.height)" : ""
            return CameraMode(name: (self.still == nil ? "Video frame" : "Photo capture") + resolution, controls: self.controls())
        }
    }

    func capture() async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard self.session.isRunning, self.delegate == nil, self.nextFrame == nil else {
                    continuation.resume(throwing: BoothError.message("The camera is busy or unavailable."))
                    return
                }
                if let output = self.still, output.connection(with: .video)?.isActive == true {
                    let settings = output.availablePhotoCodecTypes.contains(.jpeg)
                        ? AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
                        : AVCapturePhotoSettings()
                    let size = output.maxPhotoDimensions
                    if size.width > 0 && size.height > 0 { settings.maxPhotoDimensions = size }
                    settings.photoQualityPrioritization = output.maxPhotoQualityPrioritization
                    if output.supportedFlashModes.contains(self.flash) { settings.flashMode = self.flash }
                    let delegate = StillDelegate { result in
                        self.queue.async {
                            self.delegate = nil
                            continuation.resume(with: result)
                        }
                    }
                    self.delegate = delegate
                    output.capturePhoto(with: settings, delegate: delegate)
                } else if self.video != nil {
                    let id = UUID()
                    self.nextFrame = (id, continuation)
                    self.queue.asyncAfter(deadline: .now() + 3) {
                        guard self.nextFrame?.id == id else { return }
                        self.nextFrame = nil
                        continuation.resume(throwing: BoothError.message("The camera did not deliver a video frame."))
                    }
                } else {
                    continuation.resume(throwing: BoothError.message("The photo connection is not active."))
                }
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let continuation = nextFrame?.continuation, let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
        nextFrame = nil
        let image = CIImage(cvPixelBuffer: buffer)
        guard let cg = ci.createCGImage(image, from: image.extent) else {
            continuation.resume(throwing: BoothError.message("Could not read the video frame."))
            return
        }
        continuation.resume(with: Result { try Composition.jpeg(cg) })
    }

    func set(_ key: CameraControl.Key, to value: Int) async throws -> [CameraControl] {
        try await perform {
            guard let device = self.input?.device else { throw BoothError.message("Choose a camera first.") }
            try device.lockForConfiguration()
            defer { device.unlockForConfiguration() }
            switch key {
            case .focus:
                if let mode = AVCaptureDevice.FocusMode(rawValue: value), device.isFocusModeSupported(mode) { device.focusMode = mode }
            case .exposure:
                if let mode = AVCaptureDevice.ExposureMode(rawValue: value), device.isExposureModeSupported(mode) { device.exposureMode = mode }
            case .whiteBalance:
                if let mode = AVCaptureDevice.WhiteBalanceMode(rawValue: value), device.isWhiteBalanceModeSupported(mode) { device.whiteBalanceMode = mode }
            case .flash:
                if let mode = AVCaptureDevice.FlashMode(rawValue: value), self.still?.supportedFlashModes.contains(mode) == true { self.flash = mode }
            case .torch:
                if let mode = AVCaptureDevice.TorchMode(rawValue: value), device.isTorchModeSupported(mode) { device.torchMode = mode }
            }
            return self.controls()
        }
    }

    private func controls() -> [CameraControl] {
        guard let device = input?.device else { return [] }
        var result: [CameraControl] = []
        func add(_ key: CameraControl.Key, _ options: [(Int, String)], selected: Int) {
            guard options.count > 1 else { return }
            result.append(.init(key: key, options: options.map { .init(value: $0.0, label: $0.1) }, selected: selected))
        }
        let focuses: [(AVCaptureDevice.FocusMode, String)] = [(.continuousAutoFocus, "Continuous"), (.autoFocus, "Auto once"), (.locked, "Locked")]
        add(.focus, focuses.filter { device.isFocusModeSupported($0.0) }.map { ($0.0.rawValue, $0.1) }, selected: device.focusMode.rawValue)
        let exposures: [(AVCaptureDevice.ExposureMode, String)] = [(.continuousAutoExposure, "Continuous"), (.autoExpose, "Auto once"), (.locked, "Locked")]
        add(.exposure, exposures.filter { device.isExposureModeSupported($0.0) }.map { ($0.0.rawValue, $0.1) }, selected: device.exposureMode.rawValue)
        let balances: [(AVCaptureDevice.WhiteBalanceMode, String)] = [(.continuousAutoWhiteBalance, "Continuous"), (.autoWhiteBalance, "Auto once"), (.locked, "Locked")]
        add(.whiteBalance, balances.filter { device.isWhiteBalanceModeSupported($0.0) }.map { ($0.0.rawValue, $0.1) }, selected: device.whiteBalanceMode.rawValue)
        if device.hasFlash {
            let flashes: [(AVCaptureDevice.FlashMode, String)] = [(.off, "Off"), (.on, "On"), (.auto, "Auto")]
            add(.flash, flashes.filter { still?.supportedFlashModes.contains($0.0) == true }.map { ($0.0.rawValue, $0.1) }, selected: flash.rawValue)
        }
        if device.hasTorch {
            let torches: [(AVCaptureDevice.TorchMode, String)] = [(.off, "Off"), (.on, "On"), (.auto, "Auto")]
            add(.torch, torches.filter { device.isTorchModeSupported($0.0) }.map { ($0.0.rawValue, $0.1) }, selected: device.torchMode.rawValue)
        }
        return result
    }

    private func perform<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result(catching: work)) }
        }
    }
}

private final class StillDelegate: NSObject, AVCapturePhotoCaptureDelegate {
    private let complete: (Result<Data, Error>) -> Void
    private var processed: Result<Data, Error>?

    init(_ complete: @escaping (Result<Data, Error>) -> Void) { self.complete = complete }

    func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        processed = Result {
            if let error { throw error }
            guard let data = photo.fileDataRepresentation(),
                  let source = CGImageSourceCreateWithData(data as CFData, nil) else {
                throw BoothError.message("The camera returned an unreadable photo.")
            }
            if CGImageSourceGetType(source) as String? == UTType.jpeg.identifier { return data }
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                            kCGImageSourceCreateThumbnailWithTransform: true]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                throw BoothError.message("Could not convert the captured photo to JPEG.")
            }
            return try Composition.jpeg(image)
        }
    }

    func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
        if let error { complete(.failure(error)) }
        else { complete(processed ?? .failure(BoothError.message("The camera did not return a photo."))) }
    }
}

struct LiveCameraView: NSViewRepresentable {
    let session: AVCaptureSession
    func makeNSView(context: Context) -> PreviewSurface { PreviewSurface(session) }
    func updateNSView(_ view: PreviewSurface, context: Context) {}
}

final class PreviewSurface: NSView {
    init(_ session: AVCaptureSession) {
        super.init(frame: .zero)
        wantsLayer = true
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspect
        preview.backgroundColor = NSColor.black.cgColor
        layer = preview
        setAccessibilityLabel("Live camera preview")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}
