import Foundation

// The local route is an opaque ID, never a display name or an upstream URL.
struct Provider: RawRepresentable, Codable, Hashable {
    let rawValue: String
    init?(rawValue: String) {
        guard rawValue.range(of: #"\A[a-z][a-z0-9-]{0,39}\z"#, options: .regularExpression) != nil,
              !["providers", "dashboard", "metrics", "probe", "healthz", "auto", "constructor", "prototype"].contains(rawValue) else { return nil }
        self.rawValue = rawValue
    }
    static let crs = Provider(rawValue: "crs")!
    static let ohmytoken = Provider(rawValue: "ohmytoken")!
}
enum Wire: String, CaseIterable { case openAI, anthropic }
struct Turn {
    let role: String
    let content: String
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum API {
    private typealias Object = [String: Any]
    private struct Failure: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    // Tests substitute a URLProtocol just for the calling task, never a different endpoint.
    @TaskLocal static var session = makeSession()

    static func makeSession(mock: URLProtocol.Type? = nil) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.connectionProxyDictionary = [:]
        config.timeoutIntervalForResource = 1800
        if let mock { config.protocolClasses = [mock] }
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    private static func request(_ provider: Provider, _ wire: Wire, key: String,
                                chat: Bool, cursor: String? = nil) throws -> URLRequest {
        let token = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw Failure("请输入有效的 API 密钥。")
        }
        let prefix = wire == .anthropic ? "anthropic/v1" : "v1"
        let path = chat ? (wire == .anthropic ? "messages" : "chat/completions") : "models"
        var url = URLComponents(string: "http://127.0.0.1:8787/\(provider.rawValue)/\(prefix)/\(path)")!
        if let cursor {
            let field = wire == .anthropic ? "after_id" : "after"
            url.queryItems = [URLQueryItem(name: field, value: cursor)]
            url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let endpoint = url.url else { throw Failure("模型分页参数无效。") }
        var req = URLRequest(url: endpoint, timeoutInterval: chat ? 310 : 20)
        req.httpMethod = chat ? "POST" : "GET"
        req.httpShouldHandleCookies = false
        req.setValue(chat ? "text/event-stream, application/json" : "application/json", forHTTPHeaderField: "Accept")
        switch wire {
        case .openAI:
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        case .anthropic:
            req.setValue(token, forHTTPHeaderField: "x-api-key")
            req.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        }
        return req
    }

    private static func check(_ response: URLResponse) throws {
        guard let code = (response as? HTTPURLResponse)?.statusCode else { throw Failure("代理响应无效。") }
        let hint: String
        switch code {
        case 200..<300: return
        case 300..<400: hint = "已拒绝重定向"
        case 400, 422: hint = "请检查模型、协议与消息格式"
        case 401: hint = "请检查密钥与节点是否匹配"
        case 402: hint = "请检查账户余额"
        case 403: hint = "账户无权访问该接口或模型"
        case 404: hint = "未找到接口或模型，请检查协议和模型 ID"
        case 429: hint = "请求过于频繁或额度不足"
        case 500..<600: hint = "上游服务暂不可用"
        default: hint = "请求失败"
        }
        throw Failure("HTTP \(code) · \(hint)。")
    }

    // Never surface raw upstream errors, which may echo prompts or credentials.
    private static func sanitized(_ error: Error) -> Error {
        if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
            return CancellationError()
        }
        if let failure = error as? Failure { return failure }
        if (error as? URLError)?.code == .timedOut { return Failure("请求超时。") }
        return Failure("连接中断或无法连接，请检查本地代理是否在 127.0.0.1:8787 运行。")
    }

    private static func object(_ data: Data) throws -> Object {
        guard let value = try? JSONSerialization.jsonObject(with: data) as? Object else {
            throw Failure("无法解析服务返回的数据。")
        }
        if value["type"] as? String == "error" || (value["error"] != nil && !(value["error"] is NSNull)) {
            throw Failure("服务返回错误，请检查节点、密钥、模型和协议。")
        }
        return value
    }

    static func models(_ provider: Provider, _ wire: Wire, key: String) async throws -> [String] {
        do {
            var ids = Set<String>(), cursors = Set<String>()
            var cursor: String?
            for _ in 0..<20 {
                try Task.checkCancellation()
                let req = try request(provider, wire, key: key, chat: false, cursor: cursor)
                let (data, response) = try await session.data(for: req)
                try Task.checkCancellation()
                try check(response)
                let page = try object(data)
                guard let models = page["data"] as? [Object] else { throw Failure("服务未返回标准模型目录。") }
                for model in models {
                    guard let id = model["id"] as? String, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    else { throw Failure("模型目录缺少有效的模型 ID。") }
                    ids.insert(id)
                }
                guard page["has_more"] as? Bool == true else { return ids.sorted() }
                guard let next = page["last_id"] as? String, !next.isEmpty, cursors.insert(next).inserted else {
                    throw Failure("模型分页游标缺失或重复，无法获取完整目录。")
                }
                cursor = next
            }
            throw Failure("模型目录超过 20 页，已停止查询。")
        } catch { throw sanitized(error) }
    }

    static func chat(_ provider: Provider, _ wire: Wire, key: String, model: String,
                     messages: [Turn], onText: @escaping @MainActor (String) -> Void) async throws {
        do {
            try Task.checkCancellation()
            var req = try request(provider, wire, key: key, chat: true)
            guard !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw Failure("请输入模型 ID。")
            }
            var turns = messages
            var body: Object = ["model": model, "stream": true]
            if wire == .anthropic {
                body["max_tokens"] = 4096
                let system = turns.filter { $0.role == "system" }.map(\.content)
                if !system.isEmpty { body["system"] = system.joined(separator: "\n\n") }
                turns.removeAll { $0.role == "system" }
            }
            guard !turns.isEmpty else { throw Failure("请先输入消息。") }
            body["messages"] = turns.map { ["role": $0.role, "content": $0.content] }
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")

            // Consume the same response even if the provider ignored stream:true. Never retry a POST.
            let (bytes, response) = try await session.bytes(for: req)
            defer { bytes.task.cancel() }
            try check(response)
            try await withTaskCancellationHandler {
                try await consume(bytes, wire: wire, onText: onText)
            } onCancel: { bytes.task.cancel() }
            try Task.checkCancellation()
        } catch { throw sanitized(error) }
    }

    private static func consume(_ bytes: URLSession.AsyncBytes, wire: Wire,
                                onText: @escaping @MainActor (String) -> Void) async throws {
        var parser = Reply(wire: wire)
        var line = Data()
        var json: Bool?
        var afterCR = false
        // Preserve empty SSE event separators and UTF-8 split across network chunks.
        for try await byte in bytes {
            if json == nil {
                if [9, 10, 13, 32].contains(byte) { continue }
                json = byte == 123 // '{' starts a non-streaming JSON response, even with a wrong MIME type.
            }
            if json == false && (byte == 13 || byte == 10) {
                if !afterCR || byte != 10 {
                    try Task.checkCancellation()
                    if let text = try parser.read(line) { await onText(text) }
                    if parser.done { break }
                    line.removeAll(keepingCapacity: true)
                }
                afterCR = byte == 13
            } else {
                afterCR = false
                guard line.count < 8 * 1024 * 1024 else { throw Failure("单条响应过大。") }
                line.append(byte)
            }
        }
        try Task.checkCancellation()
        if json == true {
            if let text = try parser.decode(line, streaming: false) { await onText(text) }
        } else if !parser.done {
            if !line.isEmpty { _ = try parser.read(line) }
            if let text = try parser.read(Data()) { await onText(text) }
            if !parser.done && !parser.finished { throw Failure("流式响应中断，回复可能不完整。") }
        }
        if !parser.hasText { throw Failure("服务未返回文本，请检查模型与协议。") }
    }

    private struct Reply {
        let wire: Wire
        var done = false
        var finished = false
        var hasText = false
        var payload = Data()

        mutating func read(_ line: Data) throws -> String? {
            if line.isEmpty {
                guard !payload.isEmpty else { return nil }
                defer { payload.removeAll(keepingCapacity: true) }
                if payload == Data("[DONE]".utf8) { done = true; return nil }
                return try decode(payload, streaming: true)
            }
            if line.starts(with: "event:".utf8),
               String(decoding: line.dropFirst(6), as: UTF8.self).trimmingCharacters(in: .whitespaces) == "error" {
                throw Failure("服务在生成回复时返回错误。")
            }
            guard line.starts(with: "data:".utf8) else { return nil }
            if !payload.isEmpty { payload.append(10) }
            payload.append(line.dropFirst(5).drop(while: { $0 == 32 }))
            guard payload.count <= 8 * 1024 * 1024 else { throw Failure("单条响应过大。") }
            return nil
        }

        mutating func decode(_ data: Data, streaming: Bool) throws -> String? {
            let value = try API.object(data)
            let text: String?
            switch wire {
            case .openAI:
                guard let choice = (value["choices"] as? [Object])?.first else { return nil }
                if choice["finish_reason"] is String { finished = true }
                let message = choice[streaming ? "delta" : "message"] as? Object
                text = message?["content"] as? String
            case .anthropic where streaming:
                switch value["type"] as? String {
                case "message_stop": done = true; return nil
                case "content_block_start": text = (value["content_block"] as? Object)?["text"] as? String
                case "content_block_delta": text = (value["delta"] as? Object)?["text"] as? String
                default: return nil
                }
            case .anthropic:
                text = (value["content"] as? [Object])?.compactMap { $0["text"] as? String }.joined()
            }
            guard let text, !text.isEmpty else { return nil }
            hasText = true
            return text
        }
    }
}
