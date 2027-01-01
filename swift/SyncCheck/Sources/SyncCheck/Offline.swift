import Foundation

/// What the phone without a network needs to go on.
private struct Away: Codable {
    let name: String
    let seed: Data?
    let database: String
    let records: [String: String]
    /// How many records it held before.
    let held: Int
}

/// The phone writes `records` in a process of its own, whose relay is an address that nobody
/// answers. One process uses one relay on this machine, so the others cannot be in it.
@MainActor func writeElsewhere(as phone: Phone, _ records: [String: String], held: Int) async throws {
    let away = Away(name: phone.name, seed: try phone.seed(), database: phone.database, records: records, held: held)
    let app = Process(), input = Pipe()
    app.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    app.arguments = ["http://127.0.0.1:9", scratch.path, devicesCommand, macCommand, "offline"]
    app.standardInput = input
    let ended = AsyncStream<Int32> { stream in
        app.terminationHandler = { stream.yield($0.terminationStatus); stream.finish() }
    }
    try app.run()
    try input.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(away))
    try input.fileHandleForWriting.close()
    for await status in ended where status != 0 { throw Failed("\(phone.name) stopped without a network") }
}

/// The other side of ``writeElsewhere``.
@MainActor func writeOffline() async throws {
    let away = try JSONDecoder().decode(Away.self, from: FileHandle.standardInput.readToEnd() ?? Data())
    let phone = Phone(away.name, seed: away.seed, database: away.database)
    try await phone.start()
    try await phone.put(away.records)
    let tried = clock.now
    try await phone.syncOffline()
    print("     (one sync without a network gave up after \((clock.now - tried).components.seconds) s)")
    guard try await phone.records().count == away.held + away.records.count else {
        throw Failed("\(phone.name) does not hold what it wrote offline")
    }
    try await phone.quit()
}
