import CryptoKit
import Foundation
import Security
import YorozuWire

enum PreviewKeychain {
    private static let service = "to.yumi.yorozu.v2.push-preview"
    private static let account = "host"
    private static let pqAccount = "pq1"

    private static func query(_ account: String) -> [String: Any]? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "YorozuNotificationKeychainAccessGroup") as? String else { return nil }
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                kSecAttrAccount as String: account, kSecAttrAccessGroup as String: group]
    }

    @discardableResult
    private static func write(_ data: Data, account: String) -> Bool {
        guard let query = query(account) else { return false }
        let values: [String: Any] = [kSecValueData as String: data,
                                     kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound { return SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil) == errSecSuccess }
        return status == errSecSuccess
    }

    private static func read(_ account: String) -> Data? {
        guard var query = query(account) else { return nil }
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
        return item as? Data
    }

    static func save(_ key: SymmetricKey) {
        write(key.withUnsafeBytes { Data($0) }, account: account)
    }

    static func load() -> SymmetricKey? {
        guard let data = read(account), data.count == 32 else { return nil }
        return SymmetricKey(data: data)
    }

    static func rotatePQ(to key: Data) -> Bool {
        let old = read(pqAccount).flatMap { try? JSONDecoder().decode(PushPreview.PQKeys.self, from: $0) }
        guard let data = try? JSONEncoder().encode(PushPreview.PQKeys.rotated(old, to: key, at: Date())) else { return false }
        return write(data, account: pqAccount)
    }

    static func keys(at now: Date) -> [SymmetricKey] {
        let pq = read(pqAccount).flatMap { try? JSONDecoder().decode(PushPreview.PQKeys.self, from: $0) }
        return (pq?.keys(at: now) ?? []) + (load().map { [$0] } ?? [])
    }

    static func clear() {
        for account in [account, pqAccount] {
            guard let query = query(account) else { return }
            SecItemDelete(query as CFDictionary)
        }
    }
}
