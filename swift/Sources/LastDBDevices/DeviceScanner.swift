#if os(iOS)
import AVFoundation
import SwiftUI
import UIKit

/// The camera, looking for a host's code. `onCode` gets the text once. The app's Info.plist
/// needs `NSCameraUsageDescription`. Offer a text field too: a device can have no camera.
public struct DeviceScanner: UIViewControllerRepresentable {
    private let onCode: (String) -> Void

    public init(onCode: @escaping (String) -> Void) {
        self.onCode = onCode
    }

    public func makeUIViewController(context: Context) -> UIViewController {
        ScannerController(onCode: onCode)
    }

    public func updateUIViewController(_ controller: UIViewController, context: Context) {}
}

private final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let onCode: (String) -> Void
    private let capture = AVCaptureSession()
    private let queue = DispatchQueue(label: "lastdb.device-scanner")
    private var preview: AVCaptureVideoPreviewLayer?
    private var taken = false
    /// Keeps the picture upright when the device turns.
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var rotationWatch: NSKeyValueObservation?

    init(onCode: @escaping (String) -> Void) {
        self.onCode = onCode
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        Task { [weak self] in
            if await AVCaptureDevice.requestAccess(for: .video) { self?.prepare() }
        }
    }

    private func prepare() {
        let output = AVCaptureMetadataOutput()
        guard let camera = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: camera),
              capture.canAddInput(input), capture.canAddOutput(output)
        else { return }
        capture.addInput(input)
        capture.addOutput(output)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return }
        output.metadataObjectTypes = [.qr]
        output.setMetadataObjectsDelegate(self, queue: .main)

        let layer = AVCaptureVideoPreviewLayer(session: capture)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        preview = layer
        let rotation = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: layer)
        self.rotation = rotation
        rotationWatch = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak layer] now, _ in
            let angle = now.videoRotationAngleForHorizonLevelPreview
            DispatchQueue.main.async {
                guard let connection = layer?.connection, connection.isVideoRotationAngleSupported(angle) else { return }
                connection.videoRotationAngle = angle
            }
        }
        if view.window != nil { turn(on: true) }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if preview != nil { turn(on: true) }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        turn(on: false)
    }

    private func turn(on: Bool) {
        let capture = capture
        queue.async { on ? capture.startRunning() : capture.stopRunning() }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection
    ) {
        guard !taken else { return }
        for case let object as AVMetadataMachineReadableCodeObject in objects {
            guard let text = object.stringValue, DeviceCode.matches(text) else { continue }
            taken = true
            turn(on: false)
            onCode(text)
            return
        }
    }
}
#endif
