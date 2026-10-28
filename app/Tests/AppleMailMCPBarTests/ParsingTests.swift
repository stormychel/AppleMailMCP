//
//  ParsingTests.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import Foundation
import Testing
@testable import AppleMailMCPBar

@Suite struct ConfigParsing {
    @Test func onlyLiteralTrueTurnsASwitchOn() {
        let json = #"{"switches": {"A": true, "B": 1, "C": "true", "D": false, "E": null}}"#
        let (switches, problem) = ConfigFile.parse(Data(json.utf8))
        #expect(problem == nil)
        #expect(switches["A"] == true)
        #expect(switches["B"] == false)
        #expect(switches["C"] == false)
        #expect(switches["D"] == false)
        #expect(switches["E"] == false)
    }

    @Test func aFileWithoutSwitchesIsAProblemNotAnError() {
        for json in ["[]", "{}", #"{"switches": [true]}"#, "not json"] {
            let (switches, problem) = ConfigFile.parse(Data(json.utf8))
            #expect(switches.isEmpty, "\(json)")
            #expect(problem != nil, "\(json)")
        }
    }
}

@Suite struct ProcessParsing {
    let root = "/Users/m/.local/share/applemail"
    let ps = """
      101     1   501 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.ts
      102     1   501 Tue Oct  7 09:01:02 2026     /opt/homebrew/bin/node /Users/m/.local/share/applemail/current/src/calendar-server.ts
      103     1   501 Tue Oct 21 07:26:46 2026     node src/server.ts
      104     1   501 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.tsx
      105     1   501 Tue Oct 21 07:26:46 2026     /usr/bin/vim /Users/m/.local/share/applemail/current/src/server.ts
      106     1   501 Tue Oct 21 07:26:46 2026     tail -f /Users/m/.local/share/applemail/current/src/server.ts
      107     1   502 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.ts
      108     1   501 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/releases/20261021T052408Z-cc55600/src/reminders-server.ts
      109     1   501 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/releases/a/b/src/server.ts
      110     1   501 Tue Oct 21 07:26:46 2026     node --max-old-space-size=512 /Users/m/.local/share/applemail/current/src/messages-server.ts
      111     1   501 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.ts extra
      112     1   501 Tue Oct 21 07:26:46 2026     node --eval=setInterval(()=>{},1000) /Users/m/.local/share/applemail/current/src/server.ts
    """

    @Test func keepsOnlyThisUsersDeployedNodeServers() {
        let found = ServerProcess.parse(ps, uid: 501, deployRoot: root)
        // 110 and 112 pass options to node, which may be running something else entirely.
        #expect(found.map(\.pid) == [101, 102, 108])
        #expect(found.map(\.kind) == [.mail, .calendar, .reminders])
    }

    @Test func marksServersStartedByTheGateway() {
        let gateway = """
          900     1   501 Tue Oct 21 07:00:00 2026     /opt/homebrew/bin/node --disable-warning=ExperimentalWarning /Users/m/Source/GrokBotMCP/src/gateway.ts
          901   900   501 Tue Oct 21 07:00:01 2026     /opt/homebrew/bin/node /Users/m/.local/share/applemail/current/src/server.ts
          902   777   501 Tue Oct 21 07:00:01 2026     node /Users/m/.local/share/applemail/current/src/server.ts
          777     1   501 Tue Oct 21 06:00:00 2026     /Applications/Claude.app/Contents/MacOS/claude
        """
        let found = ServerProcess.parse(gateway, uid: 501, deployRoot: root)
        #expect(found.map(\.pid) == [901, 902])
        #expect(found.map(\.viaGateway) == [true, false])
    }

    @Test func marksServersStartedByTheRemoteServer() {
        let remote = """
          950     1   501 Tue Oct 21 07:00:00 2026     /opt/homebrew/bin/node /Users/m/.local/share/applemail/current/src/remote-server.ts
          951   950   501 Tue Oct 21 07:00:01 2026     /opt/homebrew/bin/node /Users/m/.local/share/applemail/current/src/server.ts
        """
        let found = ServerProcess.parse(remote, uid: 501, deployRoot: root)
        #expect(found.map(\.pid) == [951])
        #expect(found.map(\.viaGateway) == [true])
    }

    @Test func readsSingleDigitDaysPaddedWithSpaces() throws {
        let calendar = try #require(ServerProcess.parse(ps, uid: 501, deployRoot: root).first { $0.pid == 102 })
        let parts = Calendar(identifier: .gregorian).dateComponents([.day, .hour, .minute], from: calendar.started)
        #expect(parts.day == 7)
        #expect(parts.hour == 9)
        #expect(parts.minute == 1)
    }
}

@Suite struct Overrides {
    @Test func findsSwitchesSetInARegistrationsEnv() {
        var found: [String: [String]] = [:]
        let servers: [String: Any] = [
            "applecalendar": ["env": ["APPLECAL_ENABLE_WRITE": "1", "UNRELATED": "x"]],
            "applemail": ["env": [String: Any]()],
            "other": ["env": ["APPLEMAIL_CONFIG": ""]],
        ]
        RegistrationOverrides.collect(servers, place: "Claude Desktop", into: &found)
        #expect(found == ["APPLECAL_ENABLE_WRITE": ["Claude Desktop"], "APPLEMAIL_CONFIG": ["Claude Desktop"]])
    }
}

@Suite struct ReleaseNames {
    @Test func readsPlainAndSameSecondReleaseNames() throws {
        let plain = try #require(Release.parse(name: "20261021T052408Z-cc55600"))
        let again = try #require(Release.parse(name: "20261021T052408Z.2-cc55600"))
        #expect(plain.sha == "cc55600")
        #expect(again.sha == "cc55600")
        #expect(plain.deployed == again.deployed)
        #expect(Release.parse(name: "garbage") == nil)
    }
}

@Suite struct DeployFailures {
    @Test func readsDeploysOwnErrorLineAndItsDetail() {
        let out = """
          exporting origin/main (2b98550)
        deploy: warning: the calendar delete helper did not build; delete_event will refuse until it does
          running tests against the staged copy
        deploy: tests failed; not deploying 2b98550
            not ok 12 - refuses a stale id
            # fail 1
        """
        #expect(DeployLog.failure(in: out) == "tests failed; not deploying 2b98550\nnot ok 12 - refuses a stale id\n# fail 1")
    }

    @Test func aWarningAloneIsNotTheFailure() {
        #expect(DeployLog.failure(in: "deploy: warning: no swiftc\n") == nil)
        #expect(DeployLog.failure(in: "deploy: another deploy is in progress. If none is, remove /x\n")
            == "another deploy is in progress. If none is, remove /x")
    }
}

@Suite struct DeployRun {
    /// A failing deploy.sh that leaves a child holding its output open: the panel must still
    /// finish, keep the log, and show the script's own error line.
    @MainActor @Test func finishesAndReportsTheErrorEvenWithAChildStillRunning() async throws {
        let repo = FileManager.default.temporaryDirectory.appending(path: "amm-deploy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: repo.appending(path: "scripts"), withIntermediateDirectories: true)
        let script = repo.appending(path: "scripts/deploy.sh")
        try """
        #!/bin/bash
        echo "  exporting origin/main (abc1234)"
        sleep 30 &
        printf 'deploy: tests failed; not deploying abc1234\\n    not ok 3 - something\\n' >&2
        exit 1
        """.write(to: script, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: repo) }

        let model = Model(repo: repo)
        let started = Date()
        model.deploy()
        while model.deploying {
            try await Task.sleep(for: .milliseconds(100))
            #expect(Date().timeIntervalSince(started) < 10, "deploy never finished")
            if Date().timeIntervalSince(started) > 10 { return }
        }
        #expect(model.deployLine == "tests failed; not deploying abc1234\nnot ok 3 - something")
        let log = try #require(model.deployLog)
        let text = try String(contentsOf: log, encoding: .utf8)
        #expect(text.contains("exporting origin/main"))
        try? FileManager.default.removeItem(at: log)
    }
}

@Suite struct UpdateNote {
    @MainActor @Test func notesAVersionChangeOnceAndNotOnAFirstRun() throws {
        let suite = "amm-test-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(Model(defaults: defaults).updatedFrom == nil, "a first run is not an update")
        defaults.set("0.9.0", forKey: "lastRunVersion")
        let updated = Model(defaults: defaults)
        #expect(updated.updatedFrom == "0.9.0")
        #expect(Model(defaults: defaults).updatedFrom == nil, "the note is for the first launch on the new version only")
    }
}

@Suite struct RegistrationStates {
    let current = "/Users/m/.local/share/applemail/current"

    @Test func onlyTheDeployedScriptCountsAsCurrent() {
        let servers: [String: Any] = [
            "applemail": ["command": "node", "args": ["\(current)/src/server.ts"]],
            "applecalendar": ["command": "node", "args": ["/Users/m/Source/AppleMailMCP/src/calendar-server.ts"]],
            "applemessages": ["command": "node", "args": ["\(current)/src/messages-server.ts", "--debug"]],
            "applereminders": "not an object",
            "applenotes": ["command": "echo", "args": ["\(current)/src/notes-server.ts"]],
        ]
        let states = Registrations.states(servers, current: current)
        #expect(states[.mail] == .current)
        #expect(states[.calendar] == .elsewhere("node /Users/m/Source/AppleMailMCP/src/calendar-server.ts"))
        #expect(states[.messages] == .elsewhere("node \(current)/src/messages-server.ts --debug"))
        #expect(states[.reminders] == .elsewhere("an entry that is not a server"))
        #expect(states[.notes] == .elsewhere("echo \(current)/src/notes-server.ts"))
        let desktop: [String: Any] = ["applemail": ["command": "/opt/homebrew/bin/node", "args": ["\(current)/src/server.ts"]]]
        #expect(Registrations.states(desktop, current: current)[.mail] == .current)
    }

    @Test func noServersMeansEveryOneIsMissing() {
        let states = Registrations.states(nil, current: current)
        #expect(ServerKind.allCases.allSatisfy { states[$0] == .missing })
        #expect(ServerKind.notes.registrationName == "applenotes")
    }
}

@Suite struct BundledServer {
    let root: URL = {
        let url = FileManager.default.temporaryDirectory.appending(path: "amm-bundled-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    @Test func aBundledTargetIsReadFromItsReleaseFile() throws {
        let server = root.appending(path: "AppleMailMCP.app/Contents/Resources/server")
        try FileManager.default.createDirectory(at: server, withIntermediateDirectories: true)
        try Data(#"{"sha": "abc1234", "node": "24.22.1"}"#.utf8).write(to: server.appending(path: "release.json"))
        let link = root.appending(path: "current")
        try ServerSource.point(link, at: server)
        let release = try #require(Release.read(link: link))
        #expect(release.sha == "abc1234")
        #expect(release.bundled)
    }

    @Test func pointingReplacesALinkButNeverADirectory() throws {
        let a = root.appending(path: "releases/20261021T080000Z-aaaaaaa")
        let b = root.appending(path: "releases/20261021T090000Z-bbbbbbb")
        for dir in [a, b] { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }
        let link = root.appending(path: "current")
        try ServerSource.point(link, at: a)
        try ServerSource.point(link, at: b)
        #expect(try FileManager.default.destinationOfSymbolicLink(atPath: link.path) == b.path)
        #expect(Release.read(link: link)?.sha == "bbbbbbb")
        #expect(ServerSource.newestRelease(in: root.appending(path: "releases")) == b)

        let real = root.appending(path: "real")
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
        #expect(throws: ServerSource.SourceError.self) { try ServerSource.point(real, at: a) }
    }
}

@Suite struct HealthGrouping {
    func report(_ server: String, _ host: String, _ state: String, _ at: String) -> Health.Report {
        Health.Report(server: server, host: host, state: state, detail: nil, at: at)
    }

    @Test func newestReportPerServerWinsAndClaudeComesFirst() {
        let grouped = Health.byHost([
            report("mail", "iTerm", "denied", "2026-10-21T10:00:00.000Z"),
            report("mail", "iTerm", "ok", "2026-10-21T11:00:00.000Z"),
            report("notes", "Claude", "denied", "2026-10-21T09:00:00.000Z"),
            report("bogus", "Claude", "ok", "2026-10-21T09:00:00.000Z"),
        ])
        #expect(grouped.map(\.host) == ["Claude", "iTerm"])
        #expect(grouped[1].reports[.mail]?.state == "ok")
        #expect(grouped[0].reports.count == 1)
    }
}

@Suite struct Licensing {
    func json(_ text: String) -> Data { Data(text.utf8) }

    @Test func gumroadAnswersBecomeVerdicts() {
        #expect(License.verdict(from: json(#"{"success": true, "uses": 1, "purchase": {"refunded": false}}"#), activating: true) == .valid(uses: 1))
        #expect(License.verdict(from: json(#"{"success": false, "message": "That license does not exist for the provided product."}"#), activating: true)
            == .rejected("That license does not exist for the provided product."))
        #expect(License.verdict(from: json(#"{"success": true, "uses": 1, "purchase": {"refunded": true}}"#), activating: false) == .rejected("This purchase was refunded."))
        #expect(License.verdict(from: json(#"{"success": true, "uses": 1, "purchase": {"disputed": true, "dispute_won": true}}"#), activating: false) == .valid(uses: 1))
        // The activation limit applies when activating, never to a re-check of a Mac already counted.
        #expect(License.verdict(from: json(#"{"success": true, "uses": 4, "purchase": {}}"#), activating: true) != .valid(uses: 4))
        #expect(License.verdict(from: json(#"{"success": true, "uses": 4, "purchase": {}}"#), activating: false) == .valid(uses: 4))
        #expect(License.verdict(from: json("<html>"), activating: true) == nil)
        #expect(License.verdict(from: json(#"{"error": "rate limited"}"#), activating: true) == nil)
    }

    @Test func statusFollowsTheLastGoodCheckAndItsGrace() {
        let now = Date()
        #expect(License.status(key: "K", lastVerified: now, revokedReason: nil, now: now, enforced: false) == .notRequired)
        #expect(License.status(key: nil, lastVerified: nil, revokedReason: nil, now: now, enforced: true) == .unlicensed)
        #expect(License.status(key: "K", lastVerified: now.addingTimeInterval(-29 * 86400), revokedReason: nil, now: now, enforced: true) == .active)
        #expect(License.status(key: "K", lastVerified: now.addingTimeInterval(-31 * 86400), revokedReason: nil, now: now, enforced: true) == .lapsed)
        #expect(License.status(key: "K", lastVerified: now, revokedReason: "refunded", now: now, enforced: true) == .revoked("refunded"))
        #expect(License.Status.lapsed.permitsSetup)
        #expect(!License.Status.revoked("x").permitsSetup)
    }

    @Test func anOutageIsNotARejection() async throws {
        let outage: (URLRequest) async throws -> (Data, URLResponse) = { request in
            let body = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
            #expect(body.contains("license_key=A%2BB"))
            #expect(body.contains("increment_uses_count=false"))
            return (Data(), HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!)
        }
        await #expect(throws: URLError.self) { try await License.verify(key: "A+B", activating: false, fetch: outage) }
        let limited: (URLRequest) async throws -> (Data, URLResponse) = { request in
            (Data(#"{"success": false, "message": "slow down"}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 429, httpVersion: nil, headerFields: nil)!)
        }
        await #expect(throws: URLError.self) { try await License.verify(key: "K", activating: false, fetch: limited) }
        let unknown: (URLRequest) async throws -> (Data, URLResponse) = { request in
            (Data(#"{"success": false, "message": "That license does not exist for the provided product."}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
        #expect(try await License.verify(key: "K", activating: true, fetch: unknown) == .rejected("That license does not exist for the provided product."))
        #expect(License.fingerprint(" K ") == License.fingerprint("K"))
        #expect(License.formBody([("product_id", "BsD8i+/A=="), ("k", "a b")]) == "product_id=BsD8i%2B%2FA%3D%3D&k=a%20b")
    }
}

@Suite struct Diagnostics {
    @MainActor @Test func coversSetupAndCarriesNoKey() {
        let suite = "diag-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = Model(defaults: defaults)
        model.registrations = [.code: [.mail: .current, .notes: .missing]]
        model.health = [Health.Report(server: "messages", host: "Claude", state: "denied", detail: nil, at: "2026-10-21T10:00:00.000Z")]
        let text = model.diagnostics()
        #expect(text.contains("Claude Code: mail ok"))
        #expect(text.contains("notes missing"))
        #expect(text.contains("access via Claude: messages denied"))
        #expect(text.contains("Claude Desktop: not found"))
        model.health = [Health.Report(server: "notes", host: "iTerm", state: "unavailable", detail: "Notes store not found at \(Paths.home.path)/Library/Group Containers", at: "2026-10-21T10:00:00.000Z")]
        let redacted = model.diagnostics()
        #expect(redacted.contains("~/Library/Group Containers"))
        #expect(!redacted.contains(Paths.home.path))
    }
}

@Suite struct RemoteStatus {
    @Test func readsAStatusReportAndDefaultsWhatAnOlderScriptLeavesOut() throws {
        let json = """
        {"gateway":"up","pid":42,"killSwitch":false,"mode":"raw","port":8787,"exposeDesired":"funnel","exposeActual":"funnel",
         "tailscale":"running","dnsName":"mini.tail.ts.net","funnel":true,"serve":true,"publicUrl":"https://mini.tail.ts.net/s/mcp",
         "tokenInKeychain":true,"rateLimitRpm":120,"rateLimitBurst":20,"maxConcurrent":4,"launchAgentGateway":true,"launchAgentExpose":true,
         "hideDeleted":true,"eventkitHelper":true,
         "writes":{"cal":true,"reminders":false,"calendars":["Home"],"lists":[],"calendarsValid":true,"listsValid":true},
         "links":{"mail":false,"msg":false,"mailAllow":[],"msgAllow":[],"mailAllowValid":true,"msgAllowValid":true},
         "backends":[{"key":"mail","label":"Mail","enabled":true,"up":true,"exposed":true,"tools":["mail.search_mail"],"withheld":[],"mode":"write","errorType":null}]}
        """
        let report = try #require(RemoteReport.parse(Data(json.utf8)))
        #expect(report.up)
        #expect(report.installed)
        #expect(report.writes?.cal == true)
        // An older script has no mail write keys: they read as off.
        #expect(report.writes?.mail == false)
        #expect(report.writes?.compose == false)
        #expect(report.backends.first?.mode == "write")
        #expect(RemoteReport.parse(Data("not json".utf8)) == nil)
    }

    @Test func needsBothSecretsBeforeInstall() throws {
        func report(_ extra: String) throws -> RemoteReport {
            let json = """
            {"gateway":"down","killSwitch":false,"exposeDesired":"off","exposeActual":"unknown","tailscale":"stopped",
             "launchAgentGateway":false,"launchAgentExpose":false,"backends":[]\(extra)}
            """
            return try #require(RemoteReport.parse(Data(json.utf8)))
        }
        // A token alone is not enough, and a missing DNS name (no URL) is not a missing secret.
        #expect(try report(#","tokenInKeychain":true,"secretPathSet":false"#).hasSecrets == false)
        #expect(try report(#","tokenInKeychain":true,"secretPathSet":true"#).hasSecrets)
        #expect(try report(#","tokenInKeychain":false,"secretPathSet":true"#).hasSecrets == false)
        // An older script has no secretPathSet: a URL stands in for it.
        #expect(try report(#","tokenInKeychain":true,"publicUrl":"https://m.ts.net/s/mcp""#).hasSecrets)
        #expect(try report(#","tokenInKeychain":true"#).hasSecrets == false)
    }
}
