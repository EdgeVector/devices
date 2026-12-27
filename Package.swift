// swift-tools-version: 5.9
import PackageDescription

/// The device side of Devices, for an iPhone or Mac app. It has no dependencies: the app
/// brings its own LastDB SDK and connects it through `DeviceNode`.
let package = Package(
    name: "LastDBDevices",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "LastDBDevices", targets: ["LastDBDevices"])],
    targets: [.target(name: "LastDBDevices", path: "swift/Sources/LastDBDevices")]
)
