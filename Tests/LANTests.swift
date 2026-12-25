// Build and run with python3 -B Tests/lan.py. No live model or LAN interface.
import Foundation

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

private func check(_ condition: Bool, _ description: String) throws {
    if !condition { throw Failure(description) }
}

@main struct LANTests {
    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.httpMaximumConnectionsPerHost = 10
        config.timeoutIntervalForRequest = 16
        return URLSession(configuration: config)
    }()

    static func request(_ address: String, key: String? = nil,
                        body: [String: Any]? = nil) throws -> URLRequest {
        guard let url = URL(string: address), url.host == "127.0.0.1" else {
            throw Failure("test requires loopback")
        }
        var req = URLRequest(url: url)
        if let key { req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpMethod = "POST"
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    static func fetch(_ req: URLRequest) async throws -> (Int, Data) {
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw Failure("expected HTTP") }
        return (http.statusCode, data)
    }

    // Only the simulated client holds the bearer token.
    struct Client {
        let access:LANAccess
        let key:String
        var url:String {access.url}
        var model:String {access.model}
    }

    static func chat(_ access: Client, _ text: String, stream: Bool = false) throws -> URLRequest {
        try request(access.url + "/chat/completions", key: access.key, body: [
            "model": access.model, "messages": [["role": "user", "content": text]], "stream": stream
        ])
    }

    static func list(_ access: Client) async throws {
        let (status, data) = try await fetch(request(access.url + "/models", key: access.key))
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let rows = json?["data"] as? [[String: Any]]
        try check(status == 200 && rows?.count == 1 && rows?.first?["id"] as? String == access.model,
                  "expected only the shared model")
    }

    static func queue(_ access: Client, backend: Int, server:LANServer) async throws {
        // The fixture holds the first generation open without producing tokens.
        // Cancelling it must free the slot so the next stream can start.
        let (pending, headers) = try await session.bytes(for: chat(access, "cancel", stream: true))
        try check((headers as? HTTPURLResponse)?.statusCode == 200, "pending stream rejected")
        pending.task.cancel()
        let (stream, response) = try await session.bytes(for: chat(access, "stream", stream: true))
        try check((response as? HTTPURLResponse)?.statusCode == 200, "stream rejected")
        var lines = stream.lines.makeAsyncIterator()
        let first = try await lines.next()
        try check(first?.contains("first") == true, "missing first streamed chunk")
        try check(server.hasRequests, "update must wait for active requests")
        // The stream is deliberately held open. Exactly three of four further
        // requests should wait, with the fourth refused before we release it.
        try await withThrowingTaskGroup(of: Int.self) { group in
            for i in 1...4 {
                let req = try chat(access, "queued-\(i)")
                group.addTask { try await fetch(req).0 }
            }
            let refused = try await group.next() ?? 0
            _ = try await fetch(request("http://127.0.0.1:\(backend)/release"))
            try check(refused == 429, "expected queue limit")
            for try await result in group { try check(result == 200, "waiting client failed") }
        }
        var done = false
        while let line = try await lines.next() {
            try check(!line.contains("usage"), "unexpected usage event")
            if line.contains("[DONE]") { done = true }
        }
        try check(done, "missing end of stream")
    }

    static func checkEngineRelay(_ client:Client, engineKey:String) async throws {
        for prompt in ["strata","auth-error"] {
            let (data,response)=try await session.data(for:chat(client,prompt,stream:true))
            guard let http=response as? HTTPURLResponse else {throw Failure("expected HTTP")}
            let text=String(decoding:data,as:UTF8.self)
            try check(!text.contains(engineKey) && http.value(forHTTPHeaderField:"X-Backend-Auth")==nil,
                      "private backend authorization leaked")
            if prompt=="strata" {
                try check(http.statusCode==200 && text.contains("[DONE]") && !text.contains("usage"),"bad Strata stream")
            } else {try check(http.statusCode==502,"backend auth failure exposed")}
        }
    }

    static func run() async throws {
        let local = LANHost(ip: "192.168.5.8", mask: "255.255.255.0", interface: "en0")
        try check(local.accepts("192.168.5.12") && !local.accepts("192.168.6.12") &&
                  !local.accepts("invalid"), "wrong LAN subnet checks")
        let nonlocal = LANHost(ip: "203.0.113.1", mask: "255.255.255.0", interface: "en0")
        try check(!nonlocal.accepts("203.0.113.2"), "non-private network accepted")
        let backend = Int(CommandLine.arguments[1])!
        let host = LANHost(ip: "127.0.0.1", mask: "255.0.0.0", interface: "lo0")
        let server = LANServer()
        let keys = LANKeyStore()
        defer { server.stop(); session.invalidateAndCancel() }
        var measured=UsageCount()
        guard let verifier=try await keys.verifier(allowCreation:true) else {throw Failure("missing verifier")}
        let access = try server.start(host:host,backendPort:backend,model:"fixture-a",verifier:verifier,
                                      onUsage:{measured.add($0)},onLoss:{})
        let taken=URL(string:access.url)!.port!
        let second=LANServer()
        do {
            _=try second.start(host:host,backendPort:backend,model:"second",verifier:verifier,preferredPort:taken,onLoss:{})
            throw Failure("busy shared address silently changed")
        } catch let e as Failure {throw e}
        catch {try check(error.localizedDescription.contains(String(taken)),"busy shared port not identified")}
        let a = Client(access:access,key:try await keys.keyForCopy(verifier))
        let digest = verifier.digest.map { String(format:"%02x",$0) }.joined()
        try check(try await fetch(request(a.url + "/models", key:digest)).0 == 401, "verifier accepted as bearer")
        try check(!a.key.isEmpty && a.model == "fixture-a", "wrong access metadata")
        try check(try await fetch(request(a.url + "/models")).0 == 401, "missing key accepted")
        try check(try await fetch(request(a.url + "/models", key: "wrong")).0 == 401, "bad key accepted")
        try await list(a)
        let root = URL(string: a.url)!.deletingLastPathComponent().absoluteString
        for path in ["api/pull", "api/delete", "v1/models/load"] {
            let status = try await fetch(request(root + path, key: a.key, body: [:])).0
            try check((400..<500).contains(status), "management endpoint available")
        }
        let text = ["role": "user", "content": "你好"]
        let endpoint = a.url + "/chat/completions"
        let wrongModel = try request(endpoint, key: a.key, body: ["model": "other-model", "messages": [text]])
        try check((400..<500).contains(try await fetch(wrongModel).0), "wrong model accepted")
        let media: [String: Any] = ["type": "image_url", "image_url": ["url": "https://example.invalid/image.jpg"]]
        let badInput = try request(endpoint, key: a.key, body: [
            "model": a.model, "messages": [["role": "user", "content": [media]]]
        ])
        try check((400..<500).contains(try await fetch(badInput).0), "non-text input accepted")
        let call = try request(endpoint, key: a.key, body: [
            "model": a.model, "messages": [text], "reasoning_effort": "off",
            "tools": [["type": "function", "function": ["name": "get_time"]]]
        ])
        let (code, body) = try await fetch(call)
        let json = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        let choice = (json?["choices"] as? [[String: Any]])?.first
        let answer = (choice?["message"] as? [String: Any])?["content"] as? String
        try check(code == 200 && answer == "已收到", "chat reply missing")
        try await queue(a, backend: backend, server:server)
        let (early,_) = try await session.bytes(for: chat(a,"early-close",stream:true))
        var final=early.lines.makeAsyncIterator()
        try check(try await final.next()=="data: [DONE]", "missing terminal frame")
        early.task.cancel()
        server.stop()
        try check(!server.hasRequests, "stopped relay blocks updates")
        try check(measured==UsageCount(calls:6,reported:6,input:75,output:20,cache:12),"missing terminal usage or cancellation counted")
        var probe=ReplyMeter()
        probe.streaming=true
        probe.includeUsage=true
        let metrics=Data("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n".utf8)
        var output=Data()
        for byte in metrics {output.append(probe.receive(Data([byte])))}
        try check(output==metrics && probe.finish().usage?.total==4,"split SSE usage")
        for stream in [false,true] {
            for error in ["null", #"{"message":"failed"}"#] {
                var meter=ReplyMeter()
                meter.streaming=stream
                let json=#"{"error":\#(error),"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20}}"#
                let body=stream ? "data: "+json+"\n\ndata: [DONE]\n\n":json
                _=meter.receive(Data(body.utf8))
                let expected:Int? = error=="null" ? 120:nil
                try check(meter.finish().usage?.total==expected,"incorrect usage for error field, stream=\(stream)")
            }
        }
        let scoped=LocalModel(backend:.external,name:"fixture",separateService:true)
        try check(!scoped.readsOpenCode(in:[scoped]),"ambiguous historical provider")
        for stream in [false,true] {
            for status in ["completed","incomplete","failed","cancelled","queued","in_progress"] {
                for metrics in [true,false] {
                    var meter=ReplyMeter()
                    meter.streaming=stream
                    let usage=metrics ? #"{"input_tokens":6,"output_tokens":2,"input_tokens_details":{"cached_tokens":1}}"#:"null"
                    let response=#"{"status":"\#(status)","error":null,"usage":\#(usage)}"#
                    let event=#"{"type":"response.\#(status)","response":\#(response)}"#
                    let bytes=Data((stream ? "data: "+event+"\n\n":response).utf8)
                    try check(meter.receive(bytes)==bytes,"Responses API payload changed")
                    let terminal=status=="completed" || (status=="incomplete" && metrics)
                    let value=metrics ? UsageCount(calls:1,reported:1,input:5,output:2,cache:1):UsageCount(calls:1)
                    try check(meter.finish().usage==(terminal ? value:nil),"Responses usage \(status), stream=\(stream), metrics=\(metrics)")
                }
            }
        }
        guard let restored=try await keys.verifier(allowCreation:false) else {throw Failure("restore failed")}
        let b = Client(access:try server.start(host:host,backendPort:backend,model:"fixture-b",verifier:restored,onLoss:{}),
                       key:try await keys.keyForCopy(restored))
        try check(a.key == b.key && b.model == "fixture-b", "key changed on restart")
        try await list(b)
        let replacement = try await keys.reset()
        server.replaceKey(replacement)
        try check(replacement != verifier, "reset did not rotate the key")
        try check(try await fetch(request(b.url + "/models", key: a.key)).0 == 401, "stale key accepted")
        let saved = try await keys.keyForCopy(replacement)
        try check(LANVerifier(saved) == replacement, "new key not retained")
        try await list(Client(access:b.access,key:saved))
        server.stop()
        do {
            _ = try await fetch(request(b.url + "/models", key: b.key))
            throw Failure("server still reachable after stop")
        } catch {
            let failure = error as NSError
            guard failure.domain == NSURLErrorDomain,
                  [NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost].contains(failure.code) else {
                throw error
            }
        }
        let engineKey="fixture-upstream-only"
        let localServer=LANServer()
        defer {localServer.stop()}
        var localUsage=UsageCount(), sharedUsage=UsageCount()
        try localServer.startLocal(port:taken,backendPort:backend,name:a.model,model:a.model,ollama:false,
                                   upstreamKey:engineKey) {localUsage.add($0)}
        let shared=try server.start(host:host,backendPort:backend,model:"disk-model",verifier:replacement,upstreamModel:a.model,
                                    upstreamKey:engineKey,onUsage:{sharedUsage.add($0)},onLoss:{})
        try check(shared.model=="disk-model","engine alias published instead of disk name")
        try await list(Client(access:shared,key:saved))
        let alias=Client(access:LANAccess(url:shared.url,verifier:replacement,model:a.model),key:saved)
        try check(try await fetch(chat(alias,"strata")).0==400,"backend alias accepted as public model")
        try check(try await fetch(request(shared.url+"/models",key:engineKey)).0==401,"upstream token accepted by public gateway")
        try await checkEngineRelay(Client(access:access,key:"client-only"),engineKey:engineKey)
        try await checkEngineRelay(Client(access:shared,key:saved),engineKey:engineKey)
        localServer.stop()
        server.stop()
        let exact=UsageCount(calls:1,reported:1,input:12,output:15,cache:18,timedTokens:15,seconds:0.25)
        try check(localUsage==exact && sharedUsage==exact,"split timing lost or response counted more than once")
    }

    static func main() async {
        do { try await run() }
        catch let error as Failure { print(error.description); exit(1) }
        catch { print("LAN test failed, code", (error as NSError).code); exit(1) }
    }
}
