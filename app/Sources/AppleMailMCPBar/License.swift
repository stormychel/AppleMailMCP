//
//  License.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import CryptoKit
import Foundation
import Security

/// The Gumroad license (#100). Off in a build with no product id, which is every
/// developer build. A license only ever gates this app: activating it, connecting Claude
/// from setup. The servers never check it, so a lapsed or unreachable check can never
/// take away what Claude already reads.
enum License {
    /// Gumroad's product id, compiled in by build.sh from GUMROAD_PRODUCT_ID.
    static var productID: String {
        (Bundle.main.infoDictionary?["AMMGumroadProductID"] as? String) ?? ""
    }

    /// Where to buy, shown next to the key field.
    static var storeURL: URL? {
        (Bundle.main.infoDictionary?["AMMGumroadURL"] as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) }
    }

    static var isEnforced: Bool { !productID.isEmpty }

    /// Macs one key may be activated on. Each activation counts a use at Gumroad.
    static let maxActivations = 3
    /// How often an active license is checked again, without counting a use.
    static let recheckInterval: TimeInterval = 7 * 24 * 3600
    /// How long a license that cannot be checked (offline, Gumroad down) stays good.
    static let grace: TimeInterval = 30 * 24 * 3600

    enum Status: Equatable, Sendable {
        case notRequired
        case unlicensed
        /// Checked within the grace period.
        case active
        /// Last good check is older than the grace period: nag, but nothing stops.
        case lapsed
        /// Gumroad said no: refunded, charged back, or not a key for this product.
        case revoked(String)

        /// Whether setup may connect Claude. Lapsed still may: being offline for a month
        /// must not lock someone out of their own purchase.
        var permitsSetup: Bool {
            switch self {
            case .notRequired, .active, .lapsed: true
            case .unlicensed, .revoked: false
            }
        }
    }

    /// What Gumroad's /v2/licenses/verify answer means for this app.
    enum Verdict: Equatable, Sendable {
        case valid(uses: Int)
        case rejected(String)
    }

    /// Nil for anything that is not a recognisable Gumroad answer, which the caller must
    /// treat as a failed check, never as a rejection: a proxy page or a truncated body is
    /// no reason to revoke someone's license.
    static func verdict(from data: Data, activating: Bool) -> Verdict? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let success = root["success"] as? Bool
        else { return nil }
        guard success else {
            return .rejected((root["message"] as? String) ?? "Gumroad doesn't know that key.")
        }
        let purchase = root["purchase"] as? [String: Any] ?? [:]
        if purchase["refunded"] as? Bool == true { return .rejected("This purchase was refunded.") }
        if purchase["chargebacked"] as? Bool == true { return .rejected("This purchase was charged back.") }
        if purchase["disputed"] as? Bool == true, purchase["dispute_won"] as? Bool != true {
            return .rejected("This purchase is disputed.")
        }
        let uses = root["uses"] as? Int ?? 0
        // Activating has just counted this Mac, so the limit is on the new total.
        if activating, uses > maxActivations {
            return .rejected("This key is already in use on \(maxActivations) Macs. Write to support to move it.")
        }
        return .valid(uses: uses)
    }

    /// The status from what was stored, at `now`.
    static func status(key: String?, lastVerified: Date?, revokedReason: String?, now: Date = Date(), enforced: Bool = isEnforced) -> Status {
        guard enforced else { return .notRequired }
        guard let key, !key.isEmpty else { return .unlicensed }
        if let revokedReason { return .revoked(revokedReason) }
        guard let lastVerified else { return .unlicensed }
        return now.timeIntervalSince(lastVerified) <= grace ? .active : .lapsed
    }

    static func needsRecheck(lastVerified: Date?, now: Date = Date()) -> Bool {
        guard let lastVerified else { return true }
        return now.timeIntervalSince(lastVerified) > recheckInterval
    }

    /// Asks Gumroad. `activating` holds the key to the activation limit; `counting` adds a
    /// use, which an activation does unless this Mac already sent one for the key.
    static func verify(
        key: String,
        activating: Bool,
        counting: Bool? = nil,
        fetch: (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) }
    ) async throws -> Verdict {
        var request = URLRequest(url: URL(string: "https://api.gumroad.com/v2/licenses/verify")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(formBody([
            ("product_id", productID),
            ("license_key", key.trimmingCharacters(in: .whitespacesAndNewlines)),
            ("increment_uses_count", (counting ?? activating) ? "true" : "false"),
        ]).utf8)
        let (data, response) = try await fetch(request)
        // Gumroad answers with 200, or 404 and a JSON body for an unknown key. Anything else
        // (rate limiting, an outage, a captive portal) is a failed check, not an answer.
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 || http.statusCode == 404,
              let verdict = verdict(from: data, activating: activating)
        else { throw URLError(.badServerResponse) }
        return verdict
    }

    /// An x-www-form-urlencoded body with everything but unreserved characters escaped:
    /// a product id is base64, so it can hold "+", "/" and "=", none of which may pass raw.
    static func formBody(_ fields: [(String, String)]) -> String {
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return fields.map { name, value in
            "\(name)=\(value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? "")"
        }.joined(separator: "&")
    }

    /// A key's fingerprint, kept in defaults to recognise a key already counted on this Mac
    /// without storing the key itself outside the keychain.
    static func fingerprint(_ key: String) -> String {
        SHA256.hash(data: Data(key.trimmingCharacters(in: .whitespacesAndNewlines).utf8))
            .map { String(format: "%02x", $0) }.joined()
    }
}

/// The license key, in the login keychain rather than defaults.
enum LicenseKeychain {
    private static let service = "com.stormychel.applemailmcp.license"
    private static let account = "gumroad"

    static func read() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Updated in place, and added only when there is none, so a failure never leaves this
    /// Mac without the key it had.
    static func write(_ key: String) throws {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        var status = SecItemUpdate(base as CFDictionary, [kSecValueData as String: Data(key.utf8)] as CFDictionary)
        if status == errSecItemNotFound {
            var item = base
            item[kSecValueData as String] = Data(key.utf8)
            item[kSecAttrLabel as String] = "AppleMailMCP license"
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey: "Couldn't save the key in the keychain (\(status))."])
        }
    }

    static func delete() {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ] as CFDictionary)
    }
}
