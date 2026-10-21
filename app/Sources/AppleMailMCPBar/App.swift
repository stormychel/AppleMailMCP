//
//  App.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import AppKit
import Sparkle
import SwiftUI

@main
enum Main {
    @MainActor
    static func main() {
        // `--render <png>` draws the panel with sample data and exits: how the layout is
        // checked without clicking the menu bar.
        let arguments = CommandLine.arguments
        if let flag = arguments.firstIndex(of: "--render"), flag + 1 < arguments.count {
            renderPreview(to: URL(fileURLWithPath: arguments[flag + 1]))
            return
        }
        MenuBarApp.main()
    }
}

struct MenuBarApp: App {
    @State private var model = Model()
    private let updater = AppUpdater.makeIfConfigured()

    var body: some Scene {
        MenuBarExtra {
            PanelView(model: model, updater: updater)
                .onAppear { model.refresh() }
        } label: {
            Image(systemName: model.needsRestart ? "tray.full.fill" : "tray.full")
                .accessibilityLabel(model.needsRestart ? "AppleMailMCP: restart needed" : "AppleMailMCP")
                .task { model.start() }
        }
        .menuBarExtraStyle(.window)
    }
}

/// Sparkle, when the build carries a feed and a public key; without them there is
/// nothing to check against, so the panel shows no app-update row at all.
@MainActor
final class AppUpdater {
    private let controller: SPUStandardUpdaterController

    private init() {
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
    }

    static func makeIfConfigured() -> AppUpdater? {
        let info = Bundle.main.infoDictionary ?? [:]
        let feed = (info["SUFeedURL"] as? String) ?? ""
        let key = (info["SUPublicEDKey"] as? String) ?? ""
        return feed.isEmpty || key.isEmpty ? nil : AppUpdater()
    }

    var canCheck: Bool { controller.updater.canCheckForUpdates }

    func checkForUpdates() { controller.checkForUpdates(nil) }
}

@MainActor
private func renderPreview(to url: URL) {
    // ImageRenderer cannot draw scroll views or AppKit-backed controls, so the real
    // view is hosted in an off-screen window and that window's contents captured.
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    let dark = ProcessInfo.processInfo.environment["DARK"] == "1"
    // Throwaway defaults: rendering must not record a version as run, or the real app's
    // next launch would miss its "Updated to" note.
    let suite = "preview-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite) ?? .standard
    defer { defaults.removePersistentDomain(forName: suite) }
    let model = Model(defaults: defaults)
    model.refresh()
    model.update = .upToDate
    let host = NSHostingView(rootView: PanelView(model: model, updater: nil)
        .background(Color(nsColor: .windowBackgroundColor)))
    host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    let size = host.fittingSize
    let window = NSWindow(
        contentRect: NSRect(origin: NSPoint(x: -10_000, y: -10_000), size: size),
        styleMask: [.borderless], backing: .buffered, defer: false
    )
    window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    window.backgroundColor = .windowBackgroundColor
    window.contentView = host
    window.orderFrontRegardless()
    RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
    host.cacheDisplay(in: host.bounds, to: rep)
    guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
    try? png.write(to: url)
    window.close()
}
