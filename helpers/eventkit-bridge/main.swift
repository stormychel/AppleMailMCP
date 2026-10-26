//
//  main.swift
//  AppleMailMCP
//
//  One JSON request on stdin, one JSON result on stdout. The gateway is the
//  only caller. allow is the calendar or list allowlist: an empty array means
//  every calendar, and a missing array is refused.
//
//  Build: helpers/eventkit-bridge/build.sh
//

import EventKit
import Foundation

struct Request: Decodable {
    var op: String
    var allow: [String]?
    var title: String?
    var start: String?
    var end: String?
    var timeZone: String?
    var allDay: Bool?
    var calendar: String?
    var location: String?
    var notes: String?
    var alarms: [Int]?
    var id: String?
    var span: String?
    var occurrence: String?
    var list: String?
    var due: String?
    var dueDateOnly: Bool?
    var clearDue: Bool?
    var priority: Int?
    var completed: Bool?
    var aliases: [String]?
    var entity: String?
}

struct BridgeError: Error {
    var code: String
    var message: String
    var extra: [String: Any] = [:]
}

final class Done: @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false

    func mark() {
        lock.lock()
        finished = true
        lock.unlock()
        CFRunLoopStop(CFRunLoopGetMain())
    }

    func wait() {
        lock.lock()
        let already = finished
        lock.unlock()
        if already { return }
        while true {
            lock.lock()
            let stop = finished
            lock.unlock()
            if stop { return }
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        }
    }
}

func emit(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else {
        let fallback = #"{"ok":false,"error":"failed","message":"Could not encode the EventKit result."}"#
        FileHandle.standardOutput.write(Data(fallback.utf8))
        return
    }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
    try? FileHandle.standardOutput.synchronize()
}

func fail(_ code: String, _ message: String, _ extra: [String: Any] = [:]) -> [String: Any] {
    var payload: [String: Any] = ["ok": false, "error": code, "message": String(message.prefix(1500))]
    for (key, value) in extra { payload[key] = value }
    return payload
}

func succeed(_ id: String, _ summary: String, _ extra: [String: Any] = [:]) -> [String: Any] {
    var payload: [String: Any] = ["ok": true, "id": id, "summary": summary.isEmpty ? "(untitled)" : summary]
    for (key, value) in extra { payload[key] = value }
    return payload
}

/// EKCalendarItem.title is a String on older SDKs and a String? on newer ones.
/// A non-optional String is passed through; an optional one becomes "".
/// succeed() maps that empty string to "(untitled)".
func plainTitle(_ title: String?) -> String {
    title ?? ""
}

func tccMessage(_ entity: EKEntityType) -> String {
    let pane = entity == .event ? "Calendars" : "Reminders"
    return """
    \(pane) access was denied by macOS privacy (TCC). Open System Settings → Privacy & Security → \(pane) \
    and allow Full Access for grokbot-eventkit. If the prompt named node instead, allow Full Access for the \
    node binary that runs the gateway (/opt/homebrew/bin/node). Write-only access is not enough. Rebuilding \
    the helper changes its code signature, and macOS asks again.
    """
}

func zone(_ name: String?) -> TimeZone {
    if let name, let found = TimeZone(identifier: name) { return found }
    return .current
}

func parseInstant(_ value: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: value) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: value)
}

func parseDay(_ value: String, _ timeZone: TimeZone) -> Date? {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.date(from: value)
}

func isDay(_ value: String) -> Bool {
    value.count == 10 && !value.contains("T")
}

func parseWhen(_ value: String, _ timeZone: TimeZone) -> Date? {
    if isDay(value) { return parseDay(value, timeZone) }
    return parseInstant(value)
}

func kind(_ entity: EKEntityType) -> String {
    entity == .event ? "calendar" : "reminder list"
}

func permitted(_ calendar: EKCalendar, _ allow: [String]) -> Bool {
    if allow.isEmpty { return true }
    let title = displayTitle(calendar.title)
    for entry in allow {
        let needle = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        if needle.isEmpty { continue }
        if title.compare(needle, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame { return true }
        if calendar.calendarIdentifier.compare(needle, options: [.caseInsensitive]) == .orderedSame { return true }
    }
    return false
}

func sameText(_ left: String, _ right: String) -> Bool {
    left.compare(right, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
}

func kvcString(_ object: NSObject, _ key: String) -> String? {
    guard object.responds(to: NSSelectorFromString(key)) else { return nil }
    guard let value = object.value(forKey: key) as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

func displayTitle(_ title: String?) -> String {
    let trimmed = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "(untitled)" : trimmed
}

func sourceLabel(_ calendar: EKCalendar) -> String {
    guard let source = calendar.source else { return "" }
    let title = plainTitle(source.title).trimmingCharacters(in: .whitespacesAndNewlines)
    if source.sourceType == .local { return title.isEmpty ? "On My Mac" : title }
    if source.sourceType == .calDAV { return title.isEmpty ? "CalDAV" : title }
    if source.sourceType == .exchange { return title.isEmpty ? "Exchange" : title }
    if source.sourceType == .subscribed { return title.isEmpty ? "Subscribed" : title }
    return title
}

func calendarIds(_ calendar: EKCalendar) -> [String] {
    var ids = [calendar.calendarIdentifier]
    if let uuid = kvcString(calendar, "uuid") { ids.append(uuid) }
    return ids
}

func needles(_ first: String, _ aliases: [String]?) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in [first] + (aliases ?? []) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = trimmed.lowercased()
        if trimmed.isEmpty || seen.contains(key) { continue }
        seen.insert(key)
        out.append(trimmed)
    }
    return out
}

func writableChoices(_ store: EKEventStore, _ entity: EKEntityType) -> [[String: Any]] {
    store.calendars(for: entity).filter(\.allowsContentModifications).map { calendar in
        [
            "title": displayTitle(calendar.title),
            "id": calendar.calendarIdentifier,
            "source": sourceLabel(calendar),
        ]
    }
}

func onAllowlist(_ value: String, _ allow: [String]) -> Bool {
    allow.contains { sameText($0, value) }
}

/// The calendar is allowed when its EventKit id or title is on the list, or
/// when the caller named an allowlisted read-tool id that resolved to it.
func accepted(_ calendar: EKCalendar, _ requested: String, _ allow: [String]) -> Bool {
    if allow.isEmpty { return true }
    if onAllowlist(displayTitle(calendar.title), allow) { return true }
    if calendarIds(calendar).contains(where: { onAllowlist($0, allow) }) { return true }
    if onAllowlist(requested, allow) { return true }
    return false
}

func deniedMessage(_ calendar: EKCalendar, _ entity: EKEntityType, _ allow: [String], _ isDefault: Bool) -> String {
    let name = displayTitle(calendar.title)
    let id = calendar.calendarIdentifier
    let listed = allow
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
        .joined(separator: ", ")
    let what = kind(entity)
    if isDefault {
        return "The default \(what) \"\(name)\" (id \(id)) is not on the write allowlist (\(listed)). Name a \(what) that is allowed."
    }
    return "\(name) is not on the write allowlist (\(listed))."
}

func sameIdentity(_ item: EKCalendarItem, _ id: String) -> Bool {
    let needle = id.trimmingCharacters(in: .whitespacesAndNewlines)
    if needle.isEmpty { return false }
    if item.calendarItemIdentifier.compare(needle, options: [.caseInsensitive]) == .orderedSame { return true }
    if item.calendarItemExternalIdentifier.compare(needle, options: [.caseInsensitive]) == .orderedSame { return true }
    if let uuid = kvcString(item, "uuid"), sameText(uuid, needle) { return true }
    if let event = item as? EKEvent, let value = event.eventIdentifier,
       value.compare(needle, options: [.caseInsensitive]) == .orderedSame {
        return true
    }
    return false
}

func savedEventId(_ event: EKEvent) throws -> String {
    if let identifier = event.eventIdentifier, !identifier.isEmpty { return identifier }
    if !event.calendarItemIdentifier.isEmpty { return event.calendarItemIdentifier }
    throw BridgeError(code: "failed", message: "EventKit saved the event but did not return an id.")
}

func requireAllow(_ request: Request) throws -> [String] {
    guard let allow = request.allow else {
        throw BridgeError(code: "not_allowlisted", message: "Write refused because no allowlist was sent with the request.")
    }
    return allow
}

@MainActor
func authorize(_ store: EKEventStore, _ entity: EKEntityType) async throws {
    let status = EKEventStore.authorizationStatus(for: entity)
    if status == .fullAccess { return }
    if status == .notDetermined {
        let granted: Bool
        if entity == .event {
            granted = try await store.requestFullAccessToEvents()
        } else {
            granted = try await store.requestFullAccessToReminders()
        }
        if granted && EKEventStore.authorizationStatus(for: entity) == .fullAccess { return }
        throw BridgeError(code: "tcc_denied", message: tccMessage(entity))
    }
    throw BridgeError(code: "tcc_denied", message: tccMessage(entity))
}

func missExtra(_ store: EKEventStore, _ entity: EKEntityType, _ miss: String) -> [String: Any] {
    ["miss": miss, "choices": writableChoices(store, entity)]
}

func pickCalendar(_ matches: [EKCalendar], _ store: EKEventStore, _ entity: EKEntityType, _ requested: String, _ allow: [String], _ needle: String) throws -> EKCalendar {
    let writable = matches.filter(\.allowsContentModifications)
    if writable.count > 1 {
        throw BridgeError(
            code: "not_found",
            message: "More than one \(kind(entity)) is named \"\(needle)\".",
            extra: missExtra(store, entity, "ambiguous")
        )
    }
    guard let chosen = writable.first ?? matches.first else {
        throw BridgeError(
            code: "not_found",
            message: "No \(kind(entity)) matches \"\(needle)\".",
            extra: missExtra(store, entity, "none")
        )
    }
    if !chosen.allowsContentModifications {
        throw BridgeError(code: "read_only", message: "\(displayTitle(chosen.title)) is read-only.")
    }
    if !accepted(chosen, requested, allow) {
        throw BridgeError(code: "not_allowlisted", message: deniedMessage(chosen, entity, allow, false))
    }
    return chosen
}

func calendarsMatching(_ all: [EKCalendar], _ needle: String) -> (ids: [EKCalendar], titles: [EKCalendar]) {
    let ids = all.filter { calendar in calendarIds(calendar).contains { sameText($0, needle) } }
    let titles = all.filter { sameText(displayTitle($0.title), needle) }
    return (ids, titles)
}

func resolveNamed(_ store: EKEventStore, _ entity: EKEntityType, _ name: String, _ allow: [String], _ aliases: [String]? = nil) throws -> EKCalendar {
    let requested = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let all = store.calendars(for: entity)
    // The caller's own string wins. Aliases (the list name, or another id from
    // the read database) are only used when that string is not an EventKit id
    // or a unique title. That keeps a local list from being renamed onto an
    // iCloud list that happens to share its name.
    for needle in needles(requested, nil) {
        let found = calendarsMatching(all, needle)
        if !found.ids.isEmpty { return try pickCalendar(found.ids, store, entity, requested, allow, needle) }
        if !found.titles.isEmpty { return try pickCalendar(found.titles, store, entity, requested, allow, needle) }
    }
    for needle in needles("", aliases) {
        let found = calendarsMatching(all, needle)
        if !found.ids.isEmpty { return try pickCalendar(found.ids, store, entity, requested, allow, requested) }
        if found.titles.count == 1 { return try pickCalendar(found.titles, store, entity, requested, allow, requested) }
        if found.titles.count > 1 {
            throw BridgeError(
                code: "not_found",
                message: "More than one \(kind(entity)) is named \"\(needle)\".",
                extra: missExtra(store, entity, "ambiguous")
            )
        }
    }
    throw BridgeError(
        code: "not_found",
        message: "No \(kind(entity)) matches \"\(requested)\".",
        extra: missExtra(store, entity, "none")
    )
}

func resolveTarget(_ store: EKEventStore, _ entity: EKEntityType, _ name: String?, _ allow: [String], _ aliases: [String]? = nil) throws -> EKCalendar {
    if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return try resolveNamed(store, entity, name, allow, aliases)
    }
    let calendar: EKCalendar?
    if entity == .event {
        calendar = store.defaultCalendarForNewEvents
    } else {
        calendar = store.defaultCalendarForNewReminders()
    }
    guard let calendar else {
        let app = entity == .event ? "Calendar" : "Reminders"
        throw BridgeError(code: "invalid", message: "There is no default \(kind(entity)). Set one in the \(app) app.")
    }
    if !calendar.allowsContentModifications {
        throw BridgeError(code: "read_only", message: "\(displayTitle(calendar.title)) is read-only.")
    }
    if !accepted(calendar, "", allow) {
        throw BridgeError(code: "not_allowlisted", message: deniedMessage(calendar, entity, allow, true))
    }
    return calendar
}

func searchEvents(_ store: EKEventStore, _ ids: [String], _ center: Date, _ radius: TimeInterval) -> EKEvent? {
    let predicate = store.predicateForEvents(
        withStart: center.addingTimeInterval(-radius),
        end: center.addingTimeInterval(radius),
        calendars: nil
    )
    let hits = store.events(matching: predicate).filter { event in ids.contains { sameIdentity(event, $0) } }
    return hits.min { abs($0.startDate.timeIntervalSince(center)) < abs($1.startDate.timeIntervalSince(center)) }
}

func directEvent(_ store: EKEventStore, _ ids: [String]) -> EKEvent? {
    for id in ids {
        if let event = store.event(withIdentifier: id) { return event }
        if let event = store.calendarItem(withIdentifier: id) as? EKEvent { return event }
    }
    return nil
}

func findEvent(_ store: EKEventStore, _ id: String, _ aliases: [String]?, _ occurrence: String?, _ timeZone: TimeZone) throws -> EKEvent {
    let ids = needles(id, aliases)
    let hint = occurrence.flatMap { parseWhen($0, timeZone) }
    if let hint {
        if let match = searchEvents(store, ids, hint, 36 * 3600) { return match }
        if let match = searchEvents(store, ids, hint, 366 * 24 * 3600) { return match }
        throw BridgeError(code: "not_found", message: "No event with that id near the given occurrence.")
    }
    if let direct = directEvent(store, ids) { return direct }
    let now = Date()
    let year = 366.0 * 24 * 3600
    if let match = searchEvents(store, ids, now, year) { return match }
    if let match = searchEvents(store, ids, now, year * 10) { return match }
    throw BridgeError(code: "not_found", message: "No event with that id. Use the id from cal.get_event or cal.search_events.")
}

func findReminder(_ store: EKEventStore, _ id: String, _ aliases: [String]?) async throws -> EKReminder {
    let ids = needles(id, aliases)
    for needle in ids {
        if let item = store.calendarItem(withIdentifier: needle) as? EKReminder { return item }
    }
    let predicate = store.predicateForReminders(in: nil)
    let found: EKReminder? = await withCheckedContinuation { continuation in
        store.fetchReminders(matching: predicate) { reminders in
            let match = reminders?.first { reminder in ids.contains { sameIdentity(reminder, $0) } }
            continuation.resume(returning: match)
        }
    }
    guard let found else {
        throw BridgeError(code: "not_found", message: "No reminder with that id. Use the id from reminders.get_reminder or reminders.search_reminders.")
    }
    return found
}

func mapKitError(_ error: Error) -> BridgeError {
    let ns = error as NSError
    if ns.domain == EKErrorDomain, let code = EKError.Code(rawValue: ns.code) {
        switch code {
        case .calendarReadOnly:
            return BridgeError(code: "read_only", message: "That calendar or list is read-only, so EventKit refused the change.")
        case .datesInverted, .noStartDate, .noEndDate:
            return BridgeError(code: "invalid", message: "EventKit rejected the dates. The end has to be after the start.")
        default:
            break
        }
    }
    let text = ns.localizedDescription
    let lower = text.lowercased()
    if lower.contains("denied") || lower.contains("not authorized") || lower.contains("privacy") || lower.contains("tcc") {
        return BridgeError(code: "tcc_denied", message: text)
    }
    if lower.contains("read-only") || lower.contains("read only") || lower.contains("immutable") {
        return BridgeError(code: "read_only", message: "That calendar or list is read-only, so EventKit refused the change.")
    }
    return BridgeError(code: "failed", message: "EventKit error: \(text)")
}

func applyDates(_ event: EKEvent, _ request: Request) throws {
    let timeZone = zone(request.timeZone)
    if let name = request.timeZone {
        guard let found = TimeZone(identifier: name) else {
            throw BridgeError(code: "invalid", message: "Unknown time zone \(name).")
        }
        event.timeZone = found
    }
    if let allDay = request.allDay {
        event.isAllDay = allDay
    }
    if let start = request.start {
        let date = (request.allDay == true || isDay(start)) ? parseDay(start, timeZone) : parseInstant(start)
        guard let date else { throw BridgeError(code: "invalid", message: "Could not read the start.") }
        event.startDate = date
    }
    if let end = request.end {
        let date = (request.allDay == true || isDay(end)) ? parseDay(end, timeZone) : parseInstant(end)
        guard let date else { throw BridgeError(code: "invalid", message: "Could not read the end.") }
        event.endDate = date
    }
    if event.endDate <= event.startDate {
        throw BridgeError(code: "invalid", message: "The end must be after the start.")
    }
}

func applyAlarms(_ event: EKEvent, _ minutes: [Int]) throws {
    var alarms: [EKAlarm] = []
    for minute in minutes {
        if minute < 0 || minute > 28 * 24 * 60 {
            throw BridgeError(code: "invalid", message: "An alarm is outside the allowed range.")
        }
        alarms.append(EKAlarm(relativeOffset: -TimeInterval(minute * 60)))
    }
    event.alarms = alarms
}

func eventSpan(_ raw: String?, _ required: Bool) throws -> EKSpan {
    switch raw {
    case "future":
        return .futureEvents
    case "this":
        return .thisEvent
    case nil:
        if required { throw BridgeError(code: "invalid", message: "span must be this or future.") }
        return .thisEvent
    default:
        throw BridgeError(code: "invalid", message: "span must be this or future.")
    }
}

func checkCurrent(_ calendar: EKCalendar?, _ allow: [String], _ entity: EKEntityType) throws {
    guard let calendar else {
        throw BridgeError(code: "invalid", message: "That item has no \(kind(entity)).")
    }
    if !permitted(calendar, allow) {
        throw BridgeError(code: "not_allowlisted", message: "\(displayTitle(calendar.title)) is not on the write allowlist.")
    }
    if !calendar.allowsContentModifications {
        throw BridgeError(code: "read_only", message: "\(displayTitle(calendar.title)) is read-only.")
    }
}

func saveEvent(_ store: EKEventStore, _ event: EKEvent, _ span: EKSpan, _ alarms: [Int]?) throws {
    if let alarms, !alarms.isEmpty {
        try applyAlarms(event, alarms)
    }
    do {
        try store.save(event, span: span, commit: true)
    } catch {
        throw mapKitError(error)
    }
    // A calendar's default alert is applied when an event is saved with no
    // alarms. An explicit empty array means none, so clear that alert and
    // save a second time.
    if let alarms, alarms.isEmpty {
        event.alarms = []
        do {
            try store.save(event, span: span, commit: true)
        } catch {
            throw mapKitError(error)
        }
    }
}

@MainActor
func createEvent(_ store: EKEventStore, _ request: Request) throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let title = request.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
        throw BridgeError(code: "invalid", message: "create_event needs a title.")
    }
    let event = EKEvent(eventStore: store)
    event.title = title
    event.calendar = try resolveTarget(store, .event, request.calendar, allow, request.aliases)
    try applyDates(event, request)
    if let location = request.location { event.location = location.isEmpty ? nil : location }
    if let notes = request.notes { event.notes = notes.isEmpty ? nil : notes }
    try saveEvent(store, event, .thisEvent, request.alarms)
    let id = try savedEventId(event)
    return succeed(id, plainTitle(event.title), ["calendar": event.calendar?.title ?? ""])
}

@MainActor
func updateEvent(_ store: EKEventStore, _ request: Request) throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let id = request.id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw BridgeError(code: "invalid", message: "update_event needs an id.")
    }
    let event = try findEvent(store, id, request.aliases, request.occurrence, zone(request.timeZone))
    try checkCurrent(event.calendar, allow, .event)
    if let calendar = request.calendar {
        event.calendar = try resolveNamed(store, .event, calendar, allow, request.aliases)
    }
    if let title = request.title {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { throw BridgeError(code: "invalid", message: "title is empty.") }
        event.title = trimmed
    }
    if request.start != nil || request.end != nil || request.allDay != nil || request.timeZone != nil {
        try applyDates(event, request)
    }
    if let location = request.location { event.location = location.isEmpty ? nil : location }
    if let notes = request.notes { event.notes = notes.isEmpty ? nil : notes }
    let span = try eventSpan(request.span, false)
    try saveEvent(store, event, span, request.alarms)
    let saved = try savedEventId(event)
    return succeed(saved, plainTitle(event.title), ["calendar": event.calendar?.title ?? ""])
}

@MainActor
func deleteEvent(_ store: EKEventStore, _ request: Request) throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let id = request.id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw BridgeError(code: "invalid", message: "delete_event needs an id.")
    }
    let event = try findEvent(store, id, request.aliases, request.occurrence, zone(request.timeZone))
    try checkCurrent(event.calendar, allow, .event)
    let title = plainTitle(event.title)
    let span = try eventSpan(request.span, true)
    do {
        try store.remove(event, span: span, commit: true)
    } catch {
        throw mapKitError(error)
    }
    return succeed(id, title, ["calendar": event.calendar?.title ?? ""])
}

func applyDue(_ reminder: EKReminder, _ request: Request) throws {
    if request.clearDue == true {
        reminder.dueDateComponents = nil
        return
    }
    guard let due = request.due else { return }
    var calendar = Calendar(identifier: .gregorian)
    let timeZone = zone(request.timeZone)
    calendar.timeZone = timeZone
    if request.dueDateOnly == true {
        guard let date = parseDay(due, timeZone) else {
            throw BridgeError(code: "invalid", message: "Could not read the due date.")
        }
        reminder.dueDateComponents = calendar.dateComponents([.year, .month, .day, .timeZone], from: date)
        return
    }
    guard let date = parseInstant(due) else {
        throw BridgeError(code: "invalid", message: "Could not read the due date.")
    }
    reminder.dueDateComponents = calendar.dateComponents([.year, .month, .day, .hour, .minute, .timeZone], from: date)
}

@MainActor
func createReminder(_ store: EKEventStore, _ request: Request) throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let title = request.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
        throw BridgeError(code: "invalid", message: "create_reminder needs a title.")
    }
    let reminder = EKReminder(eventStore: store)
    reminder.title = title
    reminder.calendar = try resolveTarget(store, .reminder, request.list, allow, request.aliases)
    if let notes = request.notes { reminder.notes = notes.isEmpty ? nil : notes }
    if let priority = request.priority {
        if priority < 0 || priority > 9 { throw BridgeError(code: "invalid", message: "priority must be from 0 to 9.") }
        reminder.priority = priority
    }
    try applyDue(reminder, request)
    do {
        try store.save(reminder, commit: true)
    } catch {
        throw mapKitError(error)
    }
    let id = reminder.calendarItemIdentifier
    if id.isEmpty {
        throw BridgeError(code: "failed", message: "EventKit saved the reminder but did not return an id.")
    }
    return succeed(id, plainTitle(reminder.title), ["list": reminder.calendar?.title ?? ""])
}

@MainActor
func updateReminder(_ store: EKEventStore, _ request: Request) async throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let id = request.id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw BridgeError(code: "invalid", message: "update_reminder needs an id.")
    }
    let reminder = try await findReminder(store, id, request.aliases)
    try checkCurrent(reminder.calendar, allow, .reminder)
    let wasCompleted = reminder.isCompleted
    let wasWhen = reminder.completionDate
    if let list = request.list {
        reminder.calendar = try resolveNamed(store, .reminder, list, allow, request.aliases)
    }
    if let title = request.title {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { throw BridgeError(code: "invalid", message: "title is empty.") }
        reminder.title = trimmed
    }
    if let notes = request.notes { reminder.notes = notes.isEmpty ? nil : notes }
    if let priority = request.priority {
        if priority < 0 || priority > 9 { throw BridgeError(code: "invalid", message: "priority must be from 0 to 9.") }
        reminder.priority = priority
    }
    try applyDue(reminder, request)
    if let completed = request.completed {
        reminder.isCompleted = completed
        reminder.completionDate = completed ? (wasWhen ?? Date()) : nil
    } else {
        // Editing notes or the due date must not reopen a completed reminder.
        // Re-assign after the other fields, because EventKit can clear
        // completion while those fields are saved.
        reminder.isCompleted = wasCompleted
        reminder.completionDate = wasCompleted ? wasWhen : nil
    }
    do {
        try store.save(reminder, commit: true)
    } catch {
        throw mapKitError(error)
    }
    let saved = reminder.calendarItemIdentifier
    if saved.isEmpty {
        throw BridgeError(code: "failed", message: "EventKit saved the reminder but did not return an id.")
    }
    return succeed(saved, plainTitle(reminder.title), ["list": reminder.calendar?.title ?? "", "completed": reminder.isCompleted])
}

@MainActor
func deleteReminder(_ store: EKEventStore, _ request: Request) async throws -> [String: Any] {
    let allow = try requireAllow(request)
    guard let id = request.id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw BridgeError(code: "invalid", message: "delete_reminder needs an id.")
    }
    let reminder = try await findReminder(store, id, request.aliases)
    try checkCurrent(reminder.calendar, allow, .reminder)
    let title = plainTitle(reminder.title)
    let list = reminder.calendar?.title ?? ""
    do {
        try store.remove(reminder, commit: true)
    } catch {
        throw mapKitError(error)
    }
    return succeed(id, title, ["list": list])
}

@MainActor
func perform(_ store: EKEventStore, _ request: Request) async -> [String: Any] {
    do {
        switch request.op {
        case "create_event":
            try await authorize(store, .event)
            return try createEvent(store, request)
        case "update_event":
            try await authorize(store, .event)
            return try updateEvent(store, request)
        case "delete_event":
            try await authorize(store, .event)
            return try deleteEvent(store, request)
        case "create_reminder":
            try await authorize(store, .reminder)
            return try createReminder(store, request)
        case "update_reminder":
            try await authorize(store, .reminder)
            return try await updateReminder(store, request)
        case "delete_reminder":
            try await authorize(store, .reminder)
            return try await deleteReminder(store, request)
        case "defaults":
            let entity: EKEntityType
            if request.entity == "reminder" {
                entity = .reminder
            } else if request.entity == "event" {
                entity = .event
            } else {
                return fail("invalid", "defaults needs an entity of event or reminder.")
            }
            try await authorize(store, entity)
            let calendar = entity == .event ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders()
            guard let calendar else {
                let app = entity == .event ? "Calendar" : "Reminders"
                return fail("not_found", "There is no default \(kind(entity)). Set one in the \(app) app.")
            }
            let title = displayTitle(calendar.title)
            let key = entity == .event ? "calendar" : "list"
            return succeed(calendar.calendarIdentifier, title, [key: title, "source": sourceLabel(calendar)])
        default:
            return fail("invalid", "Unknown EventKit operation.")
        }
    } catch let error as BridgeError {
        if error.code == "tcc_denied" {
            let entity: EKEntityType = request.op.contains("reminder") ? .reminder : .event
            let message = error.message.isEmpty ? tccMessage(entity) : error.message
            return fail("tcc_denied", message)
        }
        return fail(error.code, error.message, error.extra)
    } catch {
        let mapped = mapKitError(error)
        return fail(mapped.code, mapped.message)
    }
}

@MainActor
func run(_ raw: Data) async -> [String: Any] {
    if raw.isEmpty { return fail("invalid", "EventKit helper got an empty request.") }
    let decoder = JSONDecoder()
    let request: Request
    do {
        request = try decoder.decode(Request.self, from: raw)
    } catch {
        return fail("invalid", "EventKit helper could not read the request.")
    }
    let store = EKEventStore()
    return await perform(store, request)
}

let input = FileHandle.standardInput.readDataToEndOfFile()
let done = Done()
Task { @MainActor in
    let payload = await run(input)
    emit(payload)
    done.mark()
}
done.wait()
exit(0)
