//
//  System.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import Foundation

/// The deployed release `current` points at, read from its directory name: `<UTC timestamp>-<short sha>`.
struct Release: Equatable, Sendable {
    let sha: String
    let deployed: Date

    static func read() -> Release? {
        guard let target = try? FileManager.default.destinationOfSymbolicLink(atPath: Paths.current.path) else {
            return nil
        }
        let name = URL(fileURLWithPath: target).lastPathComponent
        let parts = name.split(separator: "-", maxSplits: 1)
        guard parts.count == 2, let date = releaseStamp.date(from: String(parts[0])) else { return nil }
        return Release(sha: String(parts[1]), deployed: date)
    }

    private static let releaseStamp: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        return formatter
    }()
}

/// A running server process started from the deployed copy.
struct ServerProcess: Identifiable, Equatable, Sendable {
    let pid: Int32
    let kind: ServerKind
    let started: Date

    var id: Int32 { pid }

    /// Every server started from ~/.local/share/applemail, the deployed copy Claude runs. A
    /// development registration running from a working tree is not this app's business.
    static func scan() -> [ServerProcess] {
        guard let output = run("/bin/ps", ["-axww", "-o", "pid=,lstart=,command="]) else { return [] }
        return parse(output)
    }

    /// `ps -o pid=,lstart=,command=` output, reduced to the deployed servers in it.
    static func parse(_ output: String) -> [ServerProcess] {
        var found: [ServerProcess] = []
        for line in output.split(separator: "\n") {
            // pid, then lstart's five fields ("Tue Oct 21 07:26:46 2026"), then the command.
            let fields = line.split(separator: " ", maxSplits: 6, omittingEmptySubsequences: true)
            guard fields.count == 7, let pid = Int32(fields[0]) else { continue }
            let command = String(fields[6])
            guard command.contains("/.local/share/applemail/") else { continue }
            guard let kind = ServerKind.allCases.first(where: { command.hasSuffix("/" + $0.script) }) else { continue }
            guard let started = lstart.date(from: fields[1...5].joined(separator: " ")) else { continue }
            found.append(ServerProcess(pid: pid, kind: kind, started: started))
        }
        return found
    }

    static let lstart: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "EEE MMM d HH:mm:ss yyyy"
        return formatter
    }()
}

/// The shared switch file (#80). Other keys in it are kept as they are.
enum ConfigFile {
    static func read() -> (switches: [String: Bool], modified: Date?, problem: String?) {
        let url = Paths.config
        guard let data = try? Data(contentsOf: url) else { return ([:], nil, nil) }
        let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
        let (switches, problem) = parse(data)
        return (switches, modified, problem)
    }

    /// The same rule the servers apply: only a literal JSON true turns a switch on.
    static func parse(_ data: Data) -> (switches: [String: Bool], problem: String?) {
        guard
            let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let raw = root["switches"] as? [String: Any]
        else {
            return ([:], "The config file has no \"switches\" object, so every switch is off.")
        }
        var switches: [String: Bool] = [:]
        for (name, value) in raw {
            // The servers turn a switch on only for a literal true; 1 or "true" stay off.
            // JSONSerialization hands back 1 and true as the same NSNumber type, so check for CFBoolean.
            guard let number = value as? NSNumber else {
                switches[name] = false
                continue
            }
            switches[name] = CFGetTypeID(number) == CFBooleanGetTypeID() && number.boolValue
        }
        return (switches, nil)
    }

    static func write(_ name: String, _ enabled: Bool) throws {
        let url = Paths.config
        var root: [String: Any] = [:]
        if let data = try? Data(contentsOf: url) {
            guard let parsed = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw ConfigError.unreadable
            }
            root = parsed
        }
        var switches = root["switches"] as? [String: Any] ?? [:]
        switches[name] = enabled
        root["switches"] = switches
        let data = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try (data + Data("\n".utf8)).write(to: url, options: .atomic)
    }

    enum ConfigError: LocalizedError {
        case unreadable

        var errorDescription: String? {
            "The config file is not a JSON object, so it was left alone. Fix or remove it first."
        }
    }
}

/// How far the deployed release is behind origin/main in the working copy deploy.sh publishes from.
enum UpdateCheck {
    enum Outcome: Equatable, Sendable {
        case upToDate
        case behind(Int)
        case unknown(String)
    }

    static func check(repo: URL, deployed: String) -> Outcome {
        guard FileManager.default.fileExists(atPath: repo.appending(path: "scripts/deploy.sh").path) else {
            return .unknown("No checkout at \(repo.path)")
        }
        // A failed fetch still leaves the last known origin/main to compare against.
        let fetched = run("/usr/bin/git", ["-C", repo.path, "fetch", "-q", "origin"]) != nil
        guard let count = run("/usr/bin/git", ["-C", repo.path, "rev-list", "--count", "\(deployed)..origin/main"]),
              let behind = Int(count.trimmingCharacters(in: .whitespacesAndNewlines))
        else {
            return .unknown("Could not compare with origin/main")
        }
        if behind == 0 { return fetched ? .upToDate : .unknown("Could not reach GitHub") }
        return .behind(behind)
    }
}

/// Runs a tool and returns its stdout, or nil on a non-zero exit.
@discardableResult
func run(_ tool: String, _ arguments: [String], environment: [String: String]? = nil) -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    if let environment { process.environment = environment }
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        return nil
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { return nil }
    return String(decoding: data, as: UTF8.self)
}

/// PATH for deploy.sh: a menu-bar app inherits launchd's short PATH, without Homebrew's node and npm.
func toolEnvironment() -> [String: String] {
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    return env
}
