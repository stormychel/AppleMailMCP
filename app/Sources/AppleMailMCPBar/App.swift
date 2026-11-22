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
            MenuBarLabel(model: model)
        }
        .menuBarExtraStyle(.window)

        Window("Set up AppleMailMCP", id: "setup") {
            SetupView(model: model)
        }
        .windowResizability(.contentSize)
        .openedOnlyOnRequest()
    }
}

extension Scene {
    /// Opened by openWindow and nothing else: not at launch, not restored at login. Older
    /// systems have no modifier for it, and there the MenuBarExtra declared first is what
    /// launch presents (a launch on macOS 26 shows no window, measured).
    func openedOnlyOnRequest() -> some Scene {
        if #available(macOS 15.0, *) {
            return defaultLaunchBehavior(.suppressed).restorationBehavior(.disabled)
        }
        return self
    }
}

/// The menu-bar icon, which is always there: so it is what starts the model, and what
/// opens the setup window on a buyer's first launch.
private struct MenuBarLabel: View {
    let model: Model
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(systemName: model.needsRestart ? "tray.full.fill" : "tray.full")
            .accessibilityLabel(model.needsRestart ? "AppleMailMCP: restart needed" : "AppleMailMCP")
            .task {
                model.start()
                if model.shouldShowSetup {
                    openWindow(id: "setup")
                    NSApp.activate()
                }
            }
    }
}

/// Sparkle, when the build carries a feed and a public key; without them there is
/// nothing to check against, so the panel shows no app-update row at all.
/// It is the updater's delegate too (#88), so a background check that finds a new
/// version can turn the header badge into "App update".
@MainActor
@Observable
final class AppUpdater: NSObject, SPUUpdaterDelegate {
    @ObservationIgnored private var controller: SPUStandardUpdaterController!
    /// The version a check found and that is not installed yet, if any.
    private(set) var availableVersion: String?

    private override init() {
        super.init()
        controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
        controller.startUpdater()
        controller.updater.checkForUpdatesInBackground()
    }

    static func makeIfConfigured() -> AppUpdater? {
        let info = Bundle.main.infoDictionary ?? [:]
        let feed = (info["SUFeedURL"] as? String) ?? ""
        let key = (info["SUPublicEDKey"] as? String) ?? ""
        return feed.isEmpty || key.isEmpty ? nil : AppUpdater()
    }

    var canCheck: Bool { controller.updater.canCheckForUpdates }

    /// Sparkle's own flow: it shows the update, downloads, installs and relaunches.
    func checkForUpdates() { controller.checkForUpdates(nil) }

    // Sparkle calls its delegate on the main thread, hence assumeIsolated.
    nonisolated func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
        let version = item.displayVersionString
        MainActor.assumeIsolated { availableVersion = version }
    }

    nonisolated func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
        MainActor.assumeIsolated { availableVersion = nil }
    }

    /// A skipped version stops being offered, so the badge lets it go too. "Later" keeps it.
    nonisolated func updater(_ updater: SPUUpdater, userDidMake choice: SPUUserUpdateChoice, forUpdate updateItem: SUAppcastItem, state: SPUUserUpdateState) {
        guard choice == .skip else { return }
        MainActor.assumeIsolated { availableVersion = nil }
    }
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
    model.refreshLicense()
    model.refresh()
    model.update = .upToDate
    // SETUP=1 draws the setup window instead of the panel.
    let root: AnyView = ProcessInfo.processInfo.environment["SETUP"] == "1"
        ? AnyView(SetupView(model: model))
        : AnyView(PanelView(model: model, updater: nil))
    let host = NSHostingView(rootView: root.background(Color(nsColor: .windowBackgroundColor)))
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
