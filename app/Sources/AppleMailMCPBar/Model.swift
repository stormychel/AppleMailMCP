//
//  Model.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import AppKit
import Foundation
import Observation
import ServiceManagement

@MainActor
@Observable
final class Model {
    var release: Release?
    var processes: [ServerProcess] = []
    var switches: [String: Bool] = [:]
    var configModified: Date?
    var configProblem: String?
    var update: UpdateCheck.Outcome?
    var checkingUpdate = false
    var deploying = false
    var deployLine: String?
    var message: String?
    var overrides: [String: [String]] = [:]
    var registrations: [Registrations.Host: [ServerKind: Registrations.State]] = [:]
    var registering = false
    var health: [Health.Report] = []
    var licenseStatus: License.Status = .notRequired
    /// The remote server (#114), polled by its own section while that is open.
    let remote = RemoteModel()
    var activating = false
    @ObservationIgnored private var recheckingLicense = false
    /// A failed re-check (offline) is tried again hourly, not on every refresh.
    @ObservationIgnored private var lastLicenseAttempt: Date?

    @ObservationIgnored private var timer: Timer?
    /// Set when a check is asked for while one runs, so the newer request is not dropped.
    @ObservationIgnored private var recheckWanted = false
    @ObservationIgnored let repo: URL
    @ObservationIgnored private let defaults: UserDefaults

    /// Where the servers come from: the app's own copy, or deploy.sh releases (#98).
    var source: ServerSource

    /// This app's own version, which the server release line next to it is not.
    let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"

    /// The version this copy ran as before, when it differs from now: an update has just been
    /// installed, by Install and Relaunch or on quit, and a menu-bar app shows no other sign (#89).
    var updatedFrom: String?

    init(repo: URL = Model.configuredRepo(), defaults: UserDefaults = .standard) {
        self.repo = repo
        self.defaults = defaults
        source = ServerSource.current(defaults: defaults)
        let key = "lastRunVersion"
        if let previous = defaults.string(forKey: key), previous != appVersion {
            updatedFrom = previous
        }
        defaults.set(appVersion, forKey: key)
    }

    /// The working copy deploy.sh publishes from; `defaults write com.stormychel.applemailmcp repo <path>` to move it.
    nonisolated static func configuredRepo() -> URL {
        if let path = UserDefaults.standard.string(forKey: "repo"), !path.isEmpty {
            return URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        }
        return Paths.defaultRepo
    }

    func start() {
        do {
            try ServerSource.activateBundled(defaults: defaults)
        } catch {
            message = error.localizedDescription
        }
        // Activation follows a deploy made since, which changes the source.
        source = ServerSource.current(defaults: defaults)
        refreshLicense()
        refresh()
        checkForUpdate()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    func refresh() {
        release = Release.read()
        processes = ServerProcess.scan()
        let config = ConfigFile.read()
        switches = config.switches
        configModified = config.modified
        configProblem = config.problem
        overrides = RegistrationOverrides.scan()
        registrations = Registrations.scan()
        health = Health.read()
        // Whether this is a developer Mac can change under the app (a first deploy, say).
        refreshLicense()
        recheckLicenseIfDue()
    }

    // MARK: License

    private static let verifiedKey = "licenseVerifiedAt"
    private static let revokedKey = "licenseRevoked"
    /// Fingerprints of every key this Mac has sent an activation for. Gumroad may count a use
    /// even when the answer never arrives, so activating one of them again counts nothing,
    /// and a timeout or keychain failure never costs a seat. The 3-Mac limit still applies.
    private static let countedKey = "licenseCountedFingerprints"

    /// A Mac running servers from a checkout is a developer's, and needs no license (#106):
    /// the feed carries the licensed build, which this Mac and the mini update to as well.
    func refreshLicense() {
        let verified = defaults.object(forKey: Model.verifiedKey) as? Date
        licenseStatus = License.status(
            key: LicenseKeychain.read(), lastVerified: verified,
            revokedReason: defaults.string(forKey: Model.revokedKey),
            enforced: License.isEnforced && !isDeveloperMac
        )
    }

    /// Servers from a checkout, really: the source says so, `current` points at a deploy.sh
    /// release, and a checkout with deploy.sh exists. An empty folder named like a release
    /// is not enough. A determined person can still get past a check on their own Mac;
    /// this keeps the exemption from being an accident.
    private var isDeveloperMac: Bool {
        guard source == .checkout, Release.read()?.bundled == false else { return false }
        return FileManager.default.fileExists(atPath: repo.appending(path: "scripts/deploy.sh").path)
    }

    /// Activates a key on this Mac, which counts one of its activations at Gumroad.
    func activate(_ key: String) {
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, !activating else { return }
        activating = true
        let fingerprint = License.fingerprint(key)
        var counted = defaults.stringArray(forKey: Model.countedKey) ?? []
        let alreadyCounted = counted.contains(fingerprint)
        if !alreadyCounted {
            counted = Array((counted + [fingerprint]).suffix(20))
            defaults.set(counted, forKey: Model.countedKey)
        }
        Task {
            do {
                switch try await License.verify(key: key, activating: true, counting: !alreadyCounted) {
                case .valid:
                    try LicenseKeychain.write(key)
                    defaults.set(Date(), forKey: Model.verifiedKey)
                    defaults.removeObject(forKey: Model.revokedKey)
                    message = "Activated. Thank you!"
                case .rejected(let reason):
                    message = reason
                }
            } catch {
                message = "Couldn't reach Gumroad to check the key. Check the connection and try again."
            }
            activating = false
            refreshLicense()
        }
    }

    /// A weekly check of an active key, which counts no use. A failed connection changes
    /// nothing; only Gumroad saying no (a refund, say) marks the license revoked.
    private func recheckLicenseIfDue() {
        guard License.isEnforced, !isDeveloperMac, !recheckingLicense,
              License.needsRecheck(lastVerified: defaults.object(forKey: Model.verifiedKey) as? Date),
              lastLicenseAttempt.map({ Date().timeIntervalSince($0) > 3600 }) ?? true,
              let key = LicenseKeychain.read()
        else { return }
        recheckingLicense = true
        lastLicenseAttempt = Date()
        Task {
            // Applied only to the key it checked: an activation of another key meanwhile wins.
            if let verdict = try? await License.verify(key: key, activating: false),
               !activating, LicenseKeychain.read() == key {
                switch verdict {
                case .valid:
                    defaults.set(Date(), forKey: Model.verifiedKey)
                    defaults.removeObject(forKey: Model.revokedKey)
                case .rejected(let reason):
                    defaults.set(reason, forKey: Model.revokedKey)
                }
            }
            recheckingLicense = false
            refreshLicense()
        }
    }

    // MARK: Setup

    static let setupDoneKey = "setupDone"

    /// A buyer's first launch opens the setup window; a developer's never does.
    var shouldShowSetup: Bool {
        source == .bundled && !defaults.bool(forKey: Model.setupDoneKey)
    }

    func finishSetup() {
        defaults.set(true, forKey: Model.setupDoneKey)
    }

    /// Whether an app a person uses Claude in (not a background job like GrokBotMCP's
    /// gateway) last read this store successfully, for the setup window's last step. Only
    /// each app's newest report counts, so an older success never hides a refusal since.
    func canRead(_ kind: ServerKind) -> Bool {
        Health.byHost(health).contains { $0.host != "Background process" && $0.reports[kind]?.state == "ok" }
    }

    // MARK: Servers

    func processes(of kind: ServerKind) -> [ServerProcess] {
        processes.filter { $0.kind == kind }
    }

    /// Started before the deployed release, so still running the code it replaced.
    func isStale(_ process: ServerProcess) -> Bool {
        guard let release, !process.viaGateway else { return false }
        return process.started < wholeSecond(release.deployed)
    }

    /// Started before the config file last changed, so still running with the switches it had.
    func missesConfig(_ process: ServerProcess) -> Bool {
        // The gateway's servers never read the file (it hands them an empty APPLEMAIL_CONFIG).
        guard let configModified, !process.viaGateway,
              SwitchDef.all.contains(where: { $0.server == process.kind }) else { return false }
        return process.started < wholeSecond(configModified)
    }

    /// ps reports start times to the second while file times carry fractions, so a server
    /// started in the same second as the change would compare as older. Within that second
    /// it is left alone: a restart it didn't need is worse than one it is shown to need.
    private func wholeSecond(_ date: Date) -> Date {
        Date(timeIntervalSince1970: date.timeIntervalSince1970.rounded(.down))
    }

    /// The remote server's servers on old code: refreshed by restarting it, not from here.
    var gatewayStaleCount: Int {
        guard let release else { return 0 }
        return processes.filter { $0.viaGateway && $0.started < wholeSecond(release.deployed) }.count
    }

    var staleCount: Int { processes.filter(isStale).count }

    /// Servers whose switches changed in the file after they started.
    var pendingSwitchServers: Set<ServerKind> {
        Set(processes.filter(missesConfig).map(\.kind))
    }

    var needsRestart: Bool { staleCount > 0 || !pendingSwitchServers.isEmpty }

    /// Ends the server processes. Claude starts a server again on its next use, though a session
    /// that already lost one may need /mcp to reconnect it.
    func restartServers() {
        // Scanned again rather than taken from the last refresh: in between, a server can exit
        // and its pid go to something else. Only a pid that is still the same server, with
        // the same start time, is signalled.
        let wanted = Set(processes.filter { isStale($0) || missesConfig($0) })
        let targets = ServerProcess.scan().filter { wanted.contains($0) }
        let stopped = targets.filter { kill($0.pid, SIGTERM) == 0 }.count
        if wanted.isEmpty {
            message = "Every server is already current."
        } else if stopped == 0 {
            message = "Nothing was stopped: those servers had already exited."
        } else {
            message = "Stopped \(stopped) server\(stopped == 1 ? "" : "s"). Claude starts them again on next use; in an open session, /mcp reconnects one."
        }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1))
            refresh()
        }
    }

    // MARK: Registrations

    func missing(on host: Registrations.Host) -> [ServerKind] {
        ServerKind.allCases.filter { registrations[host]?[$0] == .missing }
    }

    /// Adds every server the host lacks, pointed at the deployed copy (#94).
    func register(on host: Registrations.Host) {
        let kinds = missing(on: host)
        guard !kinds.isEmpty, !registering else { return }
        guard licenseStatus.permitsSetup else {
            message = "Activate AppleMailMCP with your license key first."
            return
        }
        registering = true
        Task.detached {
            var result: String
            do {
                try Registrations.register(kinds, on: host)
                let names = kinds.map(\.title).formatted(.list(type: .and))
                result = host == .code
                    ? "Registered \(names) with Claude Code. Sessions started from now on have \(kinds.count == 1 ? "it" : "them")."
                    : "Added \(names) to Claude Desktop. Quit and reopen Claude Desktop to load \(kinds.count == 1 ? "it" : "them")."
            } catch {
                result = error.localizedDescription
            }
            await MainActor.run {
                self.registering = false
                self.message = result
                self.refresh()
            }
        }
    }

    // MARK: Switches

    func isOn(_ def: SwitchDef) -> Bool { switches[def.name] ?? false }

    func set(_ def: SwitchDef, _ enabled: Bool) {
        do {
            try ConfigFile.write(def.name, enabled)
            message = nil
        } catch {
            message = error.localizedDescription
        }
        refresh()
    }

    // MARK: Updates

    func checkForUpdate() {
        // The bundled servers update with the app, through Sparkle.
        guard source == .checkout, let sha = release?.sha else { return }
        guard !checkingUpdate else {
            recheckWanted = true
            return
        }
        checkingUpdate = true
        let repo = repo
        Task.detached {
            let outcome = UpdateCheck.check(repo: repo, deployed: sha)
            await MainActor.run {
                self.checkingUpdate = false
                // A result for a release that is no longer deployed says nothing about this one.
                if self.release?.sha == sha { self.update = outcome }
                if self.recheckWanted || self.release?.sha != sha {
                    self.recheckWanted = false
                    self.checkForUpdate()
                }
            }
        }
    }

    /// The full output of the last deploy, kept so a failure can be read after the fact (#84).
    var deployLog: URL?

    /// Runs the checkout's deploy.sh, which tests and smoke-checks a release before flipping `current`.
    func deploy() {
        guard !deploying else { return }
        deploying = true
        deployLine = "Starting deploy…"
        let script = repo.appending(path: "scripts/deploy.sh").path
        let log = DeployLog.makeURL()
        deployLog = log
        Task.detached {
            // Straight into the log file rather than through a pipe: a pipe would have to be
            // drained to EOF, which a leftover child of deploy.sh holding it open can withhold
            // forever, and its callbacks race the final read. A file needs neither.
            guard let handle = DeployLog.create(log) else {
                await MainActor.run {
                    self.deploying = false
                    self.deployLine = "Couldn't create the deploy log at \(log.path)."
                }
                return
            }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/bash")
            process.arguments = [script]
            process.environment = toolEnvironment()
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = handle
            process.standardError = handle
            var status: Int32 = -1
            var launchError: String?
            do {
                try process.run()
                while process.isRunning {
                    try? await Task.sleep(for: .milliseconds(500))
                    if let last = DeployLog.lastLine(of: log) {
                        await MainActor.run { self.deployLine = last }
                    }
                }
                status = process.terminationStatus
            } catch {
                launchError = error.localizedDescription
            }
            try? handle.close()
            let text = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
            await MainActor.run {
                self.deploying = false
                self.refresh()
                if status == 0 {
                    self.deployLine = "Deployed \(self.release?.sha ?? "")."
                    // deploy.sh succeeds from cached refs when GitHub is unreachable, so
                    // "up to date" is only claimed after a fresh comparison.
                    self.update = nil
                    self.checkForUpdate()
                } else if let launchError {
                    self.deployLine = "Couldn't start deploy.sh: \(launchError)"
                } else {
                    self.deployLine = DeployLog.failure(in: text) ?? "Deploy failed (exit \(status)) with no error line; see the log."
                }
            }
        }
    }

    /// Offered only on a Mac with a checkout to deploy from: a buyer never sees it.
    var canUseCheckout: Bool {
        Paths.bundledServer != nil && FileManager.default.fileExists(atPath: repo.appending(path: "scripts/deploy.sh").path)
    }

    func setSource(_ newSource: ServerSource) {
        do {
            try ServerSource.select(newSource, defaults: defaults)
            source = ServerSource.current(defaults: defaults)
            refreshLicense()
            update = nil
            message = source == .bundled
                ? "Claude now runs the servers bundled with this app. Restart them to switch running sessions."
                : "Claude now runs the newest deploy.sh release. Restart them to switch running sessions."
        } catch {
            message = error.localizedDescription
            source = ServerSource.current(defaults: defaults)
        }
        refresh()
        checkForUpdate()
    }

    func showDeployLog() {
        guard let deployLog else { return }
        NSWorkspace.shared.open(deployLog)
    }

    // MARK: Help

    /// The getting-started page, and where About links to.
    static let helpURL = URL(string: "https://michelstorms.com/applemailmcp/")!

    func openHelp() { NSWorkspace.shared.open(Model.helpURL) }

    /// The bundled agreement or privacy note, opened in the default text viewer.
    func openDocument(_ name: String) {
        guard let url = Bundle.main.url(forResource: name, withExtension: "txt") else { return }
        NSWorkspace.shared.open(url)
    }

    func showAbout() {
        let status: String = switch licenseStatus {
        case .notRequired: "Developer build"
        case .unlicensed: "Not activated"
        case .active: "Activated"
        case .lapsed: "License not checked for a month"
        case .revoked(let reason): reason
        }
        let credits = NSMutableAttributedString(
            string: "\(status)\nServers \(release?.sha ?? "not installed")\n\nEverything stays on this Mac.\n",
            attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]
        )
        credits.append(NSAttributedString(string: "Getting started", attributes: [.link: Model.helpURL, .font: NSFont.systemFont(ofSize: 11)]))
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        credits.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: credits.length))
        NSApp.activate()
        NSApp.orderFrontStandardAboutPanel(options: [.credits: credits])
    }

    /// Everything support needs to see what is set up, and nothing a person wrote: no
    /// mail, messages or notes, no license key, no paths beyond the app's own.
    func diagnostics() -> String {
        var lines: [String] = []
        let os = ProcessInfo.processInfo.operatingSystemVersion
        lines.append("AppleMailMCP \(appVersion) (\(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"))")
        lines.append("macOS \(os.majorVersion).\(os.minorVersion).\(os.patchVersion)")
        lines.append("servers: \(release.map { "\($0.sha), \($0.bundled ? "bundled" : "deploy.sh release")" } ?? "not installed"), source \(source.rawValue)")
        let license: String = switch licenseStatus {
        case .notRequired: "not required"
        case .unlicensed: "not activated"
        case .active: "active"
        case .lapsed: "lapsed"
        case .revoked: "revoked"
        }
        lines.append("license: \(license)")
        for host in Registrations.Host.allCases {
            guard let states = registrations[host] else {
                lines.append("\(host.title): not found")
                continue
            }
            let parts = ServerKind.allCases.map { kind -> String in
                switch states[kind] {
                case .current: "\(kind.rawValue) ok"
                case .elsewhere: "\(kind.rawValue) elsewhere"
                case .missing, nil: "\(kind.rawValue) missing"
                }
            }
            lines.append("\(host.title): \(parts.joined(separator: ", "))")
        }
        for (host, reports) in Health.byHost(health) {
            let parts = ServerKind.allCases.compactMap { kind in reports[kind].map { "\(kind.rawValue) \($0.state)" } }
            lines.append("access via \(host): \(parts.joined(separator: ", "))")
            // A reason can name a path in the home folder, and with it the account name.
            let home = Paths.home.path
            for report in reports.values {
                guard let detail = report.detail else { continue }
                lines.append("  \(report.server): \(detail.replacingOccurrences(of: home, with: "~"))")
            }
        }
        lines.append("running: " + ServerKind.allCases.map { "\($0.rawValue) \(processes(of: $0).count)" }.joined(separator: ", "))
        lines.append("switches on: " + (SwitchDef.all.filter(isOn).map(\.name).joined(separator: ", ").nilIfEmpty ?? "none"))
        if let configProblem { lines.append("config: \(configProblem)") }
        return lines.joined(separator: "\n")
    }

    func copyDiagnostics() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(diagnostics(), forType: .string)
        message = "Diagnostics copied. Paste them into your email to support."
    }

    // MARK: Elsewhere

    func openPrivacyPane(_ anchor: String) {
        let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)")!
        NSWorkspace.shared.open(url)
    }

    func revealConfig() {
        if FileManager.default.fileExists(atPath: Paths.config.path) {
            NSWorkspace.shared.activateFileViewerSelecting([Paths.config])
        } else {
            NSWorkspace.shared.open(Paths.config.deletingLastPathComponent().deletingLastPathComponent())
        }
    }

    // MARK: Login item

    /// Whether macOS opens the app at login, as SMAppService reports it. `requiresApproval`
    /// means it is registered but switched off under Login Items in System Settings.
    var opensAtLogin: Bool {
        SMAppService.mainApp.status == .enabled
    }

    var loginNeedsApproval: Bool {
        SMAppService.mainApp.status == .requiresApproval
    }

    func setOpensAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            message = loginNeedsApproval
                ? "Allow AppleMailMCP under Login Items in System Settings to finish turning this on."
                : nil
        } catch {
            message = "Couldn't change Open at login: \(error.localizedDescription)"
        }
        loginRevision += 1
    }

    /// SMAppService is not observable, so a change bumps this to make the toggle re-read it.
    var loginRevision = 0

    var deleteHelperBuilt: Bool {
        FileManager.default.isExecutableFile(atPath: Paths.deleteHelper.path)
    }
}
