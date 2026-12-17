//
//  Catalog.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import Foundation

/// The stdio servers a deploy publishes, by the script each one runs.
enum ServerKind: String, CaseIterable, Identifiable, Sendable {
    case mail, calendar, messages, reminders, notes, beeper

    var id: String { rawValue }

    var title: String {
        switch self {
        case .mail: "Mail"
        case .calendar: "Calendar"
        case .messages: "Messages"
        case .reminders: "Reminders"
        case .notes: "Notes"
        case .beeper: "Beeper"
        }
    }

    var symbol: String {
        switch self {
        case .mail: "envelope.fill"
        case .calendar: "calendar"
        case .messages: "message.fill"
        case .reminders: "checklist"
        case .notes: "note.text"
        case .beeper: "bubble.left.and.bubble.right.fill"
        }
    }

    /// The script path inside a release, matched against the end of a process's command line.
    var script: String {
        switch self {
        case .mail: "src/server.ts"
        case .calendar: "src/calendar-server.ts"
        case .messages: "src/messages-server.ts"
        case .reminders: "src/reminders-server.ts"
        case .notes: "src/notes-server.ts"
        case .beeper: "src/beeper-server.ts"
        }
    }

    /// The name each server is registered under, the one deploy.sh --register prints.
    var registrationName: String { "apple\(rawValue)" }
}

/// How much a switch widens what a model can do, which decides how loudly the panel says so.
enum Risk: Sendable {
    case reversible
    case outgoing
    case irreversible
    case behaviour

    var tag: String? {
        switch self {
        case .reversible, .behaviour: nil
        case .outgoing: "Outgoing"
        case .irreversible: "No undo"
        }
    }
}

/// One switch in ~/.config/applemail/config.json, under the name of its env var (#80).
struct SwitchDef: Identifiable, Sendable {
    let name: String
    let server: ServerKind
    let title: String
    let detail: String
    let risk: Risk

    var id: String { name }

    static let all: [SwitchDef] = [
        SwitchDef(
            name: "APPLEMAIL_ENABLE_WRITE", server: .mail, title: "Change mail",
            detail: "Flag, mark read or junk, move, move to Trash", risk: .reversible
        ),
        SwitchDef(
            name: "APPLEMAIL_ENABLE_COMPOSE", server: .mail, title: "Compose drafts",
            detail: "Opens a filled-in window; you press Send", risk: .outgoing
        ),
        SwitchDef(
            name: "APPLEMAIL_LAUNCH", server: .mail, title: "Launch Mail if closed",
            detail: "Otherwise calls are refused while Mail is closed", risk: .behaviour
        ),
        SwitchDef(
            name: "APPLECAL_ENABLE_WRITE", server: .calendar, title: "Create events",
            detail: "Adds events; never changes existing ones", risk: .reversible
        ),
        SwitchDef(
            name: "APPLECAL_ENABLE_DELETE", server: .calendar, title: "Delete events",
            detail: "Syncs to every device; Calendar has no trash", risk: .irreversible
        ),
        SwitchDef(
            name: "APPLEREM_ENABLE_WRITE", server: .reminders, title: "Create reminders",
            detail: "Adds reminders to iCloud lists", risk: .reversible
        ),
    ]
}

/// Where everything this app looks at lives. Fixed paths, the same ones deploy.sh and the servers use.
enum Paths {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let config = home.appending(path: ".config/applemail/config.json")
    static let deployRoot = home.appending(path: ".local/share/applemail")
    static let current = deployRoot.appending(path: "current")
    static let releases = deployRoot.appending(path: "releases")
    /// A link to the bundled Node, apart from `current`, so a registration naming it keeps
    /// working whichever source `current` points at (deploy.sh releases carry no Node).
    static let node = deployRoot.appending(path: "node")
    static let deployLock = deployRoot.appending(path: ".deploy.lock")
    static let health = deployRoot.appending(path: "health")
    /// The servers shipped inside this app (#98); nil in a build made without them.
    static let bundledServer: URL? = Bundle.main.resourceURL
        .map { $0.appending(path: "server") }
        .flatMap { FileManager.default.fileExists(atPath: $0.appending(path: "release.json").path) ? $0 : nil }
    static let defaultRepo = home.appending(path: "Source/AppleMailMCP")
    static let deleteHelper = current.appending(path: "helpers/calendar-delete/build/applecal-delete")
    static let claudeCode = home.appending(path: ".claude.json")
    static let claudeDesktop = home.appending(path: "Library/Application Support/Claude/claude_desktop_config.json")
}
