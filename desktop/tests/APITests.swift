// swiftc -swift-version 5 desktop/API.swift desktop/tests/APITests.swift -o /tmp/api-tests && /tmp/api-tests
import Foundation

// Each request must consume exactly one scripted response. Never use a network fallback.
private final class Stub: URLProtocol {
    struct Reply {
        let body: String
        var status = 200
        var hold = false
        var check: (URLRequest) -> Void = { _ in }
    }

    static let lock = NSLock()
    static var replies = [Reply]()
    static func script(_ next: Reply...) {
        lock.lock(); defer { lock.unlock() }
        precondition(replies.isEmpty, "Missing request")
        replies = next
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.lock.lock()
        precondition(!Self.replies.isEmpty, "Unexpected request or retry")
        let reply = Self.replies.removeFirst()
        Self.lock.unlock()
        let url = request.url!
        precondition(url.scheme == "http" && url.host == "127.0.0.1" && url.port == 8787)
        precondition(request.value(forHTTPHeaderField: "Cookie") == nil)
        reply.check(request)
        var headers = ["Set-Cookie": "test=1; Path=/", "Content-Type": "text/event-stream"]
        if reply.status == 307 { headers["Location"] = "http://127.0.0.1:8787/crs/v1/messages" }
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil, headerFields: headers)!
        if let target = headers["Location"] {
            var redirected = request
            redirected.url = URL(string: target)
            client!.urlProtocol(self, wasRedirectedTo: redirected, redirectResponse: response)
            // Refusing the redirect leaves the original HTTP 307 response to consume.
        }
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for byte in reply.body.utf8 { client!.urlProtocol(self, didLoad: Data([byte])) }
        if !reply.hold { client!.urlProtocolDidFinishLoading(self) }
    }
}

@main @MainActor
struct APITests {
    static let turns = [Turn(role: "system", content: "guide"), Turn(role: "user", content: "test")]

    static func expectError(_ expected: String, _ operation: () async throws -> Void) async {
        do {
            try await operation()
            preconditionFailure("Missing error")
        } catch {
            precondition(error.localizedDescription.contains(expected))
            precondition(!error.localizedDescription.contains("private"))
        }
    }

    static func models() async throws {
        let custom = Provider(rawValue: "custom-123")!
        Stub.script(.init(body: #"{"data":[{"id":"custom"}]}"#) { req in
            precondition(req.url!.path == "/custom-123/v1/models")
            precondition(req.value(forHTTPHeaderField: "Authorization") == "Bearer fake")
        })
        let customModels = try await API.models(custom, .openAI, key: "fake")
        precondition(customModels == ["custom"])
        Stub.script(.init(body: #"{"data":[{"id":"b"},{"id":"a"}]}"#) { req in
            precondition(req.httpMethod == "GET" && req.url!.path == "/crs/v1/models")
            precondition(req.value(forHTTPHeaderField: "Authorization") == "Bearer fake")
            precondition(req.value(forHTTPHeaderField: "x-api-key") == nil)
        })
        let ids = try await API.models(.crs, .openAI, key: "fake")
        precondition(ids == ["a", "b"])

        let first = Stub.Reply(body: #"{"data":[{"id":"b"}],"last_id":"a+b&c","has_more":true}"#)
        Stub.script(first, .init(body: #"{"data":[{"id":"b"},{"id":"c"}],"has_more":false}"#) { req in
            precondition(req.url!.path == "/ohmytoken/anthropic/v1/models")
            precondition(req.url!.query == "after_id=a%2Bb%26c")
            precondition(req.value(forHTTPHeaderField: "anthropic-version") == "2023-06-01")
            precondition(req.value(forHTTPHeaderField: "x-api-key") == "fake")
            precondition(req.value(forHTTPHeaderField: "Authorization") == nil)
        })
        let more = try await API.models(.ohmytoken, .anthropic, key: "fake")
        precondition(more == ["b", "c"])
        Stub.script(first, first)
        await expectError("游标") { _ = try await API.models(.crs, .anthropic, key: "fake") }
        await expectError("密钥") { _ = try await API.models(.crs, .openAI, key: "fake\ninjected") }
    }

    nonisolated static func checkBody(_ req: URLRequest, anthropic: Bool) {
        precondition(req.httpMethod == "POST")
        precondition(req.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let stream = req.httpBodyStream ?? InputStream(data: req.httpBody!)
        stream.open(); defer { stream.close() }
        let body = try! JSONSerialization.jsonObject(with: stream) as! [String: Any]
        precondition(body["stream"] as? Bool == true && body["model"] as? String == "m")
        let messages = body["messages"] as! [[String: String]]
        precondition(messages.last == ["role": "user", "content": "test"])
        if anthropic {
            precondition(req.url!.path == "/ohmytoken/anthropic/v1/messages")
            precondition(messages.count == 1 && body["system"] as? String == "guide")
            precondition((body["max_tokens"] as! Int) > 0)
        } else {
            precondition(req.url!.path == "/ohmytoken/v1/chat/completions")
            precondition(messages.count == 2 && messages.first?["role"] == "system")
        }
    }

    static func chat(_ wire: Wire) async throws -> [String] {
        var parts = [String]()
        try await API.chat(.ohmytoken, wire, key: "fake", model: "m", messages: turns) { parts.append($0) }
        return parts
    }

    static func replies() async throws {
        let custom = Provider(rawValue: "custom-123")!
        Stub.script(.init(body: #"{"content":[{"text":"custom"}]}"#) { req in
            precondition(req.url!.path == "/custom-123/anthropic/v1/messages")
            precondition(req.value(forHTTPHeaderField: "x-api-key") == "fake")
        })
        var reply = ""
        try await API.chat(custom, .anthropic, key: "fake", model: "manual", messages: turns) { reply += $0 }
        precondition(reply == "custom")
        let part = "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\r\n\r\n"
        let end = "data: {\"choices\":\ndata: [{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n"
        Stub.script(.init(body: ": ping\r\n\r\n" + part + end) { checkBody($0, anthropic: false) })
        let openAI = try await chat(.openAI)
        precondition(openAI == ["你", "好"])

        let stream = """
        event: content_block_start
        data: {"type":"content_block_start","content_block":{"text":"A"}}

        data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden"}}

        data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"B"}}

        data: {"type":"message_stop"}
        """
        Stub.script(.init(body: stream) { checkBody($0, anthropic: true) })
        let anthropic = try await chat(.anthropic)
        precondition(anthropic == ["A", "B"])

        Stub.script(.init(body: "\n{\n\"choices\":[{\"message\":{\"content\":\"OK\"}}]}"))
        let single = try await chat(.openAI)
        precondition(single == ["OK"])
        Stub.script(.init(body: #"{"content":[{"text":"O"},{"text":"K"}]}"#))
        let blocks = try await chat(.anthropic)
        precondition(blocks == ["OK"])

        Stub.script(.init(body: "private", status: 307))
        await expectError("重定向") { _ = try await chat(.anthropic) }
        Stub.script(.init(body: "private", status: 401))
        await expectError("401") { _ = try await chat(.openAI) }
        Stub.script(.init(body: part + "data: {\"error\":{\"message\":\"private\"}}\n\n"))
        await expectError("错误") { _ = try await chat(.openAI) }
        Stub.script(.init(body: "event: error\ndata: private\n\n"))
        await expectError("错误") { _ = try await chat(.anthropic) }
        Stub.script(.init(body: part))
        await expectError("中断") { _ = try await chat(.openAI) }

        // The first delta must arrive before EOF. Cancel while the connection is still open.
        Stub.script(.init(body: part, hold: true))
        let ongoing = Task {
            try await API.chat(.crs, .openAI, key: "fake", model: "m", messages: turns) { _ in
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        do { try await ongoing.value; preconditionFailure("Missing cancellation") }
        catch is CancellationError {}
    }

    static func main() async throws {
        alarm(15)
        let session = API.makeSession(mock: Stub.self)
        defer { session.invalidateAndCancel() }
        precondition(session.configuration.urlCache == nil && session.configuration.httpCookieStorage == nil)
        try await API.$session.withValue(session) {
            try await models()
            try await replies()
            Stub.script()
        }
        print("API tests passed (URLProtocol, offline)")
    }
}
