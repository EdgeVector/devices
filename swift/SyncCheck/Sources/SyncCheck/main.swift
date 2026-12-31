import Foundation
import LastDBDevices

// Connects phones to a Mac with the library and nothing else, then checks after every step
// that the Mac and each phone hold exactly the same records. `scripts/sync-check.sh` starts
// the Mac's LastDB and passes: the relay, a scratch folder, the `devices` command and the
// command that reads and writes on the Mac.

setvbuf(stdout, nil, _IONBF, 0)
let relay = CommandLine.arguments[1]
let scratch = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let devicesCommand = CommandLine.arguments[3]
let macCommand = CommandLine.arguments[4]

let schema = "devices/Device"
/// How long a step may take until everyone agrees.
let limit = Duration.seconds(30)

struct Failed: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}

/// A record of the check: only `name` differs.
struct Entry: Codable {
    var node_key: String
    var name: String
    var kind = "ios"
    var created_at_ms = 1
    var grants: [String] = []
}

/// The Mac's side of the shared database, as an app on the Mac uses it.
enum Mac {
    static func put(_ records: [String: String]) throws {
        let json = String(decoding: try JSONEncoder().encode(records), as: UTF8.self)
        _ = try run(["put", json])
    }

    static func delete(_ key: String) throws { _ = try run(["delete", key]) }

    static func records() throws -> [String: String] {
        try JSONDecoder().decode([String: String].self, from: try run(["list"]))
    }

    private static func run(_ arguments: [String]) throws -> Data {
        let process = Process(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: macCommand)
        process.arguments = arguments
        process.standardOutput = output
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw Failed("the Mac could not \(arguments[0])") }
        return data
    }
}

/// One phone: what it keeps between starts, and the running library.
final class Phone {
    let name: String
    private let seeds = MemorySeedStore()
    private(set) var device: LastDBDevice?
    private var database = ""

    init(_ name: String) { self.name = name }

    private func make(_ relay: String) -> LastDBDevice {
        let made = LastDBDevice(app: "check", relayURL: relay, directory: scratch.appendingPathComponent(name), seedStore: seeds)
        device = made
        return made
    }

    func connect(_ code: DeviceHost.Code) async throws {
        let databases = try await make(relay).connect(code.text, patience: 30)
        guard databases.count == 1, databases[0].role == "write" else { throw Failed("\(name) did not get its access") }
        database = databases[0].id
        guard try await device!.run({ try $0.nodeKey() }) == code.nodeKey else { throw Failed("\(name) has another key") }
    }

    /// Quit the app. What is not sent yet waits on the disk.
    func quit() async throws {
        try await device?.run { try $0.close() }
        device = nil
    }

    /// Start the app again. Without a network, the relay is an address that nobody answers.
    func start(online: Bool = true) async throws {
        guard try await make(online ? relay : "http://127.0.0.1:9").open()?.count == 1 else {
            throw Failed("\(name) forgot its database")
        }
    }

    func put(_ records: [String: String]) async throws {
        let id = database
        try await device!.run { db in
            for (key, text) in records {
                _ = try db.putRecord(database: id, schema: schema, hash: key, record: Entry(node_key: key, name: text))
            }
        }
    }

    func delete(_ key: String) async throws {
        let id = database
        _ = try await device!.run { try $0.deleteRecord(database: id, schema: schema, hash: key) }
    }

    /// One sync. A database that could not finish is a failed one here.
    func sync() async throws {
        let report = try await device!.sync()
        if let failed = report.databases.first(where: { $0.outcome != .ok }) {
            throw Failed("\(failed.outcome): \(failed.reason ?? "")")
        }
    }

    /// One sync without a network. It must say so, and count what waits.
    func syncOffline() async throws {
        let report = try await device!.sync()
        guard let held = report.databases.first(where: { $0.id == database }), held.outcome == .offline, held.unsent > 0 else {
            throw Failed("a sync without a network said \(report)")
        }
    }

    func records() async throws -> [String: String] {
        let id = database
        return try await device!.run { db in
            var found: [String: String] = [:]
            for address in try db.listRecords(database: id, schema: schema) {
                found[address.hash] = try db.getRecord(database: id, schema: schema, hash: address.hash, as: Entry.self)?.1.name
            }
            return found
        }
    }
}

let clock = ContinuousClock()
/// What every side has to hold.
var expected: [String: String] = [:]
var running: [Phone] = []

@MainActor func difference(_ held: [String: String]) -> String {
    let missing = expected.keys.filter { held[$0] == nil }.count
    let extra = held.keys.filter { expected[$0] == nil }.count
    let old = expected.filter { held[$0.key] != nil && held[$0.key] != $0.value }.count
    return "\(missing) missing, \(extra) too many, \(old) out of date"
}

/// Do `work`, then wait until the Mac and every running phone hold `expected`.
@MainActor func step(_ title: String, _ work: @MainActor () async throws -> Void) async throws {
    let start = clock.now
    try await work()
    var wrong: [String] = []
    repeat {
        wrong = []
        for phone in running {
            // One failed turn is a network hiccup; not agreeing in time is the failure.
            do { try await phone.sync() } catch { wrong.append("\(phone.name): \(error.localizedDescription)") }
            let held = try await phone.records()
            if held != expected { wrong.append("\(phone.name): \(difference(held))") }
        }
        let held = try Mac.records()
        if held != expected { wrong.append("Mac: \(difference(held))") }
        if wrong.isEmpty {
            let took = (clock.now - start).components
            let seconds = Double(took.seconds) + Double(took.attoseconds) / 1e18
            print(String(format: "ok   %5.1f s  %4d records  ", seconds, expected.count) + title)
            return
        }
        try await Task.sleep(for: .milliseconds(200))
    } while clock.now - start < limit
    throw Failed("\(title)\n     " + wrong.joined(separator: "\n     "))
}

/// Every round has records of its own.
let round = scratch.lastPathComponent

func batch(_ prefix: String, _ count: Int) -> [String: String] {
    Dictionary(uniqueKeysWithValues: (1...count).map { ("\(round)-\(prefix)-\($0)", "\(prefix) \($0)") })
}

@MainActor func expect(_ records: [String: String]) { expected.merge(records) { $1 } }

@MainActor func check() async throws {
    let host = DeviceHost(command: [devicesCommand])
    let one = Phone("phone one"), two = Phone("phone two")

    // Not empty in a second round.
    expected = try Mac.records()
    let before = batch("before", 50)
    try Mac.put(before)
    expect(before)

    try await step("a phone connects and gets what the Mac already had") {
        try await one.connect(try await host.add(name: "Phone", databases: ["notes"]))
        running = [one]
    }
    try await step("the phone writes, the Mac gets it") {
        try await one.put(["\(round)-hello": "from the phone"])
        expect(["\(round)-hello": "from the phone"])
    }
    try await step("the Mac writes, the phone gets it") {
        try Mac.put(["\(round)-answer": "from the Mac"])
        expect(["\(round)-answer": "from the Mac"])
    }
    try await step("the Mac changes the phone's record") {
        try Mac.put(["\(round)-hello": "changed on the Mac"])
        expect(["\(round)-hello": "changed on the Mac"])
    }
    try await step("the phone changes the Mac's record") {
        try await one.put(["\(round)-answer": "changed on the phone"])
        expect(["\(round)-answer": "changed on the phone"])
    }
    try await step("each side deletes a record of the other") {
        try await one.delete("\(round)-before-1")
        try Mac.delete("\(round)-hello")
        expected["\(round)-before-1"] = nil
        expected["\(round)-hello"] = nil
    }
    try await step("both write 100 records at the same time") {
        let mine = batch("busy-phone", 100), theirs = batch("busy-mac", 100)
        async let mac: Void = Task.detached { try Mac.put(theirs) }.value
        try await one.put(mine)
        try await mac
        expect(mine)
        expect(theirs)
    }
    try await step("a second phone connects and gets everything") {
        try await two.connect(try await host.add(name: "Phone", databases: ["notes"]))
        running = [one, two]
    }
    try await step("one phone writes, the other phone gets it") {
        try await two.put(["\(round)-wave": "from phone two"])
        expect(["\(round)-wave": "from phone two"])
    }
    try await step("a phone that was closed catches up on 300 records") {
        try await one.quit()
        let missed = batch("missed", 300)
        try Mac.put(missed)
        expect(missed)
        try await one.start()
    }
    let offline = batch("offline", 25)
    try await two.quit()
    try await two.start(online: false)
    try await two.put(offline)
    let tried = clock.now
    try await two.syncOffline()
    print("     (one sync without a network gave up after \((clock.now - tried).components.seconds) s)")
    guard try await two.records().count == expected.count + offline.count else {
        throw Failed("phone two does not hold what it wrote offline")
    }
    guard try Mac.records() == expected else { throw Failed("phone two was not offline") }
    try await step("a phone that wrote without a network sends it later") {
        try await two.quit()
        expect(offline)
        try await two.start()
    }
    for phone in running { try await phone.quit() }
}

do {
    try await check()
    print("sync check: the Mac and both phones agreed after every step")
} catch {
    print("FAIL  \(error)")
    exit(1)
}
