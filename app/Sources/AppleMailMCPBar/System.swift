//
//  System.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import Foundation

/// The release `current` points at: a deploy.sh release, named `<UTC timestamp>-<short sha>`,
/// or the servers bundled in this app, which carry a release.json instead (#98).
struct Release: Equatable, Sendable {
    let sha: String
    /// When `current` was switched to it. The name's timestamp is when the deploy started,
    /// before its install and tests, and a rollback re-activates an older name; the
    /// symlink's own modification time is the moment every new server starts on this release.
    let deployed: Date
    var bundled = false

    static func read(link: URL = Paths.current) -> Release? {
        guard let target = try? FileManager.default.destinationOfSymbolicLink(atPath: link.path) else {
            return nil
        }
        // attributesOfItem does not follow a final symlink, so this is the link's own date.
        let flipped = (try? FileManager.default.attributesOfItem(atPath: link.path))?[.modificationDate] as? Date
        if let release = parse(name: URL(fileURLWithPath: target).lastPathComponent) {
            return Release(sha: release.sha, deployed: flipped ?? release.deployed)
        }
        guard let sha = bundledSHA(in: URL(fileURLWithPath: target)), let flipped else { return nil }
        return Release(sha: sha, deployed: flipped, bundled: true)
    }

    /// The commit a bundled server was built from, written by bundle-server.sh.
    static func bundledSHA(in server: URL) -> String? {
        guard let data = try? Data(contentsOf: server.appending(path: "release.json")),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return root["sha"] as? String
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
    /// Started by the remote server (#114), or GrokBotMCP's gateway before it, rather than by Claude (#86). The gateway does not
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
            found.append(ServerProcess(pid: pid, kind: kind, started: started, viaGateway: parent.contains("/GrokBotMCP/") || parent.contains("/src/remote-server.ts")))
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

/// Where the servers Claude runs come from (#98): the copy inside this app, which is what a
/// buyer has, or deploy.sh releases from a checkout, for development. Either way Claude's
/// registrations name `current`, so switching is one symlink and never a re-registration.
enum ServerSource: String, Sendable {
    case bundled, checkout

    static let key = "serverSource"
    /// What `current` was last pointed at for the bundled copy, so an app update re-points it.
    static let stampKey = "bundledServerStamp"

    /// The setting if one was made. Otherwise a Mac that already has deploy.sh releases
    /// keeps them, and every other Mac uses the app's own copy.
    static func current(defaults: UserDefaults = .standard) -> ServerSource {
        guard Paths.bundledServer != nil else { return .checkout }
        if let raw = defaults.string(forKey: key), let source = ServerSource(rawValue: raw) { return source }
        return newestRelease() == nil ? .bundled : .checkout
    }

    static func newestRelease(in releases: URL = Paths.releases) -> URL? {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: releases.path)) ?? []
        return names.filter { Release.parse(name: $0) != nil }.sorted().last.map { releases.appending(path: $0) }
    }

    /// Points `current` at the bundled copy when that is the source and it is not already
    /// pointed there for this build. A Sparkle update replaces the app in place, so the
    /// target path stays the same while its contents change: re-pointing gives the link a
    /// new date, which is how running servers on the old code are noticed.
    ///
    /// Only a missing link, or one at a bundled copy (this app, or where it used to live),
    /// is re-pointed. A link at a deploy.sh release means someone deployed since, and the
    /// source follows that rather than undoing it.
    static func activateBundled(defaults: UserDefaults = .standard) throws {
        try withDeployLock { try activateBundledLocked(defaults: defaults) }
    }

    /// The same, for a caller already holding deploy.sh's lock.
    private static func activateBundledLocked(defaults: UserDefaults) throws {
        guard let server = Paths.bundledServer else { return }
        // The Node link is kept in either mode: registrations may name it.
        try point(Paths.node, at: server.appending(path: "bin/node"))
        guard current(defaults: defaults) == .bundled else { return }
        let target = try? FileManager.default.destinationOfSymbolicLink(atPath: Paths.current.path)
        if let target, !target.hasSuffix("/Contents/Resources/server") {
            defaults.set(ServerSource.checkout.rawValue, forKey: key)
            return
        }
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""
        let stamp = "\(server.path)#\(build)#\(Release.bundledSHA(in: server) ?? "")"
        guard target != server.path || defaults.string(forKey: stampKey) != stamp else { return }
        try point(Paths.current, at: server)
        defaults.set(stamp, forKey: stampKey)
    }

    /// Switches source and points `current` to match, all under one hold of deploy.sh's
    /// lock. Checkout goes to the newest deploy.sh release.
    static func select(_ source: ServerSource, defaults: UserDefaults = .standard) throws {
        guard source == .checkout || Paths.bundledServer != nil else { throw SourceError.noBundle }
        try withDeployLock {
            switch source {
            case .bundled:
                try point(Paths.current, at: Paths.bundledServer!)
                defaults.set(source.rawValue, forKey: key)
                defaults.removeObject(forKey: stampKey)
                try activateBundledLocked(defaults: defaults)
            case .checkout:
                guard let release = newestRelease() else { throw SourceError.noReleases }
                try point(Paths.current, at: release)
                defaults.set(source.rawValue, forKey: key)
            }
        }
    }

    /// deploy.sh's own lock, a directory, so a deploy and a switch here never pick or
    /// prune releases at the same time.
    static func withDeployLock<T>(_ body: () throws -> T) throws -> T {
        try FileManager.default.createDirectory(at: Paths.deployRoot, withIntermediateDirectories: true)
        guard mkdir(Paths.deployLock.path, 0o755) == 0 else { throw SourceError.locked }
        defer { rmdir(Paths.deployLock.path) }
        return try body()
    }

    /// Replaces the link in one rename, as deploy.sh does, so a server starting meanwhile
    /// sees the old target or the new one and never no link. Something at the link's path
    /// that is not a link is left alone.
    static func point(_ link: URL, at target: URL) throws {
        let fm = FileManager.default
        if let attributes = try? fm.attributesOfItem(atPath: link.path), attributes[.type] as? FileAttributeType != .typeSymbolicLink {
            throw SourceError.notALink(link.path)
        }
        try fm.createDirectory(at: link.deletingLastPathComponent(), withIntermediateDirectories: true)
        let temporary = link.deletingLastPathComponent().appending(path: ".current.app-\(getpid()).tmp")
        try? fm.removeItem(at: temporary)
        try fm.createSymbolicLink(atPath: temporary.path, withDestinationPath: target.path)
        guard rename(temporary.path, link.path) == 0 else {
            let code = errno
            try? fm.removeItem(at: temporary)
            throw SourceError.renameFailed(String(cString: strerror(code)))
        }
    }

    enum SourceError: LocalizedError {
        case noBundle, noReleases, locked
        case notALink(String)
        case renameFailed(String)

        var errorDescription: String? {
            switch self {
            case .noBundle: "This copy of the app was built without its servers."
            case .noReleases: "There are no deploy.sh releases to switch to. Deploy from the checkout first."
            case .locked: "A deploy is in progress. Try again when it finishes; if none is running, remove \(Paths.deployLock.path)."
            case .notALink(let path): "\(path) is not a symlink, so it was left alone."
            case .renameFailed(let why): "Couldn't switch the servers: \(why)"
            }
        }
    }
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

/// Which servers each Claude host runs from the deployed copy, and adding the missing ones (#94).
enum Registrations {
    enum Host: String, CaseIterable, Identifiable, Sendable {
        case code, desktop

        var id: String { rawValue }
        var title: String { self == .code ? "Claude Code" : "Claude Desktop" }
    }

    enum State: Equatable, Sendable {
        /// Runs the deployed copy, through `current`.
        case current
        /// Registered under the server's name but running something else, a working tree
        /// say. Reported, never replaced: it is someone's deliberate choice.
        case elsewhere(String)
        case missing
    }

    /// Every server as each installed host has it. A host that is not installed is left out.
    static func scan() -> [Host: [ServerKind: State]] {
        var found: [Host: [ServerKind: State]] = [:]
        let current = Paths.current.path
        // Claude Code keeps user-scope servers at the top of ~/.claude.json, where
        // `claude mcp add -s user` puts them and deploy.sh --status reads them.
        if let root = json(Paths.claudeCode) {
            found[.code] = states(root["mcpServers"], current: current)
        } else if claudeCLI() != nil {
            found[.code] = states(nil, current: current)
        }
        if let root = json(Paths.claudeDesktop) {
            found[.desktop] = states(root["mcpServers"], current: current)
        } else if FileManager.default.fileExists(atPath: "/Applications/Claude.app") {
            found[.desktop] = states(nil, current: current)
        }
        return found
    }

    static func states(_ servers: Any?, current: String) -> [ServerKind: State] {
        let servers = servers as? [String: Any] ?? [:]
        var states: [ServerKind: State] = [:]
        for kind in ServerKind.allCases {
            guard let entry = servers[kind.registrationName] else {
                states[kind] = .missing
                continue
            }
            // Present but malformed is not missing: Register would leave it, and so must the panel.
            guard let server = entry as? [String: Any] else {
                states[kind] = .elsewhere("an entry that is not a server")
                continue
            }
            let command = server["command"] as? String ?? "?"
            let args = server["args"] as? [String] ?? []
            states[kind] = URL(fileURLWithPath: command).lastPathComponent == "node" && args == ["\(current)/\(kind.script)"]
                ? .current
                : .elsewhere(([command] + args).joined(separator: " "))
        }
        return states
    }

    static func register(_ kinds: [ServerKind], on host: Host) throws {
        switch host {
        case .code: try registerInCode(kinds)
        case .desktop: try registerInDesktop(kinds)
        }
    }

    /// Through Claude Code's own CLI rather than by editing ~/.claude.json, which every
    /// running session rewrites. The same command deploy.sh --register prints.
    private static func registerInCode(_ kinds: [ServerKind]) throws {
        guard let claude = claudeCLI() else { throw RegistrationError.noClaude }
        let node = bundledNode() ?? "node"
        for kind in kinds {
            let script = "\(Paths.current.path)/\(kind.script)"
            let (ok, output) = try runReporting(claude, ["mcp", "add", kind.registrationName, "-s", "user", "--", node, script])
            guard ok else { throw RegistrationError.failed(kind.title, output) }
        }
    }

    /// Claude Desktop has no CLI; its config file is the documented way in. It starts servers
    /// with launchd's PATH, which has no Homebrew, so node is given by its full path.
    private static func registerInDesktop(_ kinds: [ServerKind]) throws {
        guard let node = bundledNode() ?? nodePath() else { throw RegistrationError.noNode }
        let url = Paths.claudeDesktop
        // Desktop rewrites this file itself. The bytes read are compared again just before
        // replacing it, and a change in between starts the edit over from the new contents.
        for _ in 0..<3 {
            let original = FileManager.default.fileExists(atPath: url.path) ? try Data(contentsOf: url) : nil
            var root: [String: Any] = [:]
            // As with the switch file: a file that exists but cannot be parsed is left alone.
            if let original {
                guard let parsed = try? JSONSerialization.jsonObject(with: original) as? [String: Any],
                      parsed["mcpServers"] == nil || parsed["mcpServers"] is [String: Any]
                else {
                    throw RegistrationError.unreadable(url.lastPathComponent)
                }
                root = parsed
            }
            var servers = root["mcpServers"] as? [String: Any] ?? [:]
            for kind in kinds where servers[kind.registrationName] == nil {
                servers[kind.registrationName] = ["command": node, "args": ["\(Paths.current.path)/\(kind.script)"]]
            }
            root["mcpServers"] = servers
            let data = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            let now = FileManager.default.fileExists(atPath: url.path) ? try Data(contentsOf: url) : nil
            guard now == original else { continue }
            let permissions = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.posixPermissions]
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try (data + Data("\n".utf8)).write(to: url, options: .atomic)
            // An atomic write is a new file with default permissions; keep the old ones.
            if let permissions {
                try? FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: url.path)
            }
            return
        }
        throw RegistrationError.busy(url.lastPathComponent)
    }

    static func claudeCLI() -> String? {
        let home = Paths.home.path
        return ["\(home)/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "\(home)/.claude/local/claude"]
            .first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// The Node shipped with the app, through its own link, so the path a registration names
    /// stays valid across app updates, app moves and switches of source.
    static func bundledNode() -> String? {
        let node = Paths.node.path
        return FileManager.default.isExecutableFile(atPath: node) ? node : nil
    }

    static func nodePath() -> String? {
        ["/opt/homebrew/bin/node", "/usr/local/bin/node"].first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    enum RegistrationError: LocalizedError {
        case noClaude, noNode, timedOut
        case unreadable(String), busy(String)
        case failed(String, String)

        var errorDescription: String? {
            switch self {
            case .noClaude: "Claude Code's claude command wasn't found in ~/.local/bin, /opt/homebrew/bin or /usr/local/bin."
            case .noNode: "node wasn't found in /opt/homebrew/bin or /usr/local/bin."
            case .timedOut: "claude mcp add didn't finish within 30 seconds, so it was stopped."
            case .unreadable(let name): "\(name) is not a JSON object with an mcpServers object, so it was left alone."
            case .busy(let name): "\(name) kept changing while it was being edited. Try again."
            case .failed(let server, let output):
                "Couldn't register \(server): \(output.trimmingCharacters(in: .whitespacesAndNewlines))"
            }
        }
    }

    private static func json(_ url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    /// Runs a tool, returning whether it succeeded and what it printed on either stream. Output
    /// goes to a file rather than a pipe, whose EOF a lingering child could withhold, and a
    /// tool that runs past the limit is stopped, so a stuck CLI cannot wedge Register.
    private static func runReporting(_ tool: String, _ arguments: [String], limit: TimeInterval = 30) throws -> (Bool, String) {
        let log = FileManager.default.temporaryDirectory.appending(path: "applemailmcp-register-\(UUID().uuidString).log")
        defer { try? FileManager.default.removeItem(at: log) }
        guard FileManager.default.createFile(atPath: log.path, contents: nil),
              let handle = try? FileHandle(forWritingTo: log)
        else { return (false, "couldn't create \(log.path)") }
        defer { try? handle.close() }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.environment = toolEnvironment()
        process.currentDirectoryURL = Paths.home
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = handle
        process.standardError = handle
        do {
            try process.run()
        } catch {
            return (false, error.localizedDescription)
        }
        let deadline = Date().addingTimeInterval(limit)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        if process.isRunning {
            // SIGTERM, then SIGKILL for one that ignores it, and reaped either way: nothing
            // may go on editing registrations after the panel has said it was stopped.
            process.terminate()
            let grace = Date().addingTimeInterval(2)
            while process.isRunning && Date() < grace { Thread.sleep(forTimeInterval: 0.1) }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            throw RegistrationError.timedOut
        }
        return (process.terminationStatus == 0, (try? String(contentsOf: log, encoding: .utf8)) ?? "")
    }
}

/// What each server last reported about reading its store, per app that started it (#99).
/// Full Disk Access belongs to that app, so this is the only honest view of it: written by
/// the servers themselves (src/health.ts), never tested by starting one from here.
enum Health {
    struct Report: Decodable, Equatable, Sendable {
        let server: String
        let host: String
        let state: String
        let detail: String?
        let at: String

        var kind: ServerKind? { ServerKind(rawValue: server) }
        var date: Date? { try? Date(at, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)) }
    }

    /// Reports this old describe an app nobody has started a server from in a month
    /// (renamed, removed), and are left out. They are not deleted: a server may be renaming
    /// a fresh report onto the same name at that moment, and the files are tiny, one per
    /// server and app. Temporary files a server died before renaming are deleted.
    static let retention: TimeInterval = 30 * 24 * 3600

    static func read(dir: URL = Paths.health, now: Date = Date()) -> [Report] {
        let fm = FileManager.default
        let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
        var reports: [Report] = []
        for name in names {
            let url = dir.appending(path: name)
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? now
            if name.hasSuffix(".tmp") {
                if now.timeIntervalSince(modified) > 3600 { try? fm.removeItem(at: url) }
                continue
            }
            guard name.hasSuffix(".json") else { continue }
            if now.timeIntervalSince(modified) > retention { continue }
            if let data = try? Data(contentsOf: url), let report = try? JSONDecoder().decode(Report.self, from: data) {
                reports.append(report)
            }
        }
        return reports
    }

    /// The reports by app, Claude first, each app's newest report per server.
    static func byHost(_ reports: [Report]) -> [(host: String, reports: [ServerKind: Report])] {
        var hosts: [String: [ServerKind: Report]] = [:]
        for report in reports {
            guard let kind = report.kind else { continue }
            if let existing = hosts[report.host]?[kind], existing.at >= report.at { continue }
            hosts[report.host, default: [:]][kind] = report
        }
        return hosts.keys.sorted { a, b in
            if (a == "Claude") != (b == "Claude") { return a == "Claude" }
            return a < b
        }.map { ($0, hosts[$0]!) }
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

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
