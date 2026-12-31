import Foundation
@_exported import LastDB

/// The device side: this app's own LastDB node, set up from the code that the host shows.
///
///     let device = LastDBDevice(app: "Notes")
///     let databases = try await device.connect(scannedText)   // the first time
///     let databases = try await device.open()                 // each start after that
///     try await device.run { db in try db.getRecord(...) }
///
/// The key is kept in the Keychain of this device only.
public final class LastDBDevice: @unchecked Sendable {
    /// A database this device was given.
    public struct Database: Codable, Sendable, Equatable {
        public let id: String
        /// The name it has on the host.
        public let name: String?
        /// `read` or `write`.
        public let role: String
    }

    public struct NotConnected: LocalizedError, Sendable {
        public var errorDescription: String? { "This device is not connected yet." }
    }

    public static let cloud = "https://api.lastdb.com"

    private let core = CoreThread()
    private let lifecycle = DeviceLifecycle()
    private let relayURL: String
    private let seedStore: any SeedStore
    /// Holds the node's home and, once connected, the list of databases.
    private let directory: URL
    /// These three are used on the core thread only.
    private var db: LastDB?
    private var registered = false
    private var setup: (code: DeviceCode, run: DeviceSetup)?

    private var home: URL { directory.appendingPathComponent("node", isDirectory: true) }
    private var list: URL { directory.appendingPathComponent("databases.json") }

    /// `app` names the folder and the Keychain item, so it must not change between versions.
    /// Pass `relayURL` only to try the app against `lastdb dev`.
    public init(app: String, relayURL: String = LastDBDevice.cloud, directory: URL? = nil, seedStore: (any SeedStore)? = nil) {
        self.relayURL = relayURL
        self.directory = directory
            ?? URL.applicationSupportDirectory.appendingPathComponent("\(app)-device", isDirectory: true)
        self.seedStore = seedStore ?? KeychainSeedStore(account: "device:\(app)")
    }

    /// Set this device up from the text of the host's code. What an earlier code set up is
    /// replaced. After an error, call it again with the same code: it goes on where it was.
    public func connect(
        _ text: String,
        patience: TimeInterval = 120,
        onProgress: @escaping @Sendable (DeviceSetup.Progress) -> Void = { _ in }
    ) async throws -> [Database] {
        try await connect(try DeviceCode(text), patience: patience, onProgress: onProgress)
    }

    /// Set this device up from a code an app has already read. This keeps compatibility
    /// adapters in the app while the library remains the one owner of device setup.
    public func connect(
        _ code: DeviceCode,
        patience: TimeInterval = 120,
        onProgress: @escaping @Sendable (DeviceSetup.Progress) -> Void = { _ in }
    ) async throws -> [Database] {
        try await lifecycle.run { [self] in
            let run = try await core.run { [self] () -> DeviceSetup in
                if let setup, setup.code.seed == code.seed { return setup.run }
                let run = DeviceSetup(code: code, node: Node(device: self), patience: patience, onProgress: onProgress)
                setup = (code, run)
                return run
            }
            let ids = try await run.run()
            let databases = zip(ids, code.databases).map { Database(id: $0, name: $1.name, role: $1.role) }
            try await core.run { [self] in
                try JSONEncoder().encode(databases).write(to: list, options: .atomic)
                setup = nil
            }
            return databases
        }
    }

    /// Open the node this device already has. It needs no network. Nil: show the scanner.
    public func open() async throws -> [Database]? {
        try await lifecycle.run { [self] in
            try await core.run { [self] in
                guard let data = try? Data(contentsOf: list), let seed = try seedStore.load() else { return nil }
                if db == nil { try start(seed: seed) }
                return try JSONDecoder().decode([Database].self, from: data)
            }
        }
    }

    /// Work with the node. Calls run one after the other, away from the main thread.
    public func run<T>(_ work: @escaping (LastDB) throws -> T) async throws -> T {
        try await core.run { [self] in
            guard let db else { throw NotConnected() }
            return try work(db)
        }
    }

    /// Send and fetch changes, for `budget` at most while there is more to do. Nothing syncs
    /// until the app calls this. Being offline does not throw: the report says how each database
    /// ended, and `db.changes` which records are new.
    @discardableResult
    public func sync(budget: Duration = .seconds(5)) async throws -> SyncReport {
        try await core.run { [self] in
            guard let db else { throw NotConnected() }
            try register()
            return try db.sync(budget: budget)
        }
    }

    /// Close this process's handle to the node, keeping its key, databases and local data.
    /// Another part of the same app can then open the same node without making a second
    /// identity or copying its home.
    public func close() async throws {
        try await lifecycle.close { [self] in
            try await core.run { [self] in
                try db?.close()
                db = nil
                registered = false
                setup = nil
            }
        }
    }

    /// Forget the key and everything on this device. On the host, remove the device too.
    public func disconnect() async throws {
        try await lifecycle.close { [self] in
            try await core.run { [self] in
                setup = nil
                try clear()
                try seedStore.delete()
            }
        }
    }

    // MARK: - On the core thread

    private func start(seed: Data) throws {
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        db = try LastDB.open(Configuration(
            dataDirectory: home, relayURL: relayURL, seedStore: seedStore, seed: seed,
            persistInjectedSeed: false, allowNewHomeWithoutSeed: false
        ))
    }

    private func clear() throws {
        try? db?.close()
        db = nil
        registered = false
        if FileManager.default.fileExists(atPath: directory.path) {
            try FileManager.default.removeItem(at: directory)
        }
    }

    private func register() throws {
        guard !registered, let db else { return }
        // A `lastdb dev` relay on this Mac has no accounts.
        let local = ["127.0.0.1", "localhost", "[::1]", "::1"].contains(URL(string: relayURL)?.host() ?? "")
        if !local { try db.connectCloud() }
        registered = true
    }

    /// Why a database did not sync during the setup.
    private struct SyncProblem: LocalizedError { let errorDescription: String? }

    /// The setup's view of this device.
    private struct Node: DeviceNode {
        unowned let device: LastDBDevice

        func begin(seed: Data) async throws {
            try await device.core.run { [device] in
                try device.clear()
                try device.seedStore.save(seed)
                try device.start(seed: seed)
            }
        }

        func register() async throws {
            try await device.core.run { [device] in try device.register() }
        }

        func join(link: String, name: String?) async throws -> String {
            try await device.run { db in try db.acceptLink(link: link, name: name ?? "shared").id }
        }

        func sync() async throws {
            let report = try await device.run { db in try db.sync(budget: .zero) }
            if let failed = report.databases.first(where: { $0.outcome != .ok }) {
                throw SyncProblem(errorDescription: failed.reason ?? "\(failed.outcome)")
            }
        }

        func role(database: String) async throws -> String? {
            try await device.run { db in try db.databaseRole(database: database) }
        }
    }
}

/// Keeps setup and open work on the owning side of the close boundary. Closing rejects
/// new work, cancels every operation already admitted, and waits until none can enqueue
/// another core-thread mutation before it closes the node.
private actor DeviceLifecycle {
    private struct Operation: Sendable {
        let cancel: @Sendable () -> Void
        let drained: Task<Void, Never>
    }

    private var operations: [UUID: Operation] = [:]
    private var isClosing = false

    func run<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        guard !isClosing else { throw CancellationError() }
        let id = UUID()
        let task = Task { try await work() }
        let drained = Task { _ = try? await task.value }
        operations[id] = Operation(cancel: { task.cancel() }, drained: drained)
        defer { operations[id] = nil }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    func close(_ work: @escaping @Sendable () async throws -> Void) async throws {
        guard !isClosing else { throw CancellationError() }
        isClosing = true
        defer { isClosing = false }

        let admitted = Array(operations.values)
        for operation in admitted {
            operation.cancel()
        }
        for operation in admitted {
            await operation.drained.value
        }
        try await work()
    }
}

/// One thread with a 64 MiB stack that runs every call into the LastDB core, in order. The
/// core needs more stack than a Swift task has.
private final class CoreThread: @unchecked Sendable {
    private final class Queue: @unchecked Sendable {
        let condition = NSCondition()
        var jobs: [() -> Void] = []
        var ended = false
    }

    private let queue = Queue()

    init() {
        let thread = Thread { [queue] in
            while true {
                queue.condition.lock()
                while queue.jobs.isEmpty, !queue.ended { queue.condition.wait() }
                guard !queue.jobs.isEmpty else { return queue.condition.unlock() }
                let job = queue.jobs.removeFirst()
                queue.condition.unlock()
                job()
            }
        }
        thread.name = "lastdb-device"
        thread.stackSize = 64 * 1024 * 1024
        thread.start()
    }

    deinit {
        queue.condition.lock()
        queue.ended = true
        queue.condition.signal()
        queue.condition.unlock()
    }

    func run<T>(_ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.condition.lock()
            queue.jobs.append { continuation.resume(with: Result(catching: work)) }
            queue.condition.signal()
            queue.condition.unlock()
        }
    }
}
