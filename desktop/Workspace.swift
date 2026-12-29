import Foundation
import SwiftUI

extension Wire {
    var title: String { self == .openAI ? "OpenAI" : "Anthropic" }
}
struct Channel: Hashable {
    let provider: Provider
    let wire: Wire
    var base: String { "http://127.0.0.1:8787/\(provider.rawValue)/" + (wire == .openAI ? "v1" : "anthropic") }
}
struct Conversation: Hashable {
    let channel: Channel
    let model: String
}
struct Snapshot: Decodable {
    struct Probe: Decodable {
        let warm_ms, cold_ms: Double
        let reused: Bool
        let status: Int
        let `protocol`: String
    }
    struct Metrics: Decodable {
        let requests, samples, tokens: Int
        let ttft_ms, tokens_per_second: Double
    }
    let probes: [String: Probe]
    let routes: [String: Metrics]
}

enum Page: String, CaseIterable {
    case chat = "对话", models = "模型库", access = "密钥与接入", monitor = "实时监控"
    var icon: String {
        switch self {
        case .chat: return "bubble.left.and.bubble.right"
        case .models: return "square.grid.2x2"
        case .access: return "key"
        case .monitor: return "waveform.path.ecg"
        }
    }
}

@MainActor final class Workspace: ObservableObject {
    @Published var page = Page.access
    @Published private(set) var custom: [ProviderEntry] = []
    @Published private(set) var configIssue: String?
    @Published private(set) var provider = Provider.crs
    @Published var wire = Wire.openAI
    @Published var keys: [Provider: String] = [:]
    @Published var saved: [Provider: String] = [:]
    @Published var notices: [Provider: String] = [:]
    @Published var catalog: [Channel: [String]] = [:]
    @Published var choices: [Channel: String] = [:]
    @Published var loading: Set<Channel> = []
    @Published var errors: [Channel: String] = [:]
    @Published var history: [Conversation: [Turn]] = [:]
    @Published var drafts: [Conversation: String] = [:]
    @Published var partial = ""
    @Published var sending = false
    @Published var snapshot: Snapshot?
    @Published var probing = false
    @Published var networkNote = ""
    private let vault: KeyStore
    private let store: ProviderStore
    private var active: Task<Void, Never>?
    private var helper: Process?
    private var restored = false
    var providers: [ProviderEntry] { ProviderEntry.builtins + custom }
    var selected: ProviderEntry { providers.first { $0.id == provider } ?? ProviderEntry.builtins[0] }
    var channel: Channel { Channel(provider: provider, wire: wire) }
    var key: String { keys[provider, default: ""].trimmingCharacters(in: .whitespacesAndNewlines) }
    var model: String { choices[channel, default: ""].trimmingCharacters(in: .whitespacesAndNewlines) }
    var thread: Conversation { Conversation(channel: channel, model: model) }
    var draft: String { drafts[thread, default: ""].trimmingCharacters(in: .whitespacesAndNewlines) }
    var busy: Bool { sending || !loading.isEmpty }

    init(store: ProviderStore = ProviderStore(), vault: KeyStore = Vault()) {
        self.store = store; self.vault = vault
        do { custom = try store.load() }
        catch { configIssue = "无法加载自定义服务商：\(error.localizedDescription)" }
    }

    func select(_ id: Provider) {
        guard !sending, let entry = providers.first(where: { $0.id == id }) else { return }
        provider = id
        if !entry.wires.contains(wire) { wire = entry.wires[0] }
        if !entry.enabled { page = .access }
    }

    func add(_ entry: ProviderEntry) throws {
        try commit(custom + [entry])
        select(entry.id); page = .access
    }

    func update(name: String, enabled: Bool, keepalive: Bool) throws {
        guard let i = custom.firstIndex(where: { $0.id == provider }) else { throw ProviderFailure("不可编辑内置服务商。") }
        var next = custom
        next[i].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        next[i].enabled = enabled; next[i].keepalive = keepalive
        try commit(next)
        if !enabled { page = .access }
    }

    func removeSelected() throws {
        let entry = selected
        guard !entry.builtin else { throw ProviderFailure("不可删除内置服务商。") }
        try commit(custom.filter { $0.id != entry.id })
        clearData(entry.id)
        keys[entry.id] = nil; saved[entry.id] = nil; notices[entry.id] = nil
        select(.crs); page = .access
        // A failed write must not remove a credential. If Keychain is locked, the
        // removed account stays unreachable even after adding the same preset again.
        do { try vault.delete(entry.account) }
        catch { notices[provider] = "服务商已删除，但钥匙串清理失败。请在钥匙串访问中删除 TurboDesk · \(entry.id.rawValue) 对应条目。" }
    }

    private func commit(_ entries: [ProviderEntry]) throws {
        guard !busy else { throw ProviderFailure("请等待当前请求结束。") }
        try store.save(entries, replacing: custom)
        custom = entries; configIssue = nil
    }

    private func canRequest() -> Bool {
        guard !busy, !key.isEmpty, selected.enabled, selected.wires.contains(wire) else { return false }
        // Don't send a saved key to a route changed outside the running editor.
        if !selected.builtin, (try? store.load()) != custom {
            configIssue = "服务商配置已变化，已暂停自定义请求。请重新启动 TurboDesk。"
            errors[channel] = configIssue
            return false
        }
        return true
    }

    func restoreKeys() {
        guard !restored else { return }
        restored = true
        for node in providers {
            do {
                if let key = try vault.load(node.account) { saved[node.id] = key; keys[node.id] = key }
            } catch { notices[node.id] = error.localizedDescription }
        }
        if let node = providers.first(where: { $0.enabled && saved[$0.id] != nil }) {
            select(node.id); page = .models
        }
    }
    func changeKey(_ value: String) {
        guard !busy, keys[provider] != value else { return }
        keys[provider] = value
        notices[provider] = nil
        clearData(provider)
    }
    private func clearData(_ provider: Provider) {
        // Never transfer history or a directory between different accounts.
        catalog = catalog.filter { $0.key.provider != provider }
        choices = choices.filter { $0.key.provider != provider }
        history = history.filter { $0.key.channel.provider != provider }
        drafts = drafts.filter { $0.key.channel.provider != provider }
        errors = errors.filter { $0.key.provider != provider }
    }
    func save() {
        guard !key.isEmpty, !busy else { return }
        do {
            try vault.save(key, for: selected.account)
            keys[provider] = key; saved[provider] = key
            notices[provider] = "已存入 macOS 钥匙串"
        } catch { notices[provider] = error.localizedDescription }
    }
    func forget() {
        guard !busy else { return }
        do {
            try vault.delete(selected.account)
            changeKey(""); saved[provider] = nil; notices[provider] = "已删除本机密钥"
        } catch { notices[provider] = error.localizedDescription }
    }
    func fetchModels() {
        guard canRequest() else { return }
        let selected = channel, credential = key
        errors[selected] = nil; loading.insert(selected)
        Task {
            defer { loading.remove(selected) }
            do {
                catalog[selected] = try await API.models(selected.provider, selected.wire, key: credential)
            } catch { errors[selected] = error.localizedDescription }
        }
    }
    func send() {
        guard !model.isEmpty, !draft.isEmpty, canRequest() else { return }
        let id = thread, text = draft, credential = key
        let request = Turn(role: "user", content: text)
        history[id, default: []].append(request)
        drafts[id] = nil; sending = true; partial = ""; errors[id.channel] = nil
        let messages = history[id, default: []]
        active = Task {
            defer { sending = false; active = nil; partial = "" }
            do {
                try await API.chat(id.channel.provider, id.channel.wire, key: credential, model: id.model, messages: messages) { chunk in
                    self.partial += chunk
                }
                try Task.checkCancellation()
                guard !partial.isEmpty else { throw URLError(.cannotParseResponse) }
                history[id, default: []].append(Turn(role: "assistant", content: partial))
            } catch {
                if partial.isEmpty {
                    _ = history[id]?.popLast(); drafts[id] = text
                } else {
                    history[id, default: []].append(Turn(role: "assistant", content: partial))
                }
                errors[id.channel] = Task.isCancelled ? "已停止生成" : error.localizedDescription
            }
        }
    }
    func cancel() { active?.cancel() }

    func refresh() async {
        do {
            let url = URL(string:"http://127.0.0.1:8787/metrics")!
            let (data, _) = try await URLSession.shared.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3))
            snapshot = try JSONDecoder().decode(Snapshot.self, from: data)
        } catch { snapshot = nil }
    }
    func probe() async {
        guard !probing else { return }
        probing = true; networkNote = "正在测速…"
        defer { probing = false }
        var req = URLRequest(url: URL(string:"http://127.0.0.1:8787/probe")!, timeoutInterval: 22)
        req.httpMethod = "POST"
        do {
            let (_,response) = try await URLSession.shared.data(for: req)
            networkNote = (response as? HTTPURLResponse)?.statusCode == 204 ? "测速完成" : "探测繁忙，请稍后再试"
        } catch { networkNote = "测速失败，请检查本地代理" }
        await refresh()
    }
    // Prefer the independent LaunchAgent. A standalone installation can use its own helper.
    func startHelperIfNeeded() async {
        await refresh()
        guard snapshot == nil, helper?.isRunning != true,
              let url = Bundle.main.url(forAuxiliaryExecutable: "ai-turbo-proxy") else { return }
        let process = Process(); process.executableURL = url
        process.standardOutput = FileHandle.nullDevice; process.standardError = FileHandle.nullDevice
        do { try process.run(); helper = process }
        catch { networkNote = "内置代理启动失败" }
    }
    func stopHelper() { if helper?.isRunning == true { helper?.terminate() } }
}
