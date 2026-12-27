// swift-tools-version: 5.9
import PackageDescription

/// The live check of the library: a Mac and its phones, connected and kept in sync. It is a
/// package of its own so that an app that uses the library does not see it.
let package = Package(
    name: "SyncCheck",
    platforms: [.macOS(.v14)],
    dependencies: [.package(name: "LastDBDevices", path: "../..")],
    targets: [
        .executableTarget(
            name: "SyncCheck",
            dependencies: [.product(name: "LastDBDevices", package: "LastDBDevices")]
        )
    ]
)
