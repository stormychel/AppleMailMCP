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

    static func run(_ arguments: [String]) -> RemoteResult {
        guard available else {
            return RemoteResult(stdout: "", stderr: "", code: 127, launchError: "These servers have no remote mode yet. Update them first.")
        }
        let process = Process()
        process.executableURL = url
        process.arguments = arguments
        process.currentDirectoryURL = Paths.current
        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        do {
            try process.run()
        } catch {
            return RemoteResult(stdout: "", stderr: "", code: 127, launchError: "Could not start applemail-remote.")
        }
        // Read before waiting, so a full pipe cannot stall the script.
        let stdout = out.fileHandleForReading.readDataToEndOfFile()
        let stderr = err.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return RemoteResult(
            stdout: String(decoding: stdout, as: UTF8.self),
            stderr: String(decoding: stderr, as: UTF8.self),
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
    /// Whether GrokBotMCP's gateway is still installed here, so the panel can offer the import.
    var grokBotInstalled = false

    @ObservationIgnored private var refreshing = false
    @ObservationIgnored private var refreshAgain = false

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
                if self.refreshAgain {
                    self.refreshAgain = false
                    self.refresh()
                }
            }
        }
    }

    /// Runs one command, then refreshes. A failure is shown until the next one succeeds.
    func run(_ arguments: [String], done: String? = nil) {
        busy = true
        Task.detached {
            let result = RemoteScript.run(arguments)
            await MainActor.run {
                self.busy = false
                self.problem = result.failureText ?? done
                self.refresh()
            }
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
        busy = true
        Task.detached {
            // Each only when missing: a new secret path or token breaks every client already set up.
            var failure: String?
            if RemoteKeychain.read(account: "secret-path") == nil {
                failure = RemoteScript.run(["secret", "rotate"]).failureText
            }
            if failure == nil, RemoteKeychain.read(account: "bearer") == nil {
                failure = RemoteScript.run(["token", "rotate"]).failureText
            }
            let outcome = failure
            await MainActor.run {
                self.busy = false
                self.problem = outcome ?? "Secret path and token created. The token is on the clipboard."
                self.refresh()
            }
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
