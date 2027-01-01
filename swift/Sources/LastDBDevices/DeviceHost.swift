#if os(macOS)
import CoreImage.CIFilterBuiltins
import Foundation

/// The host side, on the Mac that owns the data: makes a device and the code to show it.
///
///     let code = try await DeviceHost().add(name: "Phone", databases: ["notes"])
///     Image(code.qrCode, scale: 1, label: Text("Scan with the phone"))
///
/// It runs the `devices` command of the installed Devices app, which keeps the owner's list
/// of devices. The app cannot be sandboxed.
public struct DeviceHost: Sendable {
    public struct Code: Sendable {
        /// Holds the device's private key. Show it once; do not log or store it.
        public let text: String
        /// The device's public key: `created_by` on every record it writes.
        public let nodeKey: String
        /// The name on the list, such as "Phone 2" when "Phone" was taken.
        public let name: String

        /// The QR code, ready to be shown.
        public var qrCode: CGImage? {
            let filter = CIFilter.qrCodeGenerator()
            filter.message = Data(text.utf8)
            filter.correctionLevel = "L"
            guard let image = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 6, y: 6)) else { return nil }
            return CIContext().createCGImage(image, from: image.extent)
        }
    }

    public struct Failure: LocalizedError, Sendable {
        public let message: String
        public var errorDescription: String? { message }
    }

    private let command: [String]

    /// `command` replaces the installed `devices` command, such as to run it on `lastdb dev`.
    public init(command: [String]? = nil) {
        self.command = command
            ?? [FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/devices").path]
    }

    /// Make a device that may use `databases`, each a name or id with an optional `:read`.
    /// The access is there at once and stays until `remove`, for ten years at most. Remove a
    /// device whose code nobody scanned: until then the code works for whoever has it.
    public func add(name: String, databases: [String]) async throws -> Code {
        try await add(name: name, databases: databases, term: ["--renew-days", "3650"])
    }

    /// Make a temporary grant that expires unless `confirm` is called after the app
    /// independently observes the new device. `minutes` must be a whole number accepted
    /// by the installed Devices command.
    public func add(name: String, databases: [String], trialMinutes: Int) async throws -> Code {
        try await add(name: name, databases: databases, term: ["--trial-minutes", String(trialMinutes)])
    }

    private func add(name: String, databases: [String], term: [String]) async throws -> Code {
        struct Reply: Decodable {
            struct Device: Decodable { var node_key: String; var name: String }
            var device: Device
            var code: String
        }
        let arguments = ["add", "--kind", "ios", "--name", name, "--next-name", "--json"] + term
            + databases.flatMap { ["--database", $0] }
        let reply = try JSONDecoder().decode(Reply.self, from: try await run(arguments))
        return Code(text: reply.code, nodeKey: reply.device.node_key, name: reply.device.name)
    }

    /// Renew a trial after the host has verified the device arrived. This does not itself
    /// verify that the phone connected. `nodeKey` must be the device's 64-character lowercase
    /// hex public key; `renewDays` defaults to 3650 (matching `add`). Calling `confirm` again
    /// is idempotent on retry and never shortens an existing longer renewal.
    public func confirm(_ nodeKey: String, renewDays: Int = 3650) async throws {
        guard nodeKey.utf8.count == 64,
              nodeKey.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) || (UInt8(ascii: "a")...UInt8(ascii: "f")).contains($0) })
        else {
            throw Failure(message: "DeviceHost.confirm requires a 64-character lowercase hex node key")
        }
        guard (1...3650).contains(renewDays) else {
            throw Failure(message: "renewDays must be from 1 to 3650")
        }
        _ = try await run(["confirm", nodeKey, "--renew-days", String(renewDays), "--json"])
    }

    /// Stop a device's access. `device` is its name or node key.
    public func remove(_ device: String) async throws {
        _ = try await run(["remove", device, "--json"])
    }

    private func run(_ arguments: [String]) async throws -> Data {
        let command = command
        return try await Task.detached {
            guard let tool = command.first, FileManager.default.isExecutableFile(atPath: tool) else {
                throw Failure(message: "Devices is not installed. Run: lastdb app install devices")
            }
            let process = Process(), output = Pipe(), errors = Pipe()
            process.executableURL = URL(fileURLWithPath: tool)
            process.arguments = command.dropFirst() + arguments
            process.standardOutput = output
            process.standardError = errors
            process.standardInput = FileHandle.nullDevice
            try process.run()
            // An error message is short, so it cannot fill its pipe while the output is read.
            let data = output.fileHandleForReading.readDataToEndOfFile()
            let words = errors.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else {
                throw Failure(message: String(decoding: words, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
            }
            return data
        }.value
    }
}
#endif
