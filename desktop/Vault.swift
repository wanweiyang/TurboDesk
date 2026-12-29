import Foundation
import Security

protocol KeyStore {
    func load(_ name: String) throws -> String?
    func save(_ key: String, for name: String) throws
    func delete(_ name: String) throws
}

struct Vault: KeyStore {
    let service: String
    init(service: String = "com.taku.TurboDesk.provider") { self.service = service }

    struct Failure: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "钥匙串操作未完成（\(status)），请检查登录钥匙串是否已解锁。" }
    }
    private func query(_ name: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: name]
    }
    private func check(_ status: OSStatus) throws {
        if status != errSecSuccess { throw Failure(status: status) }
    }
    func load(_ name: String) throws -> String? {
        var lookup = query(name)
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = item as? Data, let key = String(data: data, encoding: .utf8) else {
            throw Failure(status: errSecDecode)
        }
        return key
    }
    func save(_ key: String, for name: String) throws {
        let base = query(name)
        let value = [kSecValueData as String: Data(key.utf8)]
        let status = SecItemUpdate(base as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            var entry = base
            entry[kSecValueData as String] = Data(key.utf8)
            entry[kSecAttrLabel as String] = "TurboDesk · \(name)"
            try check(SecItemAdd(entry as CFDictionary, nil))
        } else { try check(status) }
    }
    func delete(_ name: String) throws {
        let status = SecItemDelete(query(name) as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }
}
