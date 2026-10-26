//
//  RemoteSection.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  The panel's Remote section (#114): the remote server's state and every
//  remote toggle, in place of GrokBotMCP's own menu-bar app. Collapsed until
//  opened, and polled only while open.
//

import SwiftUI

struct RemoteSection: View {
    @Bindable var remote: RemoteModel
    @AppStorage("remoteExpanded") private var expanded = false

    var body: some View {
        Section(title: "Remote", accessory: AnyView(
            Button(expanded ? "Hide" : "Show", systemImage: expanded ? "chevron.up" : "chevron.down") { expanded.toggle() }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help(expanded ? "Hide the remote server" : "Show the remote server")
        )) {
            summary
            if expanded {
                details
                    .task {
                        // Poll while the section is open; the task ends when it closes.
                        while !Task.isCancelled {
                            remote.refresh()
                            try? await Task.sleep(for: .seconds(3))
                        }
                    }
            }
        }
        .onAppear { remote.refresh() }
    }

    private var summary: some View {
        Row(symbol: symbol, tint: tint, title: "Remote server") {
            Text(summaryText)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }

    private var symbol: String {
        guard let report = remote.report else { return "network" }
        if report.killSwitch { return "pause.fill" }
        if report.up && report.exposeActual == "funnel" { return "antenna.radiowaves.left.and.right" }
        if report.up && report.exposeActual == "serve" { return "lock.fill" }
        return "network"
    }

    private var tint: Color {
        guard let report = remote.report, report.up else { return .secondary }
        return report.killSwitch ? .orange : .green
    }

    private var summaryText: String {
        guard remote.available else { return "not in these servers" }
        guard let report = remote.report else { return "…" }
        if !report.installed { return "off" }
        if !report.up { return "stopped" }
        if report.killSwitch { return "paused" }
        switch report.exposeActual {
        case "funnel": return "public (Funnel)"
        case "serve": return "tailnet only"
        case "off": return "running, not exposed"
        default: return "running, exposure unknown"
        }
    }

    @ViewBuilder private var details: some View {
        if !remote.available {
            Text("These servers predate remote mode. Update them to use it.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        } else if let report = remote.report {
            if !report.installed {
                setup(report)
            } else {
                controls(report)
                Divider()
                sources(report)
                Divider()
                writes(report)
                Divider()
                links(report)
            }
        }
        if let problem = remote.problem {
            Text(problem)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: Setup

    @ViewBuilder private func setup(_ report: RemoteReport) -> some View {
        Text("Serves these servers to an MCP client outside this Mac (Grok, ChatGPT, Claude on the web) over Tailscale, behind a secret URL and a bearer token. Nothing writes until you turn it on here.")
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 8) {
            if remote.grokBotInstalled {
                Button("Import from GrokBotMCP") { remote.importGrokBot() }
                    .help("Copy GrokBotMCP's toggles, token and secret path, so the URL stays the same, and stop its gateway.")
            } else if !report.hasSecrets {
                Button("Create secrets") { remote.createSecrets() }
                    .help("A new secret path and bearer token in the login Keychain. The token is copied.")
            }
            Button("Install") { remote.install() }
                .buttonStyle(.borderedProminent)
                .disabled(remote.grokBotInstalled || !report.hasSecrets)
                .help("Install the LaunchAgents that keep the remote server running while you are logged in.")
        }
        .controlSize(.small)
        .disabled(remote.busy)
    }

    // MARK: Controls

    @ViewBuilder private func controls(_ report: RemoteReport) -> some View {
        HStack(spacing: 8) {
            Picker("Exposure", selection: Binding(get: { report.exposeDesired }, set: { remote.setExpose($0) })) {
                Text("Off").tag("off")
                Text("Tailnet").tag("serve")
                Text("Public").tag("funnel")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .help("Off, reachable inside your tailnet only (Serve), or a public HTTPS URL (Funnel).")
        }
        Toggle("Pause (kill switch)", isOn: Binding(get: { report.killSwitch }, set: { remote.setPaused($0) }))
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.callout)
        HStack(spacing: 8) {
            if report.up {
                Button("Stop") { remote.stop() }
            } else {
                Button("Start") { remote.start() }
            }
            Button("Copy URL") { remote.copyURL() }.disabled(report.publicUrl == nil)
            Button("Copy token") { remote.copyToken() }
            Menu("More") {
                Button("Rotate token") { remote.rotateToken() }
                Button("Show logs and audit") { remote.revealState() }
                Divider()
                Button("Uninstall LaunchAgents") { remote.uninstall() }
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
        .controlSize(.small)
        .disabled(remote.busy)
    }

    // MARK: Sources

    private func sources(_ report: RemoteReport) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Read", systemImage: "eye").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(report.backends) { backend in
                RemoteToggle(
                    title: backend.label,
                    detail: exposure(backend, report: report),
                    isOn: Binding(get: { backend.enabled }, set: { remote.setBackend(backend.key, $0) })
                )
            }
            RemoteToggle(
                title: "Hide deleted mail",
                detail: "Trash, Deleted Messages and Bin stay out of search and threads",
                isOn: Binding(get: { report.hideDeleted ?? true }, set: { remote.setHideDeleted($0) })
            )
        }
    }

    private func exposure(_ backend: RemoteReport.Backend, report: RemoteReport) -> String {
        if !backend.enabled { return "off" }
        if backend.exposed { return "\(backend.tools.count) tools" + (backend.mode.map { $0 == "read" ? "" : " · \($0)" } ?? "") }
        if let error = backend.errorType { return "failed · \(error)" }
        if !report.up { return "on · server stopped" }
        return "starting"
    }

    // MARK: Writes

    private func writes(_ report: RemoteReport) -> some View {
        let writes = report.writes ?? .init()
        return VStack(alignment: .leading, spacing: 6) {
            Label("Write", systemImage: "square.and.pencil").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            RemoteToggle(
                title: "Mail",
                detail: "Flag, mark read or junk, move, move to trash",
                pill: ("Changes mail", .orange),
                isOn: Binding(get: { writes.mail }, set: { remote.setWrite("mail", $0) })
            )
            RemoteToggle(
                title: "Mail drafts",
                detail: "Opens a filled-in window on this Mac; you press Send",
                pill: ("Outgoing", .orange),
                isOn: Binding(get: { writes.compose }, set: { remote.setWrite("compose", $0) })
            )
            RemoteToggle(
                title: "Calendar",
                detail: writes.calendarsValid ? "Create, change, delete events" : "Allowlist invalid, so writes are hidden",
                pill: ("No undo", .red),
                isOn: Binding(get: { writes.cal }, set: { remote.setWrite("cal", $0) })
            )
            AllowlistField(placeholder: "Calendars (empty = all)", current: writes.calendars, refreshes: remote.refreshes) { remote.setWriteAllowlist("cal", $0) }
            RemoteToggle(
                title: "Reminders",
                detail: writes.listsValid ? "Create, change, complete, delete reminders" : "Allowlist invalid, so writes are hidden",
                pill: ("No undo", .red),
                isOn: Binding(get: { writes.reminders }, set: { remote.setWrite("reminders", $0) })
            )
            AllowlistField(placeholder: "Lists (empty = all)", current: writes.lists, refreshes: remote.refreshes) { remote.setWriteAllowlist("reminders", $0) }
            if (writes.cal || writes.reminders) && report.eventkitHelper == false {
                Label("The EventKit helper is not built, so Calendar and Reminders writes will fail.", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        }
    }

    // MARK: Links

    private func links(_ report: RemoteReport) -> some View {
        let links = report.links ?? .init()
        return VStack(alignment: .leading, spacing: 6) {
            Label("Links", systemImage: "link").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            RemoteToggle(
                title: "Mail links",
                detail: links.mailAllowValid ? "URLs in mail reach the client; nothing opens them" : "Allowlist invalid, so links stay stripped",
                isOn: Binding(get: { links.mail }, set: { remote.setLinks("mail", $0) })
            )
            AllowlistField(placeholder: "Senders or domains (empty = all)", current: links.mailAllow, refreshes: remote.refreshes) { remote.setLinkAllowlist("mail", $0) }
            RemoteToggle(
                title: "Messages links",
                detail: links.msgAllowValid ? "Messages can carry SMS login codes" : "Allowlist invalid, so links stay stripped",
                isOn: Binding(get: { links.msg }, set: { remote.setLinks("messages", $0) })
            )
            AllowlistField(placeholder: "Senders or domains (empty = all)", current: links.msgAllow, refreshes: remote.refreshes) { remote.setLinkAllowlist("messages", $0) }
        }
    }
}

private struct RemoteToggle: View {
    let title: String
    let detail: String
    var pill: (String, Color)?
    @Binding var isOn: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(title).font(.callout)
                    if let pill { Pill(text: pill.0, color: pill.1) }
                }
                Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Toggle(title, isOn: $isOn).labelsHidden().toggleStyle(.switch).controlSize(.mini)
        }
    }
}

/// A comma-separated allowlist, saved on Return. A rejected list leaves the stored one as it
/// was, and the field shows the stored one again once the next status read lands.
private struct AllowlistField: View {
    let placeholder: String
    let current: [String]
    var refreshes = 0
    let save: (String) -> Void
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField(placeholder, text: $text)
            .textFieldStyle(.roundedBorder)
            .font(.caption)
            .controlSize(.small)
            .focused($focused)
            .onSubmit {
                save(text)
                focused = false
            }
            .onAppear { text = current.joined(separator: ", ") }
            .onChange(of: refreshes) { _, _ in
                if !focused { text = current.joined(separator: ", ") }
            }
    }
}
