// swiftc -swift-version 5 desktop/{API,Providers,Workspace,Vault}.swift desktop/tests/ProviderTests.swift -o /tmp/provider-tests && /tmp/provider-tests
import Foundation

private final class MemoryKeys: KeyStore {
    var items: [String: String] = [:]
    func load(_ name: String) throws -> String? { items[name] }
    func save(_ key: String, for name: String) throws { items[name] = key }
    func delete(_ name: String) throws { items[name] = nil }
}

@main @MainActor struct ProviderTests {
    static func reject<T>(_ block: () throws -> T) {
        do { _ = try block(); preconditionFailure("Expected rejection") } catch {}
    }

    static func make(_ name: String, _ openai: String = "https://api.example.com/v1", _ anthropic: String = "") throws -> ProviderEntry {
        try .create(name: name, openai: openai, anthropic: anthropic, enabled: true, keepalive: true)
    }

    static func validation() throws {
        precondition(ProviderEntry.builtins.map(\.account) == ["crs", "ohmytoken"])
        precondition(ProviderEntry.builtins.allSatisfy { $0.wires == Wire.allCases && $0.enabled })
        for id in ["", "ABC", "../other", "probe", "2bad", "bad\n", "providers", "constructor", String(repeating: "x", count: 41)] {
            precondition(Provider(rawValue: id) == nil)
        }
        for name in ["工作账号", "123", "🐬", "a /?b", String(repeating: "a", count: 60)] {
            let entry = try make(name)
            precondition(entry.id.rawValue.range(of: "^[a-z][a-z0-9-]{0,39}$", options: .regularExpression) != nil)
        }
        for name in ["  ", "invalid\nname", String(repeating: "好", count: 61)] { reject { try make(name) } }
        for url in ["", "http://a.example", "https://a", "https://x.local", "https://x.localhost", "https://localhost",
                    "https://127.0.0.1", "https://[::1]", "https://127.1", "https://a.example:443", "https://a.example:",
                    "https://@a.example", "https://u:p@a.example", "https://a.example?key=test", "https://a.example#x",
                    "https://a.example/%2e", "https://a.example/a/../b", "https://a.example/.", "https://a.example//v1",
                    "https://a.example/v1//", "https://a.example/雪", "https://a.example/ \\v1", "https://-a.example",
                    "https://a.example/" + String(repeating: "x", count: 2048)] { reject { try make("bad", url) } }
        reject { try make("bad", "https://a.example", "https://b.example") }
        let both = try make(" Name ", " HTTPS://A.example/open_ai~1.2/v1/chat/completions/ ", "https://a.example/anthropic/v1/messages/")
        precondition(both.openai == "https://a.example/open_ai~1.2/v1" && both.anthropic == "https://a.example/anthropic")
        precondition(both.wires == Wire.allCases && both.name == "Name")
        let anthropic = try make("Anthropic", "", "https://api.anthropic.com/v1/")
        precondition(anthropic.anthropic == "https://api.anthropic.com" && anthropic.wires == [.anthropic])
        let deepseek = try make("DeepSeek", "https://api.deepseek.com/chat/completions")
        precondition(deepseek.openai == "https://api.deepseek.com" && deepseek.wires == [.openAI])
    }

    static func main() throws {
        try validation()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("TurboDesk-" + UUID().uuidString)
        let store = ProviderStore(file: root.appendingPathComponent("providers.json"))
        defer { try? FileManager.default.removeItem(at: root) }
        let vault = MemoryKeys()
        let desk = Workspace(store: store, vault: vault)
        precondition(desk.configIssue == nil && desk.providers == ProviderEntry.builtins)
        reject { try desk.removeSelected() }
        reject { try desk.update(name: "other", enabled: false, keepalive: false) }
        reject { try desk.add(ProviderEntry.builtins[0]) }
        reject { try store.save((0...32).map { try make("item \($0)") }, replacing: []) }
        let entry = try make("Claude", "", "https://api.anthropic.com")
        try desk.add(entry)
        reject { try desk.add(entry) }
        precondition(desk.provider == entry.id && desk.wire == .anthropic)
        precondition(desk.channel.base == "http://127.0.0.1:8787/\(entry.id.rawValue)/anthropic")
        desk.changeKey("fake-key"); desk.save()
        let other = try make("Claude", "", "https://api.anthropic.com")
        try desk.add(other)
        precondition(desk.key.isEmpty && entry.account != other.account)
        desk.changeKey("second-key"); desk.save()
        desk.select(entry.id)
        try desk.update(name: "Renamed", enabled: false, keepalive: false)
        precondition(desk.key == "fake-key" && desk.provider == entry.id)
        desk.choices[desk.channel] = "manual"; desk.drafts[desk.thread] = "message"
        desk.send(); desk.fetchModels()
        precondition(!desk.busy && desk.history.isEmpty)
        let data = try Data(contentsOf: store.file)
        let rows = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
        precondition(!String(decoding: data, as: UTF8.self).contains("fake-key") && rows.count == 2)
        precondition(Set(rows[0].keys) == ["id", "name", "openai", "anthropic", "enabled", "keepalive"])
        precondition(rows[0]["id"] as? String == entry.id.rawValue && rows[0]["openai"] as? String == "")
        let reopened = Workspace(store: store, vault: vault)
        reopened.restoreKeys()
        precondition(reopened.provider == other.id && reopened.key == "second-key")
        reopened.select(entry.id)
        precondition(!reopened.selected.enabled && !reopened.selected.keepalive && reopened.selected.name == "Renamed")
        precondition(reopened.page == .access && reopened.key == "fake-key")
        let replaced = ProviderEntry(id: entry.id, name: "Changed", openai: "https://other.example", anthropic: "", enabled: true, keepalive: true)
        precondition(replaced.account != entry.account)
        reject { try store.save([replaced], replacing: reopened.custom) }
        try reopened.update(name: "Renamed", enabled: true, keepalive: true)
        reopened.wire = .openAI
        reopened.fetchModels(); precondition(!reopened.busy)
        reopened.wire = .anthropic
        reopened.choices[reopened.channel] = "manual"; reopened.drafts[reopened.thread] = "message"
        try reopened.removeSelected()
        precondition(reopened.provider == .crs && vault.items == [other.account: "second-key"])
        precondition(reopened.drafts.isEmpty && reopened.choices.isEmpty && reopened.saved[entry.id] == nil)
        reject { try desk.removeSelected() } // stale instance can't overwrite newer edits
        let replacement = try make("Claude", "", "https://api.anthropic.com")
        try reopened.add(replacement)
        precondition(replacement.id != entry.id && reopened.key.isEmpty)
        var bad = rows[0]; bad["id"] = "../foo"
        try JSONSerialization.data(withJSONObject: [bad]).write(to: store.file)
        reject { try store.load() }
        bad = rows[0]; bad["secret"] = "forbidden"
        try JSONSerialization.data(withJSONObject: [bad]).write(to: store.file)
        reject { try store.load() }
        reject { try reopened.removeSelected() }
        precondition(reopened.provider == replacement.id)
        print("Provider validation, custom routes, persistence and credential isolation passed (temporary files, in-memory keys)")
    }
}
