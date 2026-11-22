//
//  PanelView.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import SwiftUI

struct PanelView: View {
    @Bindable var model: Model
    var updater: AppUpdater?
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            if let previous = model.updatedFrom {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill").foregroundStyle(.green)
                    Text("Updated to \(model.appVersion) (from \(previous))").font(.callout)
                    Spacer(minLength: 4)
                    Button("Dismiss", systemImage: "xmark") { model.updatedFrom = nil }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.green.opacity(0.12)))
            }
            if let notice = licenseNotice {
                HStack(spacing: 8) {
                    Image(systemName: "key.fill").foregroundStyle(.orange)
                    Text(notice).font(.callout).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Button("Activate") {
                        openWindow(id: "setup")
                        NSApp.activate()
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.orange.opacity(0.12)))
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    servers
                    if !model.registrations.isEmpty { claude }
                    access
                    switches
                    updates
                    permissions
                }
                // Clears the edge fade below, so the last card never sits under it.
                .padding(.bottom, 14)
            }
            .scrollIndicators(.never)
            .frame(maxHeight: 700)
            .fixedSize(horizontal: false, vertical: true)
            .scrollEdgeFade()
            if let message = model.message {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            footer
        }
        .padding(14)
        .frame(width: 340)
    }

    /// Why the license wants attention, if it does (#100). The servers carry on regardless.
    private var licenseNotice: String? {
        switch model.licenseStatus {
        case .notRequired, .active: nil
        case .unlicensed: "Not activated yet. Add your license key to finish setting up."
        case .lapsed: "The license couldn't be checked for a month. Connect to the internet to check it."
        case .revoked(let reason): reason
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 10) {
            AppMark(size: 34)
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text("AppleMailMCP").font(.headline)
                    Text(model.appVersion).font(.caption).foregroundStyle(.secondary).monospacedDigit()
                }
                Text(releaseLine).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer(minLength: 8)
            StatusBadge(state: overall, action: badgeAction?.run, help: badgeAction?.help)
        }
    }

    /// What clicking the header badge does (#88), the same as the button further down.
    private var badgeAction: (run: () -> Void, help: String)? {
        if let updater, let version = updater.availableVersion, updater.canCheck {
            // The app first: the new build relaunches with its own panel, which then offers the deploy.
            return ({ updater.checkForUpdates() }, "Download and install AppleMailMCP \(version), then relaunch.")
        }
        if model.release == nil || model.deploying { return nil }
        if model.needsRestart {
            return ({ model.restartServers() }, "Stop servers running old code or old switches. Claude starts them again on next use.")
        }
        if case .behind = model.update, model.source != .bundled {
            return ({ model.deploy() }, "Deploy origin/main with deploy.sh, as the Deploy button does.")
        }
        return nil
    }

    private var releaseLine: String {
        guard let release = model.release else { return "Servers not installed" }
        // A buyer's servers come with the app: no commit to show, only when they last changed.
        if release.bundled {
            return "Servers included · updated \(release.deployed.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))"
        }
        return "Servers \(release.sha) · \(release.deployed.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))"
    }

    private var overall: StatusBadge.State {
        if updater?.availableVersion != nil { return .attention("App update") }
        if model.release == nil { return .off("Not installed") }
        if model.deploying { return .attention("Deploying…") }
        if model.needsRestart { return .attention("Restart needed") }
        if case .behind = model.update { return .attention("Server update") }
        return .ok("Current")
    }

    // MARK: Servers

    private var servers: some View {
        Section(title: "Servers", accessory: model.needsRestart ? AnyView(restartButton) : nil) {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                ForEach(ServerKind.allCases) { kind in
                    let all = model.processes(of: kind)
                    ServerTile(
                        kind: kind,
                        running: all.count,
                        stale: all.filter(model.isStale).count,
                        switchChanged: model.pendingSwitchServers.contains(kind)
                    )
                }
            }
        }
    }

    private var restartButton: some View {
        Button("Restart", systemImage: "arrow.clockwise") { model.restartServers() }
            .buttonStyle(.borderless)
            .font(.caption.weight(.medium))
            .help("Stop servers running old code or old switches. Claude starts them again on next use.")
    }

    // MARK: Claude

    private var claude: some View {
        Section(title: "Claude") {
            ForEach(Registrations.Host.allCases.filter { model.registrations[$0] != nil }) { host in
                let states = model.registrations[host] ?? [:]
                let missing = model.missing(on: host)
                let elsewhere = ServerKind.allCases.compactMap { kind -> (ServerKind, String)? in
                    if case .elsewhere(let command) = states[kind] { return (kind, command) }
                    return nil
                }
                Row(
                    symbol: host == .code ? "terminal.fill" : "macwindow",
                    tint: missing.isEmpty && elsewhere.isEmpty ? .green : .orange,
                    title: host.title
                ) {
                    if missing.isEmpty {
                        Text(elsewhere.isEmpty ? "All registered" : "Registered").font(.caption).foregroundStyle(.secondary)
                    } else {
                        Text(missing.count == ServerKind.allCases.count ? "None registered" : "\(missing.map(\.title).formatted(.list(type: .and))) missing")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Button("Register") { model.register(on: host) }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(model.registering || model.release == nil)
                            .help("Add \(missing.map(\.title).formatted(.list(type: .and))) to \(host.title), running the deployed copy.")
                    }
                }
                ForEach(elsewhere, id: \.0) { kind, command in
                    Label("\(kind.title) runs \(command)", systemImage: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .help("Registered under \(kind.registrationName) but not pointed at the deployed copy. Left as it is.")
                }
            }
        }
    }

    // MARK: Access

    /// What the servers last reported about reading their stores, per app that started them (#99).
    private var access: some View {
        Section(title: "Access") {
            let hosts = Health.byHost(model.health)
            if hosts.isEmpty {
                Text("Nothing to show yet. Use AppleMailMCP from Claude once, and each server reports here whether it can read.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(hosts, id: \.host) { host, reports in
                let denied = ServerKind.allCases.filter { reports[$0]?.state == "denied" }
                let unavailable = ServerKind.allCases.filter { reports[$0]?.state == "unavailable" }
                Row(
                    symbol: host == "Claude" ? "sparkle" : host == "Background process" ? "gearshape.fill" : "terminal.fill",
                    tint: !denied.isEmpty ? .orange : unavailable.isEmpty ? .green : .secondary,
                    title: host == "Claude" ? "Claude Desktop" : host
                ) {
                    if denied.isEmpty {
                        Text(unavailable.isEmpty ? "Can read \(reports.count == ServerKind.allCases.count ? "everything" : reports.keys.sorted { $0.rawValue < $1.rawValue }.map(\.title).formatted(.list(type: .and)))" : "\(unavailable.map(\.title).formatted(.list(type: .and))) not set up")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    } else {
                        Text("Can't read \(denied.map(\.title).formatted(.list(type: .and)))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Button("Fix") { model.openPrivacyPane("Privacy_AllFiles") }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .help("Turn on Full Disk Access for \(host), then quit and reopen it.")
                    }
                }
                .help(unavailable.compactMap { reports[$0]?.detail.map { "\($0)" } }.joined(separator: "\n"))
            }
        }
    }

    // MARK: Switches

    private var switches: some View {
        Section(title: "Switches", accessory: AnyView(
            Button("Config file", systemImage: "doc.text") { model.revealConfig() }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(.secondary)
        )) {
            if let problem = model.configProblem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
            ForEach(ServerKind.allCases.filter { kind in SwitchDef.all.contains { $0.server == kind } }) { kind in
                VStack(alignment: .leading, spacing: 8) {
                    Label(kind.title, systemImage: kind.symbol)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ForEach(SwitchDef.all.filter { $0.server == kind }) { def in
                        SwitchRow(
                            def: def,
                            isOn: Binding(get: { model.isOn(def) }, set: { model.set(def, $0) }),
                            overriddenIn: model.overrides[def.name] ?? []
                        )
                    }
                }
                if kind != .reminders { Divider() }
            }
            if let places = model.overrides["APPLEMAIL_CONFIG"] {
                Label("APPLEMAIL_CONFIG is set in \(places.joined(separator: ", ")), so those servers may not read this file.", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
            Text(model.overrides.isEmpty
                ? "Servers pick up a change when they restart."
                : "These are the config file's values. A switch also set in a Claude registration's env uses that instead. Servers pick up a change when they restart.")
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: Updates

    private var updates: some View {
        Section(title: "Updates") {
            if model.source == .bundled {
                Row(symbol: "shippingbox.fill", tint: .green, title: "Servers") {
                    Text("Included with this app").font(.caption).foregroundStyle(.secondary)
                }
            } else {
                Row(symbol: "shippingbox.fill", tint: updateTint, title: "Servers") {
                    HStack(spacing: 8) {
                        if model.deploying || model.checkingUpdate {
                            ProgressView().controlSize(.small)
                        }
                        switch model.update {
                        case .behind(let count) where !model.deploying:
                            Text(count == 1 ? "1 change on main" : "\(count) changes on main").font(.caption).foregroundStyle(.secondary)
                            Button("Deploy") { model.deploy() }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                        case .upToDate where !model.deploying:
                            Text("Up to date").font(.caption).foregroundStyle(.secondary)
                        case .unknown(let why) where !model.deploying:
                            Text(why).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        default:
                            EmptyView()
                        }
                    }
                }
                if let line = model.deployLine {
                    Text(line)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(5)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if model.deployLog != nil, !model.deploying {
                        Button("Show log", systemImage: "doc.text.magnifyingglass") { model.showDeployLog() }
                            .buttonStyle(.borderless)
                            .font(.caption)
                    }
                }
            }
            if model.canUseCheckout {
                Toggle(isOn: Binding(
                    get: { model.source == .checkout },
                    set: { model.setSource($0 ? .checkout : .bundled) }
                )) {
                    Text("Developer: run servers from the checkout").font(.caption)
                }
                .toggleStyle(.checkbox)
                .help("Use deploy.sh releases from \(model.repo.path) instead of the servers bundled with this app.")
            }
            if let updater {
                Row(symbol: "app.badge.fill", tint: .accentColor, title: "This app") {
                    Button("Check…") { updater.checkForUpdates() }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(!updater.canCheck)
                }
            }
        }
    }

    private var updateTint: Color {
        switch model.update {
        case .behind: .orange
        case .upToDate: .green
        default: .secondary
        }
    }

    // MARK: Permissions

    private var permissions: some View {
        Section(title: "Permissions") {
            PermissionRow(
                symbol: "lock.shield.fill", title: "Full Disk Access",
                detail: "For Claude or your terminal, not this app",
                action: { model.openPrivacyPane("Privacy_AllFiles") }
            )
            PermissionRow(
                symbol: "gearshape.2.fill", title: "Automation",
                detail: "Lets the servers drive Mail, Calendar and Reminders",
                action: { model.openPrivacyPane("Privacy_Automation") }
            )
            PermissionRow(
                symbol: "calendar.badge.exclamationmark", title: "Calendars",
                detail: model.deleteHelperBuilt
                    ? "Full Access, asked for on the first event delete"
                    : "Delete helper not built in this release",
                action: { model.openPrivacyPane("Privacy_Calendars") }
            )
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 14) {
            Toggle(isOn: Binding(
                get: { _ = model.loginRevision; return model.opensAtLogin },
                set: { model.setOpensAtLogin($0) }
            )) {
                Text("Open at login")
            }
            .toggleStyle(.checkbox)
            .help(model.loginNeedsApproval ? "Waiting for approval under Login Items in System Settings" : "Start AppleMailMCP when you log in")
            Spacer()
            Menu {
                Button("Setup…") {
                    openWindow(id: "setup")
                    NSApp.activate()
                }
                Button("Getting Started") { model.openHelp() }
                Button("Copy Diagnostics") { model.copyDiagnostics() }
                Divider()
                Button("About AppleMailMCP") { model.showAbout() }
                Button("License Agreement") { model.openDocument("EULA") }
                Button("Privacy") { model.openDocument("Privacy") }
            } label: {
                Image(systemName: "ellipsis.circle").font(.caption)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Setup, help, diagnostics and more")
            .accessibilityLabel("More")
            Spacer()
            Button("Check now", systemImage: "arrow.triangle.2.circlepath") {
                model.refresh()
                model.checkForUpdate()
            }
            .labelStyle(.iconOnly)
            .help("Check now")
            Spacer()
            Button("Quit", systemImage: "power") { NSApp.terminate(nil) }
        }
        .buttonStyle(.borderless)
        .font(.caption)
        .foregroundStyle(.secondary)
    }
}

// MARK: - Building blocks

/// The app's own icon, so the panel and the setup window match the Dock and Finder.
/// A build run straight from SwiftPM has no bundle icon; it falls back to a drawn one.
struct AppMark: View {
    let size: CGFloat

    private static let icon: NSImage? = Bundle.main.image(forResource: "AppIcon")

    var body: some View {
        if let icon = Self.icon {
            Image(nsImage: icon)
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
        } else {
            RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
                .fill(LinearGradient(colors: [.blue, .cyan], startPoint: .topLeading, endPoint: .bottomTrailing))
                .frame(width: size, height: size)
                .overlay(Image(systemName: "tray.full.fill").foregroundStyle(.white).font(.system(size: size * 0.46, weight: .semibold)))
        }
    }
}

extension View {
    /// Fades the last few points of a scroll view, so content cut off at the bottom
    /// reads as "more below" instead of ending mid-line.
    func scrollEdgeFade(_ length: CGFloat = 14) -> some View {
        mask(
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: length)
            }
        )
    }
}

struct Section<Content: View>: View {
    let title: String
    var accessory: AnyView?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .tracking(0.6)
                Spacer()
                accessory
            }
            .padding(.horizontal, 4)
            VStack(alignment: .leading, spacing: 9) {
                content
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.primary.opacity(0.045))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.07), lineWidth: 0.5)
            )
        }
    }
}

private struct ServerTile: View {
    let kind: ServerKind
    let running: Int
    let stale: Int
    let switchChanged: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: kind.symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 24, height: 24)
                .background(Circle().fill(running == 0 ? Color.secondary.opacity(0.55) : dotColor))
            VStack(alignment: .leading, spacing: 1) {
                Text(kind.title).font(.callout.weight(.medium))
                Text(status).font(.caption2).foregroundStyle(stale > 0 || switchChanged ? .orange : .secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.04)))
        .help(help)
    }

    private var dotColor: Color { stale > 0 || switchChanged ? .orange : .green }

    private var status: String {
        if running == 0 { return "Idle" }
        if stale > 0 { return "\(stale) on old code" }
        if switchChanged { return "Switch changed" }
        return running == 1 ? "1 running" : "\(running) running"
    }

    private var help: String {
        if running == 0 { return "Not running. Claude starts it when a session uses it." }
        if stale > 0 { return "Started before the current release. Restart to run the new code." }
        if switchChanged { return "Started before the config file changed. Restart to apply the switches." }
        return "\(running) process\(running == 1 ? "" : "es"), one per Claude session that uses it."
    }
}

private struct SwitchRow: View {
    let def: SwitchDef
    @Binding var isOn: Bool
    var overriddenIn: [String] = []

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(def.title)
                    if let tag = def.risk.tag {
                        Pill(text: tag, color: def.risk == .irreversible ? .red : .orange)
                    }
                }
                Text(def.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if !overriddenIn.isEmpty {
                    Label("Overridden by env in \(overriddenIn.joined(separator: ", "))", systemImage: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                }
            }
            Spacer(minLength: 8)
            Toggle("", isOn: $isOn)
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)
        }
    }
}

struct Row<Trailing: View>: View {
    let symbol: String
    let tint: Color
    let title: String
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 22, height: 22)
                .background(Circle().fill(tint.opacity(0.85)))
            Text(title)
            Spacer(minLength: 6)
            trailing
        }
    }
}

private struct PermissionRow: View {
    let symbol: String
    let title: String
    let detail: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .foregroundStyle(.secondary)
                    .frame(width: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(.primary)
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "arrow.up.forward.square")
                    .foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open in System Settings")
    }
}

struct Pill: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(Capsule().fill(color.opacity(0.14)))
    }
}

struct StatusBadge: View {
    enum State {
        case ok(String), attention(String), off(String)
    }

    let state: State
    /// Set when the badge can act on what it reports (#88); it then becomes a button.
    var action: (() -> Void)? = nil
    var help: String? = nil
    @SwiftUI.State private var hovering = false

    var body: some View {
        let (text, color): (String, Color) = switch state {
        case .ok(let text): (text, .green)
        case .attention(let text): (text, .orange)
        case .off(let text): (text, .secondary)
        }
        let label = HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.caption.weight(.medium))
            if action != nil {
                Image(systemName: "arrow.right.circle.fill").font(.caption2).foregroundStyle(color)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Capsule().fill(color.opacity(hovering ? 0.26 : 0.13)))
        if let action {
            Button(action: action) { label }
                .buttonStyle(.plain)
                .onHover { hovering = $0 }
                .help(help ?? "")
        } else {
            label
        }
    }
}
