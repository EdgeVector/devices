// swift-tools-version: 5.9
import PackageDescription

/// Both sides of "connect a phone": `DeviceHost` on the Mac that shows the code, and
/// `LastDBDevice` in the app that scans it. It brings the LastDB SDK along, so an app adds
/// this one package.
let package = Package(
    name: "LastDBDevices",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "LastDBDevices", targets: ["LastDBDevices"])],
    dependencies: [.package(url: "https://github.com/EdgeVector/lastdb", .upToNextMinor(from: "0.1.19"))],
    targets: [
        .target(
            name: "LastDBDevices",
            dependencies: [.product(name: "LastDB", package: "lastdb")],
            path: "swift/Sources/LastDBDevices"
        )
    ]
)
