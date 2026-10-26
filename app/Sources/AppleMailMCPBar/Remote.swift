//
//  Remote.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  The remote server (#114), driven through scripts/applemail-remote in the
//  servers `current` points at, as GrokBotMCP's app drove bin/grokbot. The app
//  does not implement the server, launchd or Tailscale: it reads
//  `status --json` and runs the same commands a person would.
//

import AppKit
import Foundation
import Observation
import Security

/// `applemail-remote status --json`. Every field the script may leave out is optional.
struct RemoteReport: Decodable, Equatable, Sendable {
    struct Backend: Decodable, Equatable, Sendable, Identifiable {
        var key: String
        var label: String
        var enabled: Bool
        var up: Bool
        var exposed: Bool
        var tools: [String]
        var mode: String?
        var errorType: String?
        var id: String { key }
    }

    struct Writes: Decodable, Equatable, Sendable {
        var cal = false
        var reminders = false
        var mail = false
        var compose = false
        var calendars: [String] = []
        var lists: [String] = []
        var calendarsValid = true
        var listsValid = true

        init() {}

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            cal = try values.decodeIfPresent(Bool.self, forKey: .cal) ?? false
            reminders = try values.decodeIfPresent(Bool.self, forKey: .reminders) ?? false
            mail = try values.decodeIfPresent(Bool.self, forKey: .mail) ?? false
            compose = try values.decodeIfPresent(Bool.self, forKey: .compose) ?? false
            calendars = try values.decodeIfPresent([String].self, forKey: .calendars) ?? []
            lists = try values.decodeIfPresent([String].self, forKey: .lists) ?? []
            calendarsValid = try values.decodeIfPresent(Bool.self, forKey: .calendarsValid) ?? true
            listsValid = try values.decodeIfPresent(Bool.self, forKey: .listsValid) ?? true
        }

        private enum CodingKeys: String, CodingKey {
            case cal, reminders, mail, compose, calendars, lists, calendarsValid, listsValid
        }
    }

    struct Links: Decodable, Equatable, Sendable {
        var mail = false
        var msg = false
        var mailAllow: [String] = []
        var msgAllow: [String] = []
        var mailAllowValid = true
        var msgAllowValid = true

        init() {}

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            mail = try values.decodeIfPresent(Bool.self, forKey: .mail) ?? false
            msg = try values.decodeIfPresent(Bool.self, forKey: .msg) ?? false
            mailAllow = try values.decodeIfPresent([String].self, forKey: .mailAllow) ?? []
            msgAllow = try values.decodeIfPresent([String].self, forKey: .msgAllow) ?? []
            mailAllowValid = try values.decodeIfPresent(Bool.self, forKey: .mailAllowValid) ?? true
            msgAllowValid = try values.decodeIfPresent(Bool.self, forKey: .msgAllowValid) ?? true
        }

        private enum CodingKeys: String, CodingKey {
            case mail, msg, mailAllow, msgAllow, mailAllowValid, msgAllowValid
        }
    }

    var gateway: String
    var killSwitch: Bool
    var exposeDesired: String
    var exposeActual: String
    var tailscale: String
    var publicUrl: String?
    var secretPathSet: Bool?
    var tokenInKeychain: Bool
    var launchAgentGateway: Bool
    var launchAgentExpose: Bool
    var hideDeleted: Bool?
    var eventkitHelper: Bool?
    var writes: Writes?
    var links: Links?
    var backends: [Backend]

    var up: Bool { gateway == "up" }
    var installed: Bool { launchAgentGateway }
    /// An older script reports no secretPathSet; a URL implies one.
    var hasSecretPath: Bool { secretPathSet ?? (publicUrl != nil) }
    var hasSecrets: Bool { tokenInKeychain && hasSecretPath }

    static func parse(_ data: Data) -> RemoteReport? {
        try? JSONDecoder().decode(RemoteReport.self, from: data)
    }
}

/// One run of the script.
struct RemoteResult: Sendable {
    var stdout: String
    var stderr: String
    var code: Int32
    /// Set when the script could not be started at all.
    var launchError: String?

    var failureText: String? {
        if let launchError { return launchError }
        guard code != 0 else { return nil }
        let detail = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty ? "The remote command failed." : String(detail.prefix(400))
    }
}

enum RemoteScript {
    /// The script in the servers `current` points at: the app's own copy or a deploy release.
    static var url: URL { Paths.current.appending(path: "scripts/applemail-remote") }

    static var available: Bool { FileManager.default.isExecutableFile(atPath: url.path) }

    /// Output goes to files, not pipes, whose EOF a lingering child could withhold; stdin is
    /// closed; and a run past the limit is stopped, as Registrations.runReporting does, so a
    /// stuck script cannot wedge the section. Status calls `tailscale` and `security`, so the
    /// limit is generous.
    static func run(_ arguments: [String], limit: TimeInterval = 45) -> RemoteResult {
        guard available else {
            return RemoteResult(stdout: "", stderr: "", code: 127, launchError: "These servers have no remote mode yet. Update them first.")
        }
        let temp = FileManager.default.temporaryDirectory
        let outURL = temp.appending(path: "applemailmcp-remote-\(UUID().uuidString).out")
        let errURL = temp.appending(path: "applemailmcp-remote-\(UUID().uuidString).err")
        defer {
            try? FileManager.default.removeItem(at: outURL)
            try? FileManager.default.removeItem(at: errURL)
        }
        guard FileManager.default.createFile(atPath: outURL.path, contents: nil),
              FileManager.default.createFile(atPath: errURL.path, contents: nil),
              let out = try? FileHandle(forWritingTo: outURL),
              let err = try? FileHandle(forWritingTo: errURL)
        else {
            return RemoteResult(stdout: "", stderr: "", code: 127, launchError: "Could not create a temporary file for applemail-remote.")
        }
        defer {
            try? out.close()
            try? err.close()
        }
        let process = Process()
        process.executableURL = url
        process.arguments = arguments
        process.currentDirectoryURL = Paths.current
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = out
        process.standardError = err
        do {
            try process.run()
        } catch {
            return RemoteResult(stdout: "", stderr: "", code: 127, launchError: "Could not start applemail-remote.")
        }
        let deadline = Date().addingTimeInterval(limit)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if process.isRunning {
            process.terminate()
            let grace = Date().addingTimeInterval(2)
            while process.isRunning && Date() < grace { Thread.sleep(forTimeInterval: 0.1) }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            return RemoteResult(stdout: "", stderr: "", code: 124, launchError: "applemail-remote \(arguments.first ?? "") took too long and was stopped.")
        }
        return RemoteResult(
            stdout: (try? String(contentsOf: outURL, encoding: .utf8)) ?? "",
            stderr: (try? String(contentsOf: errURL, encoding: .utf8)) ?? "",
            code: process.terminationStatus
        )
    }
}

/// The bearer token, read the way the server reads it: Keychain service applemail-remote.
enum RemoteKeychain {
    static let service = "applemail-remote"

    static func read(account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        let value = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}

@MainActor
@Observable
final class RemoteModel {
    var report: RemoteReport?
    var problem: String?
    var busy = false
    /// Counts finished status reads, so a field holding a rejected edit can put the stored value back.
    var refreshes = 0
    /// Whether GrokBotMCP's gateway is still installed here, so the panel can offer the import.
    var grokBotInstalled = false

    @ObservationIgnored private var refreshing = false
    @ObservationIgnored private var refreshAgain = false
    /// Commands run one after another: each is a read-modify-write of the config file, and two
    /// at once could lose one of the changes.
    @ObservationIgnored private var queue: Task<Void, Never>?
    @ObservationIgnored private var pending = 0

    var available: Bool { RemoteScript.available }

    func refresh() {
        grokBotInstalled = FileManager.default.fileExists(
            atPath: Paths.home.appending(path: "Library/LaunchAgents/com.grokbotmcp.gateway.plist").path
        )
        guard available else {
            report = nil
            return
        }
        if refreshing {
            refreshAgain = true
            return
        }
        refreshing = true
        Task.detached {
            let result = RemoteScript.run(["status", "--json"])
            await MainActor.run {
                self.refreshing = false
                if let parsed = RemoteReport.parse(Data(result.stdout.utf8)) {
                    self.report = parsed
                } else if let failure = result.failureText {
                    self.problem = failure
                }
                self.refreshes += 1
                if self.refreshAgain {
                    self.refreshAgain = false
                    self.refresh()
                }
            }
        }
    }

    /// Runs one command after any still queued, then refreshes. A failure is shown until the
    /// next command succeeds.
    func run(_ arguments: [String], done: String? = nil) {
        enqueue {
            let failure = await Task.detached { RemoteScript.run(arguments).failureText }.value
            self.problem = failure ?? done
        }
    }

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        pending += 1
        busy = true
        let previous = queue
        queue = Task { @MainActor in
            await previous?.value
            await work()
            self.pending -= 1
            self.busy = self.pending > 0
            self.refresh()
        }
    }

    func setBackend(_ key: String, _ on: Bool) { run(["backend", key, on ? "on" : "off"]) }
    func setWrite(_ key: String, _ on: Bool) { run(["write", key, on ? "on" : "off"]) }
    func setLinks(_ key: String, _ on: Bool) { run(["links", key, on ? "on" : "off"]) }
    func setWriteAllowlist(_ key: String, _ raw: String) { run(["write", "allow", key, raw]) }
    func setLinkAllowlist(_ key: String, _ raw: String) { run(["links", "allow", key, raw]) }
    func setHideDeleted(_ on: Bool) { run(["hide-deleted", on ? "on" : "off"]) }
    func setPaused(_ paused: Bool) { run([paused ? "off" : "on"]) }
    func setExpose(_ mode: String) { run(["expose", mode]) }
    func start() { run(["start"]) }
    func stop() { run(["stop"]) }
    func install() { run(["install"]) }
    func uninstall() { run(["uninstall"]) }
    func importGrokBot() { run(["import-grokbot"], done: "Imported GrokBotMCP's settings and stopped its gateway. Install to start the remote server.") }
    func createSecrets() {
        // A stored secret path the server would refuse is replaced too: no client can be using it.
        let secretInvalid = report?.secretPathSet == false
        enqueue {
            // Each only when missing: a new secret path or token breaks every client already set up.
            let outcome: String = await Task.detached {
                var made: [String] = []
                if secretInvalid || RemoteKeychain.read(account: "secret-path") == nil {
                    if let failure = RemoteScript.run(["secret", "rotate"]).failureText { return failure }
                    made.append("a secret path")
                }
                if RemoteKeychain.read(account: "bearer") == nil {
                    if let failure = RemoteScript.run(["token", "rotate"]).failureText { return failure }
                    made.append("a token, copied to the clipboard")
                }
                return made.isEmpty
                    ? "Both secrets were already in the Keychain; nothing changed."
                    : "Created \(made.joined(separator: " and "))."
            }.value
            self.problem = outcome
        }
    }

    func rotateToken() {
        run(["token", "rotate"], done: "New token stored and copied. Update every client that uses it.")
    }

    func copyURL() {
        guard let url = report?.publicUrl, !url.isEmpty else {
            problem = "No MCP URL yet. Tailscale must be running and the secret path set."
            return
        }
        copy(url)
        problem = "MCP URL copied."
    }

    func copyToken() {
        guard let token = RemoteKeychain.read(account: "bearer") else {
            problem = "No token in the login Keychain."
            return
        }
        copy(token)
        problem = "Token copied."
    }

    func revealState() {
        let state = Paths.home.appending(path: ".local/state/applemail/remote")
        NSWorkspace.shared.open(state)
    }

    private func copy(_ value: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
    }
}
