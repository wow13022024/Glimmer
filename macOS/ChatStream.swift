import Foundation

// Parse and measure each token away from the main actor. Only throttled snapshots
// and the final result cross back to the conversation that owns this request.
struct ChatStream {
    let model:String
    let messages:[[String:String]]
    let ollama:Bool
    let keepAlive:Int?
    let contextTokens:Int
    var effort=ReasoningPolicy()
    struct Result {
        let answer:String
        let usage:UsageCount?
        let issue:Issue?
    }
    static let interrupted="模型回复中断，请重试。"

    // Foundation's .lines drops the blank lines that separate SSE events.
    // Keep those boundaries, even when CR and LF arrive in different reads.
    private struct Lines {
        var bytes:URLSession.AsyncBytes.AsyncIterator
        private var afterCR=false
        init(_ stream:URLSession.AsyncBytes) {bytes=stream.makeAsyncIterator()}
        mutating func next() async throws -> String? {
            var line=[UInt8]()
            while let byte=try await bytes.next() {
                if afterCR {
                    afterCR=false
                    if byte==10 {continue}
                }
                if byte==10 || byte==13 {
                    afterCR=byte==13
                    return String(decoding:line,as:UTF8.self)
                }
                guard line.count<16*1024*1024 else{throw Issue(ChatStream.interrupted)}
                line.append(byte)
            }
            return line.isEmpty ? nil:String(decoding:line,as:UTF8.self)
        }
    }

    static func serviceError(_ obj:Object?)->Issue? {
        // Backends may echo prompts, tokens or private paths in their errors.
        let text=(obj?["error"] as? Object)?["message"] as? String ?? obj?["error"] as? String
        guard let text else{return nil}
        if text.contains("上下文") || text.lowercased().contains("context length") {
            return Issue("已超出上下文限制，请缩短对话。")
        }
        return Issue("本机服务请求失败，请检查模型状态。")
    }

    func read(_ request:URLRequest,using session:URLSession,publish:@MainActor (String)->Void) async ->Result {
        var answer="",leading=""
        var nextUpdate=ContinuousClock.now
        do {
            try Task.checkCancellation()
            var body:Object=["model":model,"messages":messages,"stream":true]
            if ollama {
                if let keepAlive {body["keep_alive"]=keepAlive;body["options"]=["num_ctx":contextTokens]}
            } else {
                body["stream_options"]=["include_usage":true]
            }
            effort.apply(to:&body,route:ollama ? "/api/chat":"/v1/chat/completions")
            var req=request
            req.httpMethod="POST"
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
            req.httpBody=try JSONSerialization.data(withJSONObject:body,options:.withoutEscapingSlashes)
            req.timeoutInterval=EngineTimeout.generation
            try Task.checkCancellation()
            let (stream,response)=try await session.bytes(for:req)
            let status=(response as? HTTPURLResponse)?.statusCode ?? 0
            if !(200...299).contains(status) {
                var data=Data()
                for try await byte in stream {
                    data.append(byte)
                    if data.count>=8192 {break}
                }
                if status==429 || status==503 {throw Issue("服务繁忙，请稍后重试。")}
                let obj=(try? JSONSerialization.jsonObject(with:data)) as? Object
                throw Self.serviceError(obj) ?? Issue("HTTP \(status) 请求失败，请重试。")
            }
            var complete=false, limit=false
            var measured=ReplyUsage()
            var lines=Lines(stream)
            var first=true,eventName=""
            while var line=try await lines.next() {
                try Task.checkCancellation()
                if first {
                    first=false
                    if line.first=="\u{feff}" {line.removeFirst()}
                }
                if line.isEmpty {eventName="";continue}
                if line=="event" || line.hasPrefix("event:") {
                    eventName=line.dropFirst(6).trimmingCharacters(in:.whitespaces)
                    continue
                }
                if line.hasPrefix(":") || line.hasPrefix("id:") || line.hasPrefix("retry:") {continue}
                let event=line=="data" || line.hasPrefix("data:")
                var raw=line
                if event {
                    raw=String(line.dropFirst(5))
                    while let field=try await lines.next(),!field.isEmpty {
                        try Task.checkCancellation()
                        if field=="event" || field.hasPrefix("event:") {
                            eventName=field.dropFirst(6).trimmingCharacters(in:.whitespaces)
                            continue
                        }
                        guard field=="data" || field.hasPrefix("data:") else{continue}
                        guard raw.utf8.count+field.utf8.count<16*1024*1024 else{throw Issue(Self.interrupted)}
                        raw.append("\n")
                        raw.append(contentsOf:field.dropFirst(5))
                    }
                    if ReplyUsage.failureEvent(eventName) {throw Issue(Self.interrupted)}
                    eventName=""
                    raw=raw.trimmingCharacters(in:.whitespacesAndNewlines)
                }
                if raw=="[DONE]" {complete=true;break}
                if raw.isEmpty {continue}
                var data=Data(raw.utf8)
                // Some servers label NDJSON as application/json. Only read through EOF
                // when the first line isn't a complete object (e.g. pretty-printed JSON).
                var json=(try? JSONSerialization.jsonObject(with:data)) as? Object
                if json==nil && !event && response.mimeType=="application/json" {
                    while let rest=try await lines.next() {
                        try Task.checkCancellation()
                        guard data.count+rest.utf8.count<16*1024*1024 else{throw Issue(Self.interrupted)}
                        data.append(10)
                        data.append(contentsOf:rest.utf8)
                    }
                    json=(try? JSONSerialization.jsonObject(with:data)) as? Object
                }
                guard let obj=json else{throw Issue(Self.interrupted)}
                if let issue=Self.serviceError(obj) {throw issue}
                if ReplyUsage.failed(obj) {throw Issue(Self.interrupted)}
                measured.update(obj)
                let choice=(obj["choices"] as? [Object])?.first
                let message=choice?["message"] as? Object
                if (choice?["finish_reason"] as? String ?? obj["done_reason"] as? String)=="length" {limit=true}
                var text=ReplyUsage.messageText((obj["message"] as? Object) ?? (choice?["delta"] as? Object))
                // Preserve indentation until the first real delta or a complete replacement message.
                if answer.isEmpty,text.allSatisfy(\.isWhitespace) {
                    leading+=text
                    let full=ReplyUsage.messageText(message)
                    text=full.allSatisfy(\.isWhitespace) ? "":full
                }else if answer.isEmpty,!leading.isEmpty {text=leading+text}
                if !text.isEmpty {
                    leading=""
                    answer+=text
                    // Publish the first text immediately, then coalesce bursts of tokens.
                    if ContinuousClock.now >= nextUpdate {
                        await publish(answer)
                        nextUpdate = .now + .milliseconds(33)
                    }
                }
                if obj["done"] as? Bool == true {complete=true;break}
                // Compatible engines can send usage after the final content delta.
                if choice?["finish_reason"] is String || (!event && message != nil) {complete=true}
            }
            guard complete else{throw Issue(Self.interrupted)}
            try Task.checkCancellation()
            // A reasoning-only response can consume the entire output budget without visible text.
            if answer.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {answer=""}
            let counts=measured.result
            let recorded = !answer.isEmpty || (limit && (counts?.output ?? 0)>0)
            return Result(answer:answer,usage:recorded ? counts ?? UsageCount(calls:1):nil,
                          issue:answer.isEmpty ? Issue(limit ? ReplyMeter.outputLimitMessage:"未收到文本回复，请重试。"):nil)
        } catch {
            return Result(answer:answer,usage:nil,issue:(error as? Issue) ?? Issue(Self.interrupted))
        }
    }
}
