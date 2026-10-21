//
//  SetupView.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import SwiftUI

/// The first-run window (#99): connect Claude, give it Full Disk Access, and see the
/// servers report that they can read. It opens by itself on a buyer's first launch,
/// and from the panel's Setup button any time after.
struct SetupView: View {
    @Bindable var model: Model
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""

    /// Steps are numbered from here: the license step only exists in a licensed build.
    private var first: Int { model.licenseStatus != .notRequired ? 2 : 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(LinearGradient(colors: [.blue, .cyan], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .frame(width: 44, height: 44)
                    .overlay(Image(systemName: "tray.full.fill").foregroundStyle(.white).font(.system(size: 20, weight: .semibold)))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Set up AppleMailMCP").font(.title2.weight(.semibold))
                    Text("A few steps, and Claude can read your Mail, Calendar, Messages, Reminders and Notes. Everything stays on this Mac.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if model.licenseStatus != .notRequired {
                step(1, "Activate", done: model.licenseStatus.permitsSetup) {
                    if model.licenseStatus.permitsSetup {
                        Label("Activated on this Mac.", systemImage: "checkmark.seal.fill")
                            .font(.callout).foregroundStyle(.green)
                    } else {
                        Text("Paste the license key from your Gumroad receipt.")
                            .font(.callout)
                        HStack {
                            TextField("License key", text: $key)
                                .textFieldStyle(.roundedBorder)
                                .font(.callout.monospaced())
                                .onSubmit { model.activate(key) }
                            Button("Activate") { model.activate(key) }
                                .buttonStyle(.borderedProminent)
                                .disabled(model.activating || key.trimmingCharacters(in: .whitespaces).isEmpty)
                            if model.activating { ProgressView().controlSize(.small) }
                        }
                        if case .revoked(let reason) = model.licenseStatus {
                            Label(reason, systemImage: "xmark.octagon.fill").font(.caption).foregroundStyle(.red)
                        }
                        if let store = License.storeURL {
                            Link("Don't have a key? Buy AppleMailMCP", destination: store).font(.caption)
                        }
                    }
                }
            }

            step(first, "Connect Claude", done: connected) {
                if model.registrations.isEmpty {
                    Text("No Claude app found. Install Claude Desktop, or Claude Code, then come back.")
                        .font(.callout).foregroundStyle(.secondary)
                    Link("Download Claude", destination: URL(string: "https://claude.ai/download")!)
                        .font(.callout)
                }
                ForEach(Registrations.Host.allCases.filter { model.registrations[$0] != nil }) { host in
                    let missing = model.missing(on: host)
                    Row(symbol: host == .code ? "terminal.fill" : "macwindow", tint: missing.isEmpty ? .green : .accentColor, title: host.title) {
                        if missing.isEmpty {
                            Label("Connected", systemImage: "checkmark.circle.fill").font(.callout).foregroundStyle(.green)
                        } else {
                            Button("Connect") { model.register(on: host) }
                                .buttonStyle(.borderedProminent)
                                .disabled(model.registering || model.release == nil || !model.licenseStatus.permitsSetup)
                        }
                    }
                }
                if model.registrations[.desktop] != nil {
                    Text("Claude Desktop loads new servers when it starts: quit it and open it again after connecting.")
                        .font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            step(first + 1, "Allow Full Disk Access", done: !anyDenied && anyRead) {
                Text("macOS keeps Mail, Messages and Notes private. Turn on Full Disk Access for **Claude**, and for your terminal app if you use Claude Code. Then quit and reopen that app.")
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Open Full Disk Access settings") { model.openPrivacyPane("Privacy_AllFiles") }
                if anyDenied {
                    Label("Still blocked in \(blockedHosts.formatted(.list(type: .and))). Turn it on there, then quit and reopen.", systemImage: "exclamationmark.triangle.fill")
                        .font(.caption).foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            step(first + 2, "Try it", done: anyRead) {
                Text("In Claude, ask: **“What are my three most recent emails?”** Each source turns green here once Claude has used it.")
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 14) {
                    ForEach(ServerKind.allCases) { kind in
                        Label(kind.title, systemImage: model.canRead(kind) ? "checkmark.circle.fill" : "circle.dotted")
                            .font(.caption)
                            .foregroundStyle(model.canRead(kind) ? .green : .secondary)
                    }
                }
            }

            HStack {
                Text("Writing (flagging mail, adding events, reminders) stays off until you switch it on in the menu bar.")
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 12)
                Button(anyRead ? "Done" : "Finish later") {
                    model.finishSetup()
                    dismiss()
                }
                .keyboardShortcut(.defaultAction)
            }
            if let message = model.message {
                Text(message).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(22)
        .frame(width: 520)
        .onAppear { model.refresh() }
    }

    private var connected: Bool {
        !model.registrations.isEmpty && model.registrations.keys.allSatisfy { model.missing(on: $0).isEmpty }
    }

    private var anyRead: Bool { ServerKind.allCases.contains(where: model.canRead) }

    private var blockedHosts: [String] {
        Health.byHost(model.health).filter { $0.host != "Background process" && $0.reports.values.contains { $0.state == "denied" } }.map { $0.host == "Claude" ? "Claude Desktop" : $0.host }
    }

    private var anyDenied: Bool { !blockedHosts.isEmpty }

    private func step<Content: View>(_ number: Int, _ title: String, done: Bool, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                Circle().fill(done ? Color.green : Color.accentColor.opacity(0.15)).frame(width: 26, height: 26)
                if done {
                    Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(.white)
                } else {
                    Text("\(number)").font(.callout.weight(.semibold)).foregroundStyle(Color.accentColor)
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(.headline)
                content()
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.045)))
    }
}
