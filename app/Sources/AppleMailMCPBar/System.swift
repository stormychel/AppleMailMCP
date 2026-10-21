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
    /// When `current` was switched to it. The name's timestamp is when the deploy started,
    /// before its install and tests, and a rollback re-activates an older name; the
    /// symlink's own modification time is the moment every new server starts on this release.
    let deployed: Date

    static func read() -> Release? {
        guard let target = try? FileManager.default.destinationOfSymbolicLink(atPath: Paths.current.path) else {
            return nil
        }
        guard let release = parse(name: URL(fileURLWithPath: target).lastPathComponent) else { return nil }
        // attributesOfItem does not follow a final symlink, so this is the link's own date.
        let flipped = (try? FileManager.default.attributesOfItem(atPath: Paths.current.path))?[.modificationDate] as? Date
        return Release(sha: release.sha, deployed: flipped ?? release.deployed)
    }

    static func parse(name: String) -> Release? {
        let parts = name.split(separator: "-", maxSplits: 1)
        // deploy.sh names a same-second redeploy "<stamp>.2-<sha>"; the suffix is not part of the time.
        let stamp = parts.first.map { $0.split(separator: ".").first.map(String.init) ?? "" } ?? ""
        guard parts.count == 2, let date = releaseStamp.date(from: stamp) else { return nil }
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
struct ServerProcess: Identifiable, Hashable, Sendable {
    let pid: Int32
    let kind: ServerKind
    let started: Date
    /// Started by GrokBotMCP's gateway rather than by Claude (#86). The gateway does not
    /// start a backend again when it exits, so these are never signalled from here.
    var viaGateway = false

    var id: Int32 { pid }

    /// Every server this user started from the deployed copy Claude runs. A development
    /// registration running from a working tree is not this app's business.
    static func scan() -> [ServerProcess] {
        // C locale, so lstart's day and month names are the English ones the formatter reads.
        var env = ProcessInfo.processInfo.environment
        env["LC_ALL"] = "C"
        guard let output = run("/bin/ps", ["-axww", "-o", "pid=,ppid=,uid=,lstart=,command="], environment: env) else {
            return []
        }
        return parse(output, uid: getuid(), deployRoot: Paths.deployRoot.path)
    }

    /// `ps -o pid=,ppid=,uid=,lstart=,command=` output, reduced to the deployed servers in it.
    ///
    /// Strict on purpose, because Restart signals what this returns: the process must be this
    /// user's and its command exactly `node <server script>`, the script under `current` or one
    /// release directory — how every registration starts a server. An editor or `tail` on the
    /// same file is not node, node with options (`--eval` among them) may be running something
    /// else, and another user's deployment has another uid and another home.
    static func parse(_ output: String, uid: uid_t, deployRoot: String) -> [ServerProcess] {
        // pid, ppid, uid, lstart's five fields ("Tue Oct 21 07:26:46 2026"), then the command.
        let rows = output.split(separator: "\n").compactMap { line -> [Substring]? in
            let fields = line.split(separator: " ", maxSplits: 8, omittingEmptySubsequences: true)
            return fields.count == 9 ? fields : nil
        }
        // Every process's command, to see what started each server.
        var commands: [Int32: String] = [:]
        for fields in rows {
            if let pid = Int32(fields[0]) { commands[pid] = String(fields[8]) }
        }
        var found: [ServerProcess] = []
        for fields in rows {
            guard let pid = Int32(fields[0]), let ppid = Int32(fields[1]), UInt32(fields[2]) == uid else { continue }
            let argv = fields[8].split(separator: " ", omittingEmptySubsequences: true).map(String.init)
            guard argv.count == 2, URL(fileURLWithPath: argv[0]).lastPathComponent == "node",
                  case let script = argv[1],
                  let kind = ServerKind.allCases.first(where: { isDeployed(script, $0, deployRoot) })
            else { continue }
            guard let started = lstart.date(from: fields[3...7].joined(separator: " ")) else { continue }
            let parent = commands[ppid] ?? ""
            found.append(ServerProcess(pid: pid, kind: kind, started: started, viaGateway: parent.contains("/GrokBotMCP/")))
        }
        return found
    }

    private static func isDeployed(_ path: String, _ kind: ServerKind, _ root: String) -> Bool {
        if path == "\(root)/current/\(kind.script)" { return true }
        let prefix = "\(root)/releases/"
        guard path.hasPrefix(prefix), path.hasSuffix("/" + kind.script) else { return false }
        let release = path.dropFirst(prefix.count).dropLast(kind.script.count + 1)
        return !release.isEmpty && !release.contains("/")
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
        guard FileManager.default.fileExists(atPath: url.path) else { return ([:], nil, nil) }
        guard let data = try? Data(contentsOf: url) else {
            return ([:], nil, "The config file can't be read, so every switch is off.")
        }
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
        // Only a file that is not there may be created afresh. One that exists but cannot be
        // read is left alone, rather than replaced along with every other key in it.
        if FileManager.default.fileExists(atPath: url.path) {
            let data = try Data(contentsOf: url)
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
        // Only commits that change what a deploy publishes: the menu-bar app and the docs
        // ship elsewhere, and counting them offered a deploy that would change nothing.
        let serverPaths = [".", ":(exclude)app", ":(exclude)*.md"]
        guard let count = run("/usr/bin/git", ["-C", repo.path, "rev-list", "--count", "\(deployed)..origin/main", "--"] + serverPaths),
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

/// Switches set in a Claude registration's own `env`, which win over the config file, so the
/// file's value is not what that registration's server uses (#80).
enum RegistrationOverrides {
    static func scan() -> [String: [String]] {
        var found: [String: [String]] = [:]
        let home = Paths.home
        if let root = json(home.appending(path: ".claude.json")) {
            collect(root["mcpServers"], place: "Claude Code", into: &found)
            for (_, project) in root["projects"] as? [String: Any] ?? [:] {
                collect((project as? [String: Any])?["mcpServers"], place: "Claude Code (project)", into: &found)
            }
        }
        let desktop = home.appending(path: "Library/Application Support/Claude/claude_desktop_config.json")
        if let root = json(desktop) {
            collect(root["mcpServers"], place: "Claude Desktop", into: &found)
        }
        return found
    }

    static func collect(_ servers: Any?, place: String, into found: inout [String: [String]]) {
        for (_, server) in servers as? [String: Any] ?? [:] {
            let env = (server as? [String: Any])?["env"] as? [String: Any] ?? [:]
            for name in env.keys where SwitchDef.all.contains(where: { $0.name == name }) || name == "APPLEMAIL_CONFIG" {
                if !(found[name]?.contains(place) ?? false) { found[name, default: []].append(place) }
            }
        }
    }

    private static func json(_ url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

/// Where deploy output is kept, and how a failure is read out of it (#84).
enum DeployLog {
    static let directory = Paths.home.appending(path: "Library/Logs/AppleMailMCP")

    /// Timestamped for reading, with a random suffix so two deploys in one second, or from
    /// two copies of the app, never share a file.
    static func makeURL(now: Date = Date()) -> URL {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd'T'HHmmss"
        let suffix = UUID().uuidString.prefix(8).lowercased()
        return directory.appending(path: "deploy-\(formatter.string(from: now))-\(suffix).log")
    }

    /// The log, created empty and opened for writing; nil if it cannot be made.
    static func create(_ url: URL) -> FileHandle? {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        guard FileManager.default.createFile(atPath: url.path, contents: nil),
              let handle = try? FileHandle(forWritingTo: url)
        else { return nil }
        return handle
    }

    /// The last non-empty line written so far, for the progress line.
    static func lastLine(of url: URL) -> String? {
        guard let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        return text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty }
    }

    /// deploy.sh reports every failure on a line starting "deploy: ", the indented lines
    /// after it carrying detail (a failing test's name, say). Warnings are not failures.
    static func failure(in text: String) -> String? {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard let at = lines.lastIndex(where: { $0.hasPrefix("deploy: ") && !$0.hasPrefix("deploy: warning:") }) else {
            return nil
        }
        let detail = lines[(at + 1)...].prefix { $0.hasPrefix("    ") }.prefix(3).map { $0.trimmingCharacters(in: .whitespaces) }
        return ([String(lines[at].dropFirst("deploy: ".count))] + detail).joined(separator: "\n")
    }
}
