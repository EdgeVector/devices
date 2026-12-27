import Foundation

/// The code that `devices add --kind ios` makes: the key this device becomes, and a share
/// link for each database it was given. It is a secret. Its description shows no part of it.
public struct DeviceCode: Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    public static let family = "lastdb-device-"
    public static let prefix = "lastdb-device-v1."

    public struct Database: Sendable {
        /// The name of the database on the node that owns it.
        public let name: String?
        /// `read` or `write`.
        public let role: String
        let link: String
    }

    /// The name the owner's list has for this device.
    public let name: String
    /// The 32 bytes this device's node key is made from.
    let seed: Data
    public let databases: [Database]

    public var description: String { "DeviceCode(\(name), \(databases.count) databases)" }
    public var debugDescription: String { description }

    public enum Problem: Error, Equatable, Sendable {
        /// The text is no device code.
        case notADeviceCode
        /// A newer version of Devices made the code: the app needs an update.
        case tooNew
        /// It starts like a device code, but part of it is missing or wrong.
        case damaged
        /// The code adds databases to a device that exists. It cannot set one up.
        case noKey
    }

    /// True when the text looks like a device code of any version.
    public static func matches(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(family)
    }

    private struct Body: Decodable {
        struct Entry: Decodable {
            var name: String?
            var role: String
            var link: String
        }
        var v: Int
        var name: String
        var seed: String?
        var databases: [Entry]
    }

    /// Read a code. Members this version does not know are ignored.
    public init(_ text: String) throws {
        let code = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.hasPrefix(Self.family) else { throw Problem.notADeviceCode }
        guard code.hasPrefix(Self.prefix) else { throw Problem.tooNew }
        guard let data = Self.bytes(base64url: String(code.dropFirst(Self.prefix.count))),
              let body = try? JSONDecoder().decode(Body.self, from: data), body.v == 1
        else { throw Problem.damaged }
        guard let text = body.seed else { throw Problem.noKey }
        guard let seed = Self.bytes(base64url: text), seed.count == 32, !body.databases.isEmpty,
              body.databases.allSatisfy({ ["read", "write"].contains($0.role) && $0.link.hasPrefix("lastdb-read-v") })
        else { throw Problem.damaged }
        name = body.name
        self.seed = seed
        databases = body.databases.map { Database(name: $0.name, role: $0.role, link: $0.link) }
    }

    /// A code for one database, from a host that hands over the key and the share link in a
    /// form of its own.
    public init(name: String, seed: Data, database: String?, role: String = "write", link: String) throws {
        guard seed.count == 32, link.hasPrefix("lastdb-read-v") else { throw Problem.damaged }
        self.name = name
        self.seed = seed
        databases = [Database(name: database, role: role, link: link)]
    }

    private static func bytes(base64url text: String) -> Data? {
        var padded = text
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while padded.count % 4 != 0 {
            padded.append("=")
        }
        return Data(base64Encoded: padded)
    }
}
