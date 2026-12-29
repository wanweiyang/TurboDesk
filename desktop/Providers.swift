import Foundation
import CryptoKit

struct ProviderFailure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct ProviderEntry: Codable, Equatable, Identifiable {
    let id: Provider
    var name: String
    let openai, anthropic: String
    var enabled, keepalive: Bool

    static let builtins = [
        ProviderEntry(id: .crs, name: "CRS", openai: "https://crs.0w0ai.com/v1",
                      anthropic: "https://crs.0w0ai.com", enabled: true, keepalive: true),
        ProviderEntry(id: .ohmytoken, name: "OhMyToken", openai: "https://api.ohmytoken.com/v1",
                      anthropic: "https://api.ohmytoken.com", enabled: true, keepalive: true)
    ]
    var builtin: Bool { id == .crs || id == .ohmytoken }
    var wires: [Wire] { Wire.allCases.filter { $0 == .openAI ? !openai.isEmpty : !anthropic.isEmpty } }

    // Keep existing accounts intact. A changed custom destination must never recover a previous key.
    var account: String {
        if builtin { return id.rawValue }
        let digest = SHA256.hash(data: Data("\(openai)\n\(anthropic)".utf8))
        return id.rawValue + ":" + Data(digest).base64EncodedString()
    }

    static func create(name: String, openai: String, anthropic: String, enabled: Bool, keepalive: Bool) throws -> Self {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = title.lowercased().split { !$0.isASCII || !($0.isLetter || $0.isNumber) }
        var slug = words.joined(separator: "-")
        if slug.first?.isLetter != true { slug = "api-" + slug }
        let suffix = UUID().uuidString.lowercased().prefix(18)
        let prefix = slug.prefix(21).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        guard let id = Provider(rawValue: "\(prefix)-\(suffix)") else { throw ProviderFailure("无法生成服务商 ID。") }
        let entry = Self(id: id, name: title, openai: try endpoint(openai, .openAI),
                         anthropic: try endpoint(anthropic, .anthropic), enabled: enabled, keepalive: keepalive)
        try entry.validate()
        return entry
    }

    func validate() throws {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.unicodeScalars.count <= 60,
              name.rangeOfCharacter(from: .controlCharacters) == nil else { throw ProviderFailure("名称需为 1–60 个字符，不能包含控制字符。") }
        guard !wires.isEmpty else { throw ProviderFailure("请至少填写一个协议的上游地址。") }
        guard try Self.endpoint(openai, .openAI) == openai, try Self.endpoint(anthropic, .anthropic) == anthropic else {
            throw ProviderFailure("上游地址不是规范的 Base URL。")
        }
        if !openai.isEmpty, !anthropic.isEmpty, URL(string: openai)?.host != URL(string: anthropic)?.host {
            throw ProviderFailure("两种协议共用密钥，域名必须一致。不同域名请分开添加。")
        }
    }

    // Validate the literal text before Foundation has a chance to escape or normalize it.
    private static func endpoint(_ value: String, _ wire: Wire) throws -> String {
        let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return "" }
        let invalid = ProviderFailure("请使用 HTTPS 公网域名，不含端口、用户信息、查询参数或片段。路径仅允许字母、数字和 / . _ ~ -，不能包含 //、. 或 .. 路径段。")
        guard raw.utf8.count <= 2048, raw.utf8.allSatisfy({ $0 < 128 }),
              raw.lowercased().hasPrefix("https://") else { throw invalid }
        let rest = raw.dropFirst(8)
        let host = rest.prefix { $0 != "/" }.lowercased()
        let dns = #"\A([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})\z"#
        guard host.count <= 253, host.range(of: dns, options: .regularExpression) != nil,
              !host.hasSuffix(".local"), !host.hasSuffix(".localhost") else { throw invalid }
        var path = String(rest.dropFirst(host.count))
        guard path.range(of: #"[^A-Za-z0-9._~/-]"#, options: .regularExpression) == nil,
              !path.contains("//"), !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else { throw invalid }
        if path.hasSuffix("/") { path.removeLast() }
        let method = wire == .openAI ? "/chat/completions" : "/v1/messages"
        if path.hasSuffix(method) { path.removeLast(method.count) }
        if wire == .anthropic, path.hasSuffix("/v1") { path.removeLast(3) }
        return "https://" + host + path
    }
}

struct ProviderStore {
    static let limit = 32
    let file: URL
    init(file: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/TurboDesk/providers.json")) {
        self.file = file
    }

    private func validate(_ entries: [ProviderEntry]) throws {
        guard entries.count <= Self.limit else { throw ProviderFailure("最多可添加 32 个服务商。") }
        var seen = Set(ProviderEntry.builtins.map(\.id))
        for entry in entries {
            guard seen.insert(entry.id).inserted else { throw ProviderFailure("服务商 ID 重复或已被占用。") }
            try entry.validate()
        }
    }

    func load() throws -> [ProviderEntry] {
        let fm = FileManager.default
        let attrs: [FileAttributeKey: Any]
        do { attrs = try fm.attributesOfItem(atPath: file.path) }
        catch CocoaError.fileReadNoSuchFile { return [] }
        let invalid = ProviderFailure("providers.json 格式无效，未加载自定义服务商。请修复文件后重新启动。")
        guard attrs[.type] as? FileAttributeType == .typeRegular, let size = attrs[.size] as? NSNumber,
              size.intValue <= 256 * 1024 else { throw invalid }
        let data = try Data(contentsOf: file)
        let fields: Set<String> = ["id", "name", "openai", "anthropic", "enabled", "keepalive"]
        guard let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]],
              rows.allSatisfy({ Set($0.keys) == fields }),
              let entries = try? JSONDecoder().decode([ProviderEntry].self, from: data) else { throw invalid }
        try validate(entries)
        return entries
    }

    func save(_ entries: [ProviderEntry], replacing previous: [ProviderEntry]) throws {
        try validate(entries)
        guard try load() == previous else { throw ProviderFailure("配置已被其他程序修改，请重新启动后再编辑。") }
        for entry in entries {
            if let old = previous.first(where: { $0.id == entry.id }), old.account != entry.account {
                throw ProviderFailure("上游地址不可修改。如需更换，请删除后重新添加。")
            }
        }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try encoder.encode(entries).write(to: file, options: .atomic)
    }
}
