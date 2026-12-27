import Foundation

/// What the setup asks of the app's LastDB node.
public protocol DeviceNode: Sendable {
    /// Replace what the app had: close the node, delete its home, keep `seed` in the
    /// Keychain and open a node with it.
    func begin(seed: Data) async throws
    /// Register the node with LastDB Cloud. It is called until it succeeds once.
    func register() async throws
    /// Accept a share link and return the id of the database. `name` is the owner's name
    /// for it. It is called until it succeeds once.
    func join(link: String, name: String?) async throws -> String
    /// One sync turn.
    func sync() async throws
    /// `read`, `submit` or `write`, or nil while the node holds no grant.
    func role(database: String) async throws -> String?
}

/// Sets this device up from one code. A failure on the way, such as a lost connection, is
/// tried again until `patience` runs out, and `run()` can then be called again: it goes on
/// with the same code and keeps what is done.
public actor DeviceSetup {
    public enum Step: Sendable, Equatable {
        /// Opening the node and joining the databases.
        case joining
        /// Joined. Waiting until the owner's grant shows here.
        case waitingForAccess
    }

    public struct Progress: Sendable {
        public let step: Step
        /// Why the last try did not work, or nil.
        public let problem: String?
    }

    /// The owner's grant did not show in time. `problem` is the last failure, or nil when
    /// everything worked and only the grant was missing.
    public struct NoAccess: Error, Sendable {
        public let problem: String?
    }

    private let code: DeviceCode
    private let node: any DeviceNode
    private let patience: TimeInterval
    private let onProgress: @Sendable (Progress) -> Void
    private var begun = false
    private var registered = false
    private var joined: [Int: String] = [:]
    private var running = false

    public init(
        code: DeviceCode,
        node: any DeviceNode,
        patience: TimeInterval = 120,
        onProgress: @escaping @Sendable (Progress) -> Void = { _ in }
    ) {
        self.code = code
        self.node = node
        self.patience = patience
        self.onProgress = onProgress
    }

    /// Set the device up. Returns the ids of the databases in the order of the code, each
    /// with the access that the code promised. Then the app tells the owner's app that it
    /// arrived, in a way of its own, such as a first record.
    ///
    /// Throws what `begin` throws, `NoAccess`, or `CancellationError`.
    public func run() async throws -> [String] {
        guard !running else { throw CancellationError() }
        running = true
        defer { running = false }
        if !begun {
            onProgress(Progress(step: .joining, problem: nil))
            try await node.begin(seed: code.seed)
            begun = true
        }
        let clock = ContinuousClock()
        let end = clock.now.advanced(by: .seconds(patience))
        while true {
            try Task.checkCancellation()
            let (done, problem) = try await turn()
            if done { return code.databases.indices.compactMap { joined[$0] } }
            let step: Step = joined.count == code.databases.count ? .waitingForAccess : .joining
            onProgress(Progress(step: step, problem: problem))
            guard clock.now < end else { throw NoAccess(problem: problem) }
            try await Task.sleep(for: .milliseconds(500))
        }
    }

    /// One try of everything that is still to do.
    private func turn() async throws -> (done: Bool, problem: String?) {
        var problem: String?
        func attempt<T>(_ work: () async throws -> T) async throws -> T? {
            do {
                try Task.checkCancellation()
                return try await work()
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                problem = problem ?? error.localizedDescription
                return nil
            }
        }
        if !registered {
            registered = try await attempt { try await node.register() } != nil
        }
        for (index, database) in code.databases.enumerated() where joined[index] == nil {
            joined[index] = try await attempt { try await node.join(link: database.link, name: database.name) }
        }
        guard joined.count == code.databases.count else { return (false, problem) }
        // Joining may have brought the grant already.
        if try await hasAccess() { return (true, nil) }
        _ = try await attempt { try await node.sync() }
        return (try await hasAccess(), problem)
    }

    private func hasAccess() async throws -> Bool {
        for (index, database) in code.databases.enumerated() {
            try Task.checkCancellation()
            guard let id = joined[index] else { return false }
            let role: String?
            do {
                role = try await node.role(database: id)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                return false
            }
            try Task.checkCancellation()
            guard let role, role == "write" || role == database.role else { return false }
        }
        return true
    }
}
