import Foundation

@main struct VaultTests {
    static func main() throws {
        let service = "com.taku.TurboDesk.tests." + UUID().uuidString
        let vault = Vault(service: service)
        defer { try? vault.delete("crs"); try? vault.delete("ohmytoken") }
        try vault.save("sample-1", for: "crs")
        try vault.save("sample-2", for: "ohmytoken")
        try vault.save("updated", for: "crs")
        let reopened = Vault(service: service)
        let first = try reopened.load("crs")
        let second = try reopened.load("ohmytoken")
        precondition(first == "updated" && second == "sample-2")
        try reopened.delete("crs")
        let removed = try reopened.load("crs")
        precondition(removed == nil)
        print("Isolated Keychain create, update, read and delete OK")
    }
}
