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

    static func list(_ access: Client,local:Bool=false) async throws {
        let (status, data) = try await fetch(request(access.url + "/models", key: access.key))
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let rows = json?["data"] as? [[String: Any]]
        try check(status == 200 && rows?.count == 1 && rows?.first?["id"] as? String == access.model,
                  "expected only the shared model")
        if local {
            let info=json?["glimmer"] as? Object
            let routes=info?["routes"] as? [String:[String:String]]
            try check(info?["base_url"] as? String==access.url && info?["unified_model"]==nil &&
                      routes==["chat":["path":"/chat/completions"]],"Single local listener advertised unavailable routing")
        }else{
            try check(json?["glimmer"] == nil && rows?.first?["name"] == nil,
                      "local connection metadata leaked to a shared client")
        }
    }

    static func queue(_ access: Client, backend: Int, server:LANServer) async throws {
        // The fixture holds the first generation open without producing tokens.
        // Cancelling it must free the slot so the next stream can start.
        let (pending, headers) = try await session.bytes(for: chat(access, "cancel", stream: true))
        try check((headers as? HTTPURLResponse)?.statusCode == 200, "pending stream rejected")
        try check(server.activity.count()==1,"stream missing from live devices")
        pending.task.cancel()
        let (stream, response) = try await session.bytes(for: chat(access, "stream", stream: true))
        try check((response as? HTTPURLResponse)?.statusCode == 200, "stream rejected")
        var lines = stream.lines.makeAsyncIterator()
        let first = try await lines.next()
        try check(first?.contains("first") == true, "missing first streamed chunk")
        try check(server.hasRequests && server.hasEngineRequests, "update and switching must wait for active requests")
        // The stream is deliberately held open. Exactly three of four further
        // requests should wait, with the fourth refused before we release it.
        try await withThrowingTaskGroup(of: Int.self) { group in
            for i in 1...4 {
                var req = try chat(access, "queued-\(i)")
                req.setValue("192.168.5.\(i)",forHTTPHeaderField:"X-Forwarded-For")
                group.addTask { [req] in try await fetch(req).0 }
            }
            let refused = try await group.next() ?? 0
            try check(server.activity.count()==1,"same source counted more than once")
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
        try check(server.activity.count()==0,"finished request still counted")
    }

    static func checkEngineRelay(_ client:Client, engineKey:String) async throws {
        for prompt in ["strata","auth-error"] {
            let (data,response)=try await session.data(for:chat(client,prompt,stream:true))
            guard let http=response as? HTTPURLResponse else {throw Failure("expected HTTP")}
            let text=String(decoding:data,as:UTF8.self)
            try check(!text.contains(engineKey) && http.value(forHTTPHeaderField:"X-Backend-Auth")==nil,
                      "private backend authorization leaked")
            if prompt=="strata" {
                try check(http.statusCode==200 && response.mimeType=="text/event-stream" && text.contains("[DONE]") && !text.contains("usage"),"bad Strata stream")
                try check(text.contains("event: message") && text.contains("id: 12") && text.contains("\"ok\""),"missing multiline event")
                if client.model==LANAccess.alias {
                    try check(text.contains(LANAccess.alias) && !text.contains("fixture-a"),"One exposed its local engine ID in SSE")
                }
            } else {try check(http.statusCode==502,"backend auth failure exposed")}
        }
    }

    @MainActor static func parallelQueue(port:Int,backend:Int,host:LANHost,verifier:LANVerifier,key:String) async throws {
        let scheduler=EngineScheduler(queueLifetime:0.5)
        let cases=[("local",LocalModel(backend:.studio,name:"fixture-a"),2),
                   ("remote",LocalModel(backend:.compatible,name:"fixture-a",apiEngine:.vllm),2),
                   ("single",LocalModel(backend:.strata,name:"fixture-a"),1)]
        for (source,text,limit) in cases {
            let server=LANServer()
            defer {server.stop()}
            var usage=UsageCount()
            let clip=LocalModel(backend:.image,name:"clip",path:"fixture",imagePipeline:"ltx-mlx")
            let routing=LocalRouting(current:text,models:[text,clip],preferences:.standard,prepare:{target,wake,one in
                guard target.matchesSource(of:text) && wake && one else{return nil}
                return EngineRoute(port:backend,model:text.name,key:nil)
            },record:{count,target in
                precondition(target.id==text.id)
                usage.add(count)
            })
            let access:LANAccess
            if source=="local" {
                try server.startLocal(port:port,backendPort:backend,name:text.name,model:text.name,ollama:false,
                                      unified:true,scheduler:scheduler,routing:routing,onUsage:{_ in})
                access=LANAccess(url:"http://127.0.0.1:\(port)/v1",verifier:verifier,model:LANAccess.alias)
            }else{
                access=try server.start(host:host,backendPort:backend,model:LANAccess.alias,verifier:verifier,
                                        one:true,scheduler:scheduler,routing:routing,onLoss:{})
            }
            let client=Client(access:access,key:key)
            var streams=[URLSession.AsyncBytes]()
            var queuedClip:Task<Int,Error>?
            for i in 1...limit {
                // Abort a second stream while the first is still waiting for
                // its terminal frame. Its replacement must reuse only its slot.
                if i==2 {
                    let (cancelled,headers)=try await session.bytes(for:chat(client,"cancel-pair",stream:true))
                    try check((headers as? HTTPURLResponse)?.statusCode==200,"Second stream blocked")
                    cancelled.task.cancel()
                    // Let a new chat use the free slot once, even with a video at the head.
                    let video=try request(client.url+"/videos/generations",key:key,body:["model":LANAccess.alias,"prompt":"clip"])
                    queuedClip=Task {try await fetch(video).0}
                    for _ in 0..<60 where server.acceptsChat(text.id,one:true) {try await Task.sleep(for:.milliseconds(5))}
                    try check(!server.acceptsChat(text.id,one:true),"Video did not queue behind the first stream")
                }
                let prompt="pair-\(source)-\(i)"
                let (bytes,response)=try await session.bytes(for:chat(client,prompt,stream:true))
                try check((response as? HTTPURLResponse)?.statusCode==200,"Parallel chat rejected")
                var lines=bytes.lines.makeAsyncIterator()
                let line=try await lines.next() ?? ""
                try check(line.contains(prompt) && line.contains(LANAccess.alias) && !line.contains(text.name),"Mixed stream or private ID")
                streams.append(bytes)
            }
            try check(try await fetch(chat(client,"expired")).0==503,"Queued chat did not expire independently")
            if let queuedClip {try check(try await queuedClip.value==503,"Video did not retain its original wait limit")}
            try check(server.activity.generating && server.activity.count()==1,"Queue timeout interrupted a stream")
            _ = try await fetch(request("http://127.0.0.1:\(backend)/\(source)"))
            for bytes in streams {
                var lines=bytes.lines.makeAsyncIterator()
                try check(try await lines.next()=="data: [DONE]","Missing parallel stream terminator")
            }
            try check(!server.hasEngineRequests && usage.calls==limit && usage.input==limit*5 &&
                      usage.output==(limit==2 ? 3:1),"Mixed or duplicate parallel usage")
        }
    }

    static func loopback(_ port:Int) throws ->FileHandle {
        let fd=socket(AF_INET,SOCK_STREAM,0)
        try check(fd>=0,"loopback socket")
        let file=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        var address=sockaddr_in()
        address.sin_len=UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family=sa_family_t(AF_INET)
        address.sin_addr.s_addr=inet_addr("127.0.0.1")
        address.sin_port=UInt16(port).bigEndian
        let code=withUnsafePointer(to:&address){p in
            p.withMemoryRebound(to:sockaddr.self,capacity:1){connect(fd,$0,socklen_t(MemoryLayout<sockaddr_in>.size))}
        }
        try check(code==0,"loopback connection")
        return file
    }

    static func stalledReader(port:Int,backend:Int) async throws {
        let server=LANServer()
        try server.startLocal(port:port,backendPort:backend,name:"fixture-a",model:"fixture-a",ollama:false,
                              scheduler:EngineScheduler(writeIdle:0.2)) {_ in preconditionFailure("unfinished chat counted")}
        defer {server.stop()}
        let client=try loopback(port)
        defer {try? client.close()}
        var buffer:Int32=4096
        try check(setsockopt(client.fileDescriptor,SOL_SOCKET,SO_RCVBUF,&buffer,socklen_t(MemoryLayout<Int32>.size))==0,"receive buffer")
        let data=#"{"model":"fixture-a","messages":[{"role":"user","content":"blocked-reader"}],"stream":true}"#
        let head="POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nContent-Type: application/json\r\nContent-Length: \(data.utf8.count)\r\n\r\n"
        try client.write(contentsOf:Data((head+data).utf8))
        for _ in 0..<100 where !server.activity.generating {try await Task.sleep(for:.milliseconds(10))}
        try check(server.activity.generating,"stalled reader never reached engine")
        for _ in 0..<150 where server.hasEngineRequests {try await Task.sleep(for:.milliseconds(20))}
        try check(!server.hasEngineRequests && !server.activity.generating && server.activity.count()==0,"stalled reader held the engine")
    }

    @MainActor static func mixedQueue(port:Int,backend:Int) async throws {
        let server=LANServer(),one=LANAccess.alias
        let text=LocalModel(backend:.ollama,name:"text",capabilities:["text"])
        let clip=LocalModel(backend:.image,name:"clip",path:"fixture",imagePipeline:"ltx-mlx")
        var order=[String](),release=false
        let routing=LocalRouting(current:text,models:[text,clip],preferences:.standard,prepare:{target,_,_ in
            order.append(target.id)
            while !release && !Task.isCancelled {try? await Task.sleep(for:.milliseconds(5))}
            return nil // Observe scheduling without starting an engine.
        },record:{_,_ in preconditionFailure("failed activation counted")})
        try server.startLocal(port:port,backendPort:backend,name:text.name,model:text.name,ollama:true,
                              unified:true,routing:routing,onUsage:{_ in})
        defer {release=true;server.stop()}
        let base="http://127.0.0.1:\(port)/v1"
        let video=try request(base+"/videos/generations",body:["model":one,"prompt":"clip"])
        // Incomplete media bodies already consume memory, even before they join the engine queue.
        do {
            var uploads=[FileHandle]()
            defer {for file in uploads {try? file.close()}}
            for _ in 0..<4 {
                let file=try loopback(port)
                uploads.append(file)
                let head="POST /v1/videos/generations HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"
                try file.write(contentsOf:Data(head.utf8))
            }
            try await Task.sleep(for:.milliseconds(60))
            try check(try await fetch(video).0==429 && order.isEmpty,"Slow uploads bypassed queue limit")
            try check(try await fetch(request(base+"/models")).0==200,"Slow uploads blocked model listing")
        }
        try await Task.sleep(for:.milliseconds(60))
        let chat=try request(base+"/chat/completions",body:["model":one,"messages":[["role":"user","content":"hi"]]])
        var jobs=[Task<Int,Error>]()
        for req in [video,video,chat,chat] {
            jobs.append(Task {try await fetch(req).0})
            try await Task.sleep(for:.milliseconds(60))
        }
        try check(order==[clip.id],"Video was interrupted or ran in parallel")
        try check(try await fetch(request(base+"/models")).0==200,"Busy worker blocked catalog")
        try check(try await fetch(chat).0==429,"Queue limit was bypassed")
        release=true
        for job in jobs {try check(try await job.value==503,"Unexpected activation result")}
        try check(order==[clip.id,text.id,clip.id,text.id],"Short request blocked or video starved")

        // A preload valid on arrival can lose its public identity before it gets a turn.
        order.removeAll()
        release=false
        let active=Task {try await fetch(chat).0}
        for _ in 0..<100 where order.isEmpty {try await Task.sleep(for:.milliseconds(5))}
        let empty=try request(base+"/chat/completions",body:["model":one,"messages":[]])
        let stale=Task {try await fetch(empty).0}
        try await Task.sleep(for:.milliseconds(60))
        server.updateRouting(routing,unified:false)
        release=true
        try check(try await active.value==503,"Unexpected active request result")
        try check(try await stale.value==400 && order==[text.id],"Expired preload reached the engine after a mode switch")
    }

    @MainActor static func continuations(port:Int,backend:Int) async throws {
        let server=LANServer(),root="http://127.0.0.1:\(port)"
        var a=LocalModel(backend:.ollama,name:"state-a",size:10,maxContext:8192)
        let b=LocalModel(backend:.ollama,name:"state-b",size:5,maxContext:131072)
        var attempts=[String](),recorded=[String](),fail=false
        func state(_ selected:LocalModel)->LocalRouting {
            LocalRouting(current:selected,models:[a,b],preferences:.standard,isReady:true,prepare:{item,_,_ in
                attempts.append(item.name)
                if attempts.count==1 && a.notes.isEmpty {
                    a.notes=["Q4_K_M"]
                    server.updateRouting(state(a),unified:true)
                }
                if fail && item.name==a.name {throw EngineStartFailure()}
                return EngineRoute(port:backend,model:item.name,key:nil)
            },record:{_,item in
                precondition(item.name != "state-a" || item.notes==["Q4_K_M"])
                recorded.append(item.name)
            })
        }
        try server.startLocal(port:port,backendPort:backend,name:a.name,model:a.name,ollama:true,
                              unified:true,scheduler:EngineScheduler(),routing:state(a),onUsage:{_ in})
        defer {server.stop()}
        @discardableResult func post(_ body:Object,_ expected:Int=200)async throws -> Data {
            let route=body["prompt"]==nil ? "/v1/responses":"/api/generate"
            let result=try await fetch(request(root+route,body:body.merging(["model":LANAccess.alias]){_,v in v}))
            try check(result.0==expected,"Continuation \(route) \(result.0) expected \(expected)")
            return result.1
        }
        try await post(["input":"first","stream":true])
        try await post(["input":"second"])
        try await post(["prompt":"start","stream":true])
        try await post(["input":"invalid"],502)
        server.updateRouting(state(b),unified:true)
        let next:Object=["input":"follow","previous_response_id":"first"],native:Object=["prompt":"next","context":[1,2,3]]
        try await post(next)
        try await post(native)
        try await post(["input":"follow","previous_response_id":"second"])
        try check(recorded==Array(repeating:a.name,count:6),"Wrong continuation owner \(recorded)")
        func refs(_ ids:String...)->Object {["input":ids.map{["type":"item_reference","id":$0]}]}
        try await post(refs("msg-first"))
        var combined=refs("msg-first","msg-second")
        combined["previous_response_id"]="second"
        try await post(combined)
        try check(recorded==Array(repeating:a.name,count:8),"Wrong item owner")
        attempts.removeAll()
        try await post(refs("msg-invalid"),409)
        try await post(refs("msg-unknown"),409)
        try await post(refs(""),400)
        for id in ["invalid","unknown"] {try await post(["input":"follow","previous_response_id":id],409)}
        try await post(["prompt":"next","context":[1,2,3],"options":["num_predict":8190]],409)
        try await post(["prompt":"next","context":[1,true] as [Any]],400)
        try check(attempts.isEmpty,"Invalid continuation started a model")
        fail=true
        try await post(next,503)
        try await post(native,503)
        try check(attempts==[a.name,a.name],"Stateful startup retried elsewhere")
        fail=false
        try await post(["input":"first"])
        try await post(next,409)
        try await post(refs("msg-first"),409)
        try await post(["input":"other"])
        var mixed=refs("msg-second")
        mixed["previous_response_id"]="other"
        try await post(mixed,409)
        try await post(refs("msg-second","msg-other"),409)
        a.size+=1
        server.updateRouting(state(b),unified:true)
        try await post(native,409)
        try await post(refs("msg-second"),409)
        try check(attempts==[a.name,a.name,b.name,b.name] && recorded.dropFirst(8)==[b.name,b.name],"Ambiguous or stale owner reused")
        for prompt in ["bad","excess"] {
            let bad=try await post(["prompt":prompt,"stream":true])
            try check(String(decoding:bad,as:UTF8.self).contains("本机模型服务不可用"),"Invalid or oversized native response")
        }
        let large=try await post(["prompt":"long","stream":true])
        let reply=try JSONSerialization.jsonObject(with:large) as? Object
        guard let tokens=reply?["context"] as? [Int],tokens.count==50000,reply?["model"] as? String==LANAccess.alias
        else{throw Failure("Long native context truncated")}
        server.updateRouting(state(a),unified:true)
        try await post(["prompt":"more","context":tokens])
        try check(recorded.dropFirst(10)==[b.name,b.name],"Large context owner or usage")
        let source="data:application/pdf;base64,"+pdfSample("PDF sample").base64EncodedString()
        let part:Object=["type":"input_file","filename":"secret.pdf","file_data":source]
        let data=try await post(["input":[["role":"user","content":[part]] as Object]])
        try check(String(decoding:data,as:UTF8.self).contains("PDF received"),"Missing Responses PDF extract")
        a.reasoningLevels=[]
        a.capabilities=["文本","工具"]
        server.updateRouting(state(a),unified:true)
        try await post(["input":"budget-anchor"])
        let follow:Object=["input":"hi","previous_response_id":"budget-anchor","thinking_budget":16384]
        try await post(follow)
        try check(recorded.last==a.name,"Unsupported thinking budget changed the conversation owner")
        var capped=follow
        capped["max_output_tokens"]=16384
        try await post(capped,409)
    }

    @MainActor static func loadedContext(port:Int,backend:Int,host:LANHost) async throws {
        let a=LocalModel(backend:.ollama,name:"ctx-a",maxContext:32768)
        let b=LocalModel(backend:.ollama,name:"ctx-b",maxContext:32768)
        let key=String(repeating:"b",count:64)
        for shared in [false,true] {
            for (named,count,structured) in [(false,1,false),(true,1,false),(false,4,false),(false,4,true)] {
                let server=LANServer(),scheduler=EngineScheduler()
                defer {server.stop()}
                var attempts=[String]()
                func routing(_ current:LocalModel,_ ready:Bool)->LocalRouting {
                    LocalRouting(current:current,models:[a,b],preferences:.standard,isReady:ready,
                        actualContext:ready ? (current.id==a.id || count==1 ? 4096:32768):nil,prepare:{model,_,_ in
                            attempts.append(model.id)
                            if attempts.count==1 && count>1 {try await Task.sleep(for:.milliseconds(80))}
                            // A second small window or a queued batch must never bounce back to A.
                            server.updateRouting(routing(model,true),unified:true)
                            return EngineRoute(port:backend,model:"fixture-b",key:nil)
                        },record:{_,_ in})
                }
                let base:String
                if shared {
                    base=try server.start(host:host,backendPort:backend,model:LANAccess.alias,verifier:LANVerifier(key),
                        preferredPort:port,one:true,scheduler:scheduler,routing:routing(a,false),onLoss:{}).url
                }else {
                    try server.startLocal(port:port,backendPort:backend,name:a.name,model:a.name,ollama:true,
                                          unified:true,scheduler:scheduler,routing:routing(a,false),onUsage:{_ in})
                    base="http://127.0.0.1:\(port)/v1"
                }
                var body:Object=["model":LANAccess.alias,"messages":[["role":"user","content":"partial"]],"max_tokens":12000]
                if structured {
                    body["max_tokens"]=128
                    let schema=["type":"object","description":String(repeating:"字",count:5000)]
                    body["response_format"]=["type":"json_schema","json_schema":["name":"reply","schema":schema] as Object] as Object
                }
                if named {body["text_model"]=a.name}
                let req=try request(base+"/chat/completions",key:shared ? key:nil,body:body)
                let requests=(0..<count).map{_ in Task {try await fetch(req).0}}
                for request in requests {try check(try await request.value==200,"Post-load request failed")}
                let expected=named ? [a.id]:[a.id]+Array(repeating:b.id,count:count)
                try check(attempts==expected,"Post-load routing \(shared) \(named) \(attempts)")
            }
        }
    }

    static func pdfRequests(_ address:String,key:String?,model:String,pinned:String?=nil)async throws {
        let source="data:application/pdf;base64,"+pdfSample("PDF sample",pages:2).base64EncodedString()
        func post(_ data:String,_ token:String?)async throws->(Int,Data) {
            let file:Object=["type":"file","file":["filename":"secret.pdf","file_data":data]]
            var body:Object=["model":model,"messages":[["role":"user","content":[file]] as Object]]
            body["text_model"]=pinned
            return try await fetch(request(address+"/chat/completions",key:token,body:body))
        }
        if key != nil {try check(try await post("bad",nil).0==401,"PDF parsing bypassed authorization")}
        try check(try await post("https://example.invalid/secret.pdf",key).0==400,"External PDF URL accepted")
        let (empty,why)=try await post("data:application/pdf;base64,"+pdfSample().base64EncodedString(),key)
        try check(empty==422 && String(decoding:why,as:UTF8.self).contains("pdf_no_text"),"Blank PDF did not fail explicitly")
        let (ok,reply)=try await post(source,key)
        try check(ok==200 && String(decoding:reply,as:UTF8.self).contains("PDF received"),"Missing chat PDF extract")
    }

    @MainActor static func replyDecisions(port:Int,backend:Int,host:LANHost,verifier:LANVerifier,key:String) async throws {
        let file=URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("reply-events.json")
        let fixtures=try JSONSerialization.jsonObject(with:Data(contentsOf:file)) as! Object
        let suite="glimmer.gateway.tests."+UUID().uuidString
        let prefs=UserDefaults(suiteName:suite)!
        defer {prefs.removePersistentDomain(forName:suite)}
        let item=LocalModel(backend:.ollama,name:"fixture-a",maxContext:8192,capabilities:["文本","思考"],reasoningLevels:["low","high"])
        let roomy=LocalModel(backend:.ollama,name:"roomy",maxContext:32768,capabilities:["文本","思考"],reasoningLevels:["low","high"])
        let worker=LocalModel(backend:.ollama,name:"worker",maxContext:32768,capabilities:["文本","工具"],reasoningLevels:[])
        var accepted=[String](),calls=0
        var lastUsage=UsageCount()
        let state=LocalRouting(current:item,models:[item,worker,roomy],preferences:prefs,isReady:true,actualContext:8192,prepare:{target,_,_ in
            EngineRoute(port:backend,model:target.name,key:nil,effort:target.reasoningPolicy(prefs),
                        acceptEffort:{level,_ in accepted.append(level)})
        },record:{count,_ in calls+=count.calls;lastUsage=count})
        for mode in ["lan",LANAccess.alias,item.name] {
            let server=LANServer()
            defer {server.stop()}
            let address:String
            if mode=="lan" {
                address=try server.start(host:host,backendPort:backend,model:LANAccess.alias,verifier:verifier,
                                         one:true,routing:state,onLoss:{}).url
            }else{
                try server.startLocal(port:port,backendPort:backend,name:item.name,model:item.name,ollama:true,
                                      unified:mode==LANAccess.alias,scheduler:EngineScheduler(),routing:state,onUsage:{_ in})
                address="http://127.0.0.1:\(port)/v1"
            }
            for (i,row) in (fixtures["gateway"] as! [Object]).enumerated() {
                let before=calls,label="\(mode) gateway #\(i)"
                accepted.removeAll()
                var body:Object=["model":mode=="lan" ? LANAccess.alias:mode,"reasoning_effort":"low",
                                 "stream":row["stream"] as? Bool ?? false,"messages":[["role":"user","content":"gateway-\(i)"]]]
                if let include=row["include"] as? Bool {body["stream_options"]=["include_usage":include]}
                let (code,data)=try await fetch(request(address+"/chat/completions",key:mode=="lan" ? key:nil,body:body))
                let text=String(decoding:data,as:UTF8.self)
                try check(code==row["status"] as? Int,"\(label) status \(code)")
                if code>=400 || row["error"] as? Bool==true {try check(text.contains("error"),"\(label) lost error")}
                if mode != item.name {try check(!text.contains("private-path"),"\(label) private engine path")}
                await Task.yield()
                try check(accepted==(row["accept"] as? Bool==true ? ["low"]:[]),"\(label) effort \(accepted)")
                try check(calls-before==(row["meter"] as? Bool==true ? 1:0),"\(label) usage")
                for field in row["keep"] as? [String] ?? [] {
                    try check(text.contains(field),"\(label) lost \(field)")
                }
                if let counts=row["counts"] as? [Int] {
                    try check([lastUsage.input,lastUsage.output,lastUsage.cache]==counts && lastUsage.total==counts.reduce(0,+),"\(label) revised counts")
                }
                if row["protocolError"] as? Bool==true {
                    try check(text.contains("\"error\":") && !text.contains("[DONE]") && !text.contains("private-path"),"\(label) protocol error")
                }
                if let include=row["include"] as? Bool {
                    try check(text.contains("total_completion_time_sec")==include && text.contains("prompt_tokens")==include &&
                              text.contains("[DONE]") && text.contains("\"ok\""),"\(label) timing visibility")
                    try check(lastUsage.total==22 && lastUsage.timedTokens==10 && lastUsage.seconds==0.5,"\(label) internal timing")
                }
            }
            if mode != item.name {
                for (field,budget) in [("thinking",4096),("reasoning",16384)] {
                    let prompt="budget-\(field)-"+(mode=="lan" ? "shared":"local")
                    let body:Object=["model":LANAccess.alias,field:["budget_tokens":budget,"ignored":"x"] as Object,
                                     "messages":[["role":"user","content":prompt]]]
                    let (code,_)=try await fetch(request(address+"/chat/completions",key:mode=="lan" ? key:nil,body:body))
                    try check(code==200,prompt)
                }
                accepted.removeAll()
                let body:Object=["model":LANAccess.alias,"reasoning_effort":"low","tool_choice":"required",
                                 "messages":[["role":"user","content":"worker-request"]]]
                let (code,_)=try await fetch(request(address+"/chat/completions",key:mode=="lan" ? key:nil,body:body))
                await Task.yield()
                try check(code==200 && accepted.isEmpty,"\(mode) tool request should not set an unsupported effort")
                var plain=worker,reasoner=roomy
                plain.maxContext=8192
                reasoner.capabilities=["文本","工具","思考"]
                let mixed=LocalRouting(current:plain,models:[plain,reasoner],preferences:prefs,isReady:true,
                                       actualContext:8192,prepare:{target,_,_ in
                    EngineRoute(port:backend,model:target.name,key:nil,effort:target.reasoningPolicy(prefs))
                },record:{_,_ in})
                server.updateRouting(mixed,unified:true)
                let cases:[(Object,String)]=[
                    (["think":false,"thinking_budget":128],plain.name),
                    (["reasoning":["enabled":false,"budget_tokens":128] as Object],plain.name),
                    (["thinking_budget":128],reasoner.name)
                ]
                for (fields,target) in cases {
                    var chat=fields
                    chat["model"]=LANAccess.alias
                    chat["tool_choice"]="required"
                    chat["messages"]=[["role":"user","content":"intent-"+target]]
                    let (code,_)=try await fetch(request(address+"/chat/completions",key:mode=="lan" ? key:nil,body:chat))
                    try check(code==200,"\(mode) conflicting thinking flags \(fields)")
                }
            }
        }
    }

    @MainActor static func run() async throws {
        let cases=URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("wake-inputs.json")
        let inputs=try JSONSerialization.jsonObject(with:Data(contentsOf:cases)) as! [[Any]]
        for row in inputs {
            var request=row[2] as! Object
            request["model"]=LANAccess.alias
            try check(LocalRouting.canActivate(request,route:row[0] as! String)==(row[1] as! Bool),"Wake case failed: \(row)")
        }
        try check(DeviceActivity(remote:2,local:true).count(includingHost:true)==3,"duplicate self connection")
        try check(DeviceActivity(remote:2).count(includingHost:true)==3,"local API omitted")
        try check(DeviceActivity(remote:2).count()==2,"idle host included")
        let local = LANHost(ip: "192.168.5.8", mask: "255.255.255.0", interface: "en0")
        try check(local.deviceAddress(inet_addr("127.0.0.1"))==inet_addr(local.ip),"secondary host address counted separately")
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
        var devices=[Int]()
        guard let verifier=try await keys.verifier(allowCreation:true) else {throw Failure("missing verifier")}
        let access = try server.start(host:host,backendPort:backend,model:"fixture-a",verifier:verifier,
                                      onDevices:{devices.append($0.count())},onUsage:{measured.add($0)},onLoss:{})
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
        let invalidParameters:[Object]=[
            ["max_tokens":true],["max_completion_tokens":"8"],["stream":1],["parallel_tool_calls":0],
            ["temperature":-1],["top_p":1.5],["frequency_penalty":3],["presence_penalty":false],
            ["stop":["ok",42] as [Any]],["tool_choice":"invalid"],["modalities":["audio"]],
            ["response_format":"json"],["response_format":["type":"unknown"]],["response_format":["type":"json_schema"]],
            ["response_format":["type":"json_schema","json_schema":["name":"x","schema":["type":"object"],"strict":1] as Object] as Object],
            ["response_format":["type":"json_schema","json_schema":["name":"x","schema":["items":["$ref":"https://example.invalid"]]] as Object] as Object]
        ]
        for fields in invalidParameters {
            let body=fields.merging(["model":a.model,"messages":[text]]){v,_ in v}
            try check(try await fetch(request(endpoint,key:a.key,body:body)).0==400,"Invalid parameter reached engine: \(fields)")
        }
        let media: [String: Any] = ["type": "image_url", "image_url": ["url": "https://example.invalid/image.jpg"]]
        let badInput = try request(endpoint, key: a.key, body: [
            "model": a.model, "messages": [["role": "user", "content": [media]]]
        ])
        try check((400..<500).contains(try await fetch(badInput).0), "non-text input accepted")
        try check(server.activity.count()==0 && devices==[1,0],"only the authorized model list should have counted")
        let call = try request(endpoint, key: a.key, body: [
            "model": a.model, "messages": [text], "reasoning_effort": "off",
            "response_format":["type":"json_object","extra":"drop"],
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
        // The model sent a complete event, but the upstream fixture keeps its socket open.
        for _ in 0..<100 where server.hasEngineRequests {try await Task.sleep(for:.milliseconds(10))}
        try check(!server.hasEngineRequests && !server.activity.generating,"finished SSE still blocks a switch")
        try check(try await final.next()==nil,"SSE did not finish")
        let (partialStatus,partialBody)=try await fetch(chat(a,"partial-json"))
        try check(partialStatus==502 && !String(decoding:partialBody,as:UTF8.self).contains("private-partial"),
                  "truncated upstream JSON was relayed as a successful reply")
        try check(!server.hasEngineRequests,"interrupted JSON held the queue")
        let (streamStatus,partialStream)=try await fetch(chat(a,"partial-stream",stream:true))
        try check(streamStatus==200 && !String(decoding:partialStream,as:UTF8.self).contains("HTTP/"),
                  "upstream interruption sent a second HTTP response")
        for stream in [false,true] {
            let (_,reply)=try await fetch(chat(a,"engine-error",stream:stream))
            let error=String(decoding:reply,as:UTF8.self)
            try check(error.contains("error") && !error.contains("private-path"),"missing error or exposed engine path")
            try check(!server.hasEngineRequests,"engine error held queue after failure")
        }
        server.stop()
        try check(!server.hasRequests, "stopped relay blocks updates")
        try check(server.activity.count()==0 && !server.activity.generating && devices.last==0 && devices.allSatisfy{(0...1).contains($0)},
                  "duplicate or stale device count after shutdown")
        try check(measured==UsageCount(calls:6,reported:6,input:75,output:20,cache:12),"missing terminal usage or cancellation counted")
        var probe=ReplyMeter()
        probe.streaming=true
        probe.includeUsage=true
        let metrics=Data("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n".utf8)
        var output=Data()
        for byte in metrics {output.append(probe.receive(Data([byte])))}
        try check(output==metrics && probe.finish().usage?.total==4,"split SSE usage")
        var empty=ReplyMeter(streaming:true)
        let marker=Data(": keepalive\n\ndata: [DONE]\n\n".utf8)
        try check(empty.receive(marker)==marker && empty.streamEnded && empty.finish().usage==nil,"empty SSE counted")
        for stream in [false,true] {
            var native=ReplyMeter(streaming:stream,native:true)
            let last=Data("{\"done\":true,\"prompt_eval_count\":7,\"eval_count\":2,\"response\":\"ok\"}\n".utf8)
            try check(native.receive(last)==last && native.streamEnded && native.terminalUsage?.total==9,"native terminator held until EOF")
        }
        let multi="event: message\r\ndata: {\"model\":\"local\",\r\ndata: \"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\n" +
                  "data: {\"choices\":[],\ndata: \"usage\":{\"prompt_tokens\":8,\ndata: \"completion_tokens\":3}}\n\ndata: [DONE]\n\n"
        for include in [false,true] {
            var one=ReplyMeter(streaming:true,includeUsage:include)
            one.publicID=LANAccess.alias
            var bytes=Data()
            for byte in multi.utf8 {bytes.append(one.receive(Data([byte])))}
            let text=String(decoding:bytes,as:UTF8.self)
            try check(one.streamEnded && one.terminalUsage?.total==11,"multiline SSE usage")
            try check(text.contains("你好") && !text.contains("local") && text.contains(LANAccess.alias) &&
                      text.contains("usage")==include,"multiline SSE visibility")
        }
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
                    var meter=ReplyMeter(streaming:stream,responses:true)
                    let usage=metrics ? #"{"input_tokens":6,"output_tokens":2,"input_tokens_details":{"cached_tokens":1}}"#:"null"
                    let response=#"{"status":"\#(status)","error":null,"usage":\#(usage)}"#
                    let event=#"{"type":"response.\#(status)","response":\#(response)}"#
                    let bytes=Data((stream ? "data: "+event+"\n\n":response).utf8)
                    try check(meter.receive(bytes)==bytes,"Responses API payload changed")
                    if stream {
                        let pending=["queued","in_progress"].contains(status)
                        try check(meter.streamEnded != pending,"Responses terminator \(status)")
                        if pending {_=meter.receive(marker)}
                    }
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
        try await pdfRequests(b.url,key:b.key,model:b.model)
        let replacement = try await keys.reset()
        server.replaceKey(replacement)
        try check(replacement != verifier, "reset did not rotate the key")
        try check(try await fetch(request(b.url + "/models", key: a.key)).0 == 401, "stale key accepted")
        let saved = try await keys.keyForCopy(replacement)
        try check(LANVerifier(saved) == replacement, "new key not retained")
        let renewed=Client(access:b.access,key:saved)
        try await list(renewed)
        for stream in [false,true] {
            for prompt in ["limit","partial","tool"] {
                let (code,bytes)=try await fetch(chat(renewed,prompt,stream:stream))
                let text=String(decoding:bytes,as:UTF8.self)
                try check(code==(!stream && prompt=="limit" ? 422:200),"wrong chat limit status")
                try check(text.contains("empty_output_limit") == (prompt=="limit"),"misclassified limited reply")
                if !stream {try check(!text.contains("hidden"),"reasoning exposed in error")}
                if stream {try check(text.contains("[DONE]"),"lost terminal event")}
                if prompt != "limit" {try check(text.contains(prompt=="tool" ? "tool_calls":"answer"),"lost valid answer")}
            }
        }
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
        let previous=Int(CommandLine.arguments[2])!
        var wakes=0,available=false
        var hold:CheckedContinuation<Void,Never>?
        var pause=false
        let engine:EngineProvider={mayWake in
            guard mayWake else{return nil}
            wakes+=1
            if pause {await withCheckedContinuation {hold=$0}}
            return available ? EngineRoute(port:backend,model:a.model,key:engineKey):nil
        }
        let localServer=LANServer()
        defer {localServer.stop()}
        var localUsage=UsageCount(), sharedUsage=UsageCount()
        try localServer.startLocal(port:taken,backendPort:previous,name:a.model,model:"old-instance",ollama:true,
                                   engine:engine) {localUsage.add($0)}
        let shared=try server.start(host:host,backendPort:previous,model:"disk-model",verifier:replacement,upstreamModel:"old-instance",legacyID:"old-instance",
                                    engine:engine,onUsage:{sharedUsage.add($0)},onLoss:{})
        try check(shared.model=="disk-model","engine alias published instead of disk name")
        try await list(Client(access:shared,key:saved))
        let alias=Client(access:LANAccess(url:shared.url,verifier:replacement,model:a.model),key:saved)
        try check(try await fetch(chat(alias,"strata")).0==400,"backend alias accepted as public model")
        try check(try await fetch(request(shared.url+"/models",key:engineKey)).0==401,"upstream token accepted by public gateway")

        let original=Client(access:access,key:"client-only")
        let current=Client(access:LANAccess(url:a.url,verifier:replacement,model:"Glimmer One"),key:"client-only")
        let legacy=Client(access:LANAccess(url:a.url,verifier:replacement,model:"Glimmer Current"),key:"client-only")
        let remote=Client(access:shared,key:saved)
        try await list(original,local:true)
        try check(try await fetch(chat(current,"strata")).0==404,"alias accepted while off")
        localServer.setUnifiedAccess(true)
        for (url,rows,key) in [(a.url+"/models","data","id"),(root+"api/tags","models","name")] {
            let (status,bytes)=try await fetch(request(url))
            let listing=try JSONSerialization.jsonObject(with:bytes) as? [String:Any]
            let ids=(listing?[rows] as? [[String:Any]])?.compactMap{$0[key] as? String}
            try check(status==200 && ids==[current.model],"unified listing leaked a raw ID")
        }
        let detail="/models/Glimmer%20One"
        let (detailCode,modelDetails)=try await fetch(request(a.url+detail))
        let info=try JSONSerialization.jsonObject(with:modelDetails) as? Object
        try check(detailCode==200 && info?["id"] as? String==current.model,"Alias detail probe failed")
        try check(try await fetch(request(root+"models")).0==200,"Root local catalog missing")
        try check(try await fetch(request(a.url+"/models/missing")).0==404,"Unknown model detail")
        try check(try await fetch(request(root+"api/ps")).0==200,"sleeping status unavailable")
        try check(try await fetch(request(root+"api/show",body:["model":current.model])).0==503,"metadata woke engine")
        for raw in [legacy.model,original.model,"old-instance",current.model+":latest",""] {
            for route in ["api/show","api/chat","api/generate","v1/responses","v1/chat/completions","v1/completions"] {
                try check(try await fetch(request(root+route,body:["model":raw])).0==404,"unexpected model allowed in One mode")
            }
        }
        try check(try await fetch(request(endpoint,body:["messages":[text]])).0==404,"missing ID accepted")
        try check(try await fetch(request(root+"api/show",body:["name":original.model])).0==404,"raw name accepted")
        try check(try await fetch(request(root+"api/show",body:["name":current.model])).0==503,"valid metadata request rejected")
        try check(try await fetch(request(endpoint,body:["model":current.model,"messages":[]])).0==400,"invalid chat woke engine")
        let blank:Object=["role":"user","content":[["type":"text","text":" "]]]
        try check(try await fetch(request(endpoint,body:["model":current.model,"messages":[blank]])).0==400,"empty text block woke engine")
        try check(try await fetch(request(shared.url+"/chat/completions",key:saved,
                                         body:["model":shared.model,"messages":[blank]])).0==400,"LAN empty text block woke engine")
        try check(try await fetch(request(shared.url+"/chat/completions",key:saved,
                                         body:["model":current.model,"messages":[text]])).0==400,"LAN alias accepted")
        try check(try await fetch(chat(Client(access:shared,key:"invalid"),"strata")).0==401,"unauthorized chat")
        try check(localServer.lastActivity==nil && server.lastActivity==nil && wakes==0,"probe counted as activity")
        pause=true
        let loading=Task {try await fetch(chat(current,"strata"))}
        for _ in 0..<100 where hold==nil {try await Task.sleep(for:.milliseconds(10))}
        let loadingActivity=localServer.activity
        hold?.resume()
        hold=nil
        pause=false
        try check(loadingActivity.local && !loadingActivity.generating,"local wake should count as one device before generation")
        try check(try await loading.value.0==503 && wakes==1,"wake failure missing")
        try check(localServer.activity.count()==0 && localUsage.calls==0,"failed wake left a device or usage behind")
        available=true
        try await checkEngineRelay(current,engineKey:engineKey)
        try check(localServer.lastActivity != nil && wakes==3,"missing local activity")
        localServer.setUnifiedAccess(false)
        try await list(original,local:true)
        try check(try await fetch(chat(current,"strata")).0==404,"disabled alias accepted")
        try check(try await fetch(chat(legacy,"strata")).0==404,"legacy alias accepted while disabled")

        // Let an authorized request start waking, then revoke access before it can forward.
        pause=true
        let pending=Task {try? await fetch(chat(remote,"revoked"))}
        for _ in 0..<100 where hold==nil {try await Task.sleep(for:.milliseconds(10))}
        try check(hold != nil && server.hasRequests && server.hasEngineRequests && server.activity.count()==1 && !server.activity.generating,"pending wake not tracked")
        try check(localServer.activity.count()==0,"local listener counted as a shared device")
        let rotated=try await keys.reset()
        server.replaceKey(rotated)
        try check(server.activity.count()==0,"revoked device remained connected")
        pause=false
        hold?.resume()
        try check(await pending.value==nil,"revoked generation resumed")
        try check(!server.hasRequests && !server.hasEngineRequests && server.lastActivity != nil,"cancelled wake not released")
        let oldClient=LANAccess(url:shared.url,verifier:rotated,model:"old-instance")
        let next=Client(access:oldClient,key:try await keys.keyForCopy(rotated))
        try await checkEngineRelay(next,engineKey:engineKey)
        try check(wakes==6,"unauthorized or metadata request woke engine")
        localServer.setUnifiedAccess(true)
        available=false
        func emptyResult(_ id:String)async throws->Int {
            let assistant:Object=["role":"assistant","content":NSNull(),"tool_calls":[["id":"call1"]]]
            let output:Object=["role":"tool","content":"","tool_call_id":id]
            return try await fetch(request(endpoint,body:["model":current.model,"messages":[assistant,output]])).0
        }
        try check(try await emptyResult("missing")==400 && wakes==6,"Unrelated tool result woke engine")
        try check(try await emptyResult("call1")==503 && wakes==7,"An empty tool result should resume its call")
        let refusal:Object=["role":"assistant","content":NSNull(),"refusal":"无法回答"]
        func replay(_ messages:[Object])async throws->Int {
            try await fetch(request(shared.url+"/chat/completions",key:next.key,body:["model":shared.model,"messages":messages])).0
        }
        try check(try await replay([refusal])==400 && wakes==7,"A refusal alone woke the engine")
        try check(try await replay([refusal,["role":"user","content":"继续"]])==503 && wakes==8,"Refusal in history blocked wake")
        localServer.stop()
        server.stop()
        let repository="registry:5000/library/example"
        for (name,suffix,expected) in [(repository,":latest",503),(repository+":q4",":latest",404),
                                      (repository+":latest",":latest",404)] {
            try localServer.startLocal(port:taken,backendPort:previous,name:name,model:"private-id",ollama:true,
                                       engine:engine) {_ in preconditionFailure("alias probe counted")}
            let status=try await fetch(request(root+"api/show",body:["model":name+suffix])).0
            try check(status==expected,"incorrect :latest alias for \(name)")
            localServer.stop()
        }
        var completed=UsageCount()
        try localServer.startLocal(port:taken,backendPort:backend,name:a.model,model:a.model,ollama:true) {completed.add($0)}
        try check(try await fetch(chat(original,"partial-json")).0==502 && completed.calls==0,
                  "truncated local reply counted or returned as success")
        for mime in ["text/event-stream","application/x-ndjson","application/json"] {
            let responses=mime=="text/event-stream"
            let path=responses ? "v1/responses":"api/generate"
            let params:Object=["model":a.model,"stream":true,(responses ? "input":"prompt"):mime]
            let (code,body)=try await fetch(request(root+path,body:params))
            try check(code==200 && String(decoding:body,as:UTF8.self).contains(responses ? "response.completed":"\"done\":true"),"lost terminal data \(mime)")
            try check(!localServer.hasEngineRequests && !localServer.activity.generating,"terminal \(mime) still blocking model switch")
        }
        for state in ["completed","incomplete","cancelled","failed"] {
            let params:Object=["model":a.model,"stream":true,"input":"event-"+state]
            let (code,body)=try await fetch(request(root+"v1/responses",body:params))
            try check(code==200 && String(decoding:body,as:UTF8.self).contains("event: response."+state),"lost SSE envelope")
            try check(!localServer.hasEngineRequests,"metadata terminal still blocks a switch")
        }
        try check(completed==UsageCount(calls:5,reported:5,input:35,output:10),"incorrect per-stream usage")
        localServer.stop()
        try await continuations(port:taken,backend:backend)
        try await loadedContext(port:taken,backend:backend,host:host)
        try await parallelQueue(port:taken,backend:backend,host:host,verifier:rotated,key:next.key)
        try await mixedQueue(port:taken,backend:backend)
        try await stalledReader(port:taken,backend:backend)
        // A mode switch can immediately reuse the same port, without waiting a run-loop tick.
        for _ in 0..<32 {
            try localServer.startLocal(port:taken,backendPort:backend,name:a.model,model:a.model,ollama:true) {_ in}
            localServer.stop()
        }
        try await replyDecisions(port:taken,backend:backend,host:host,verifier:rotated,key:next.key)
        let plain=LocalModel(backend:.ollama,name:"text",path:"/private/hidden.gguf",maxContext:32768,capabilities:["text"])
        let vision=LocalModel(backend:.ollama,name:"fixture-a",capabilities:["vision"])
        let disk=LocalModel(backend:.gguf,name:vision.name,path:"/private/same.gguf")
        let spare=LocalModel(backend:.ollama,name:"spare")
        for fault in ["busy","start","generation"] {
            var attempts=[String]()
            let route=LocalRouting(current:plain,models:[plain,vision,spare],preferences:.standard,prepare:{target,wake,one in
                attempts.append(target.id)
                if fault=="start" {throw EngineStartFailure()}
                if fault=="generation" {return EngineRoute(port:backend,model:vision.name,key:nil)}
                return nil
            },record:{_,_ in preconditionFailure("Failed generation counted")})
            try localServer.startLocal(port:taken,backendPort:backend,name:plain.name,model:plain.name,ollama:true,
                                       scheduler:EngineScheduler(),routing:route,onUsage:{_ in})
            let body:Object=["model":LANAccess.alias,"messages":[["role":"user","content":"partial-json"]]]
            let code=try await fetch(request(endpoint,body:body)).0
            try check(code==(fault=="generation" ? 502:503) && attempts.count==(fault=="start" ? 2:1) &&
                      Set(attempts).count==attempts.count,"Incorrect retry on \(fault): \(attempts)")
            localServer.stop()
        }
        let mixed=LocalRouting(current:disk,models:[disk,vision],preferences:.standard,
                               prepare:{_,_,_ in preconditionFailure("Listing models attempted to start an engine")},record:{_,_ in})
        try localServer.startLocal(port:taken,backendPort:backend,name:disk.name,model:disk.name,ollama:false,routing:mixed) {_ in}
        let (tagStatus,tagData)=try await fetch(request(root+"api/tags"))
        let tags=try JSONSerialization.jsonObject(with:tagData) as? Object
        try check(tagStatus==200 && (tags?["models"] as? [Object])?.compactMap{$0["name"] as? String}==[vision.name,LANAccess.alias],
                  "A selected GGUF masked the native Ollama catalog")
        localServer.stop()
        let routing=LocalRouting(current:plain,models:[plain,vision],preferences:.standard,prepare:{target,wake,one in
            guard target.matchesSource(of:vision) && wake && one else{return nil}
            return EngineRoute(port:backend,model:vision.name,key:nil)
        },record:{_,_ in})
        do {
            var model=LocalModel(backend:.ollama,name:"fixture-a",maxContext:16384,capabilities:["audio","video","reasoning"])
            model.reasoningLevels=["low","xhigh"]
            let suite="glimmer.effort.tests."+UUID().uuidString
            let prefs=UserDefaults(suiteName:suite)!
            defer {prefs.removePersistentDomain(forName:suite)}
            prefs.set("xhigh",forKey:model.effortKey)
            let fixed=try server.start(host:host,backendPort:backend,model:model.name,verifier:rotated,onLoss:{})
            let loaded=LocalRouting(current:model,models:[model,plain],preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            server.updateRouting(loaded,unified:false)
            let (_,info)=try await fetch(request(fixed.url+"/models",key:next.key))
            let entries=(try JSONSerialization.jsonObject(with:info) as? Object)?["data"] as? [Object]
            try check(entries?.count==1 && entries?.first?["id"] as? String==model.name &&
                      entries?.first?["reasoning_levels"] as? [String]==["low","xhigh"] &&
                      entries?.first?["reasoning_effort"]==nil,"Fixed share lost the active engine scale")
            server.stop()
            let state=LocalRouting(current:plain,models:[plain,model],preferences:prefs,isReady:true,actualContext:8192,prepare:{target,_,_ in
                guard target.id==model.id else{return nil}
                return EngineRoute(port:backend,model:model.name,key:nil,effort:target.reasoningPolicy(prefs))
            },record:{_,_ in})
            let shared=try server.start(host:host,backendPort:backend,model:LANAccess.alias,verifier:rotated,
                                        one:true,routing:state,onLoss:{})
            defer {server.stop()}
            let path=shared.url+"/opencode/models"
            try check(try await fetch(request(path)).0==401,"Discovery bypassed authentication")
            try check(try await fetch(request(shared.url+"/opencode.json",key:next.key)).0==404,"Public bootstrap")
            let (_,data)=try await fetch(request(path,key:next.key))
            let rows=(try JSONSerialization.jsonObject(with:data) as? Object)?["data"] as? [Object]
            try check(rows?.count==1 && rows?.first?["id"] as? String==LANAccess.alias &&
                      (rows?.first?["architecture"] as? Object)?["input_modalities"] as? [String]==["text","audio","video","file"],
                      "Unexpected network discovery")
            try check((rows?.first?["reasoning"] as? Object)?["supported_efforts"] as? [String]==["low","xhigh"],
                      "Missing network effort variants")
            try check(rows?.first?["context_length"] as? Int==8192 && rows?.first?["variants"]==nil &&
                      rows?.first?["reasoning_effort"]==nil,"Unexpected One discovery context or private fields")
            let unknown=LocalModel(backend:.compatible,name:"unknown")
            let partial=LocalRouting(current:plain,models:[plain,unknown],preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            server.updateRouting(partial,unified:true)
            let (_,unspecified)=try await fetch(request(path,key:next.key))
            let noLimit=(try JSONSerialization.jsonObject(with:unspecified) as? Object)?["data"] as? [Object]
            try check(noLimit?.count==1 && noLimit?.first?["context_length"]==nil,"Guessed unknown network context")
            server.updateRouting(state,unified:true)
            try check(try await fetch(request(shared.url+"/chat/completions",key:next.key,
                body:["model":LANAccess.alias,"messages":[text],"reasoning_effort":"medium"])).0==422,
                "A stale client effort must not run at a higher default")
            let (_,raw)=try await fetch(request(shared.url+"/models",key:next.key))
            let publicRows=(try JSONSerialization.jsonObject(with:raw) as? Object)?["data"] as? [Object]
            try check(publicRows?.first?["reasoning_levels"] as? [String]==["low","xhigh"] &&
                      publicRows?.first?["reasoning_effort"]==nil && publicRows?.first?["context_length"]==nil,
                      "Shared levels must not contain user preferences")
            func send(_ url:String)async throws->Int {
                let audio:Object=["type":"input_audio","input_audio":["data":"UklGRjAAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQwAAAAAAAAAAAAAAAAAAAA=","format":"wav","extra":"strip"]]
                let movie:Object=["type":"video_url","video_url":["url":url,"extra":"strip"]]
                let messages:[Object]=[["role":"user","content":[audio,movie]]]
                return try await fetch(request(shared.url+"/chat/completions",key:next.key,
                    body:["model":LANAccess.alias,"messages":messages])).0
            }
            for url in ["file:///etc/hosts","https://invalid.example/clip.mp4","data:video/mp4;base64,AA=="] {
                try check(try await send(url)==400,"Invalid media")
            }
            try check(try await send("data:video/mp4;base64,AAAADGZ0eXAxMjM0AAAADG1vb3YxMjM0AAAADG1kYXQxMjM0")==200,"Shared mixed media")
        }
        let one=try server.start(host:host,backendPort:backend,model:LANAccess.alias,verifier:rotated,one:true,routing:routing,onLoss:{})
        defer {server.stop()}
        try await list(Client(access:one,key:next.key))
        try check(try await fetch(request(one.url+detail)).0==401,"Unauthenticated detail")
        try check(try await fetch(request(one.url+detail,key:next.key)).0==200,"Shared alias detail")
        try check(try await fetch(request(one.url+"/models/fixture-a",key:next.key)).0==404,"Shared catalog exposed upstream")
        func photo(_ url:String)async throws->(Int,Data) {
            let image:Object=["type":"image_url","image_url":["url":url,"extra":true] as Object]
            return try await fetch(request(one.url+"/chat/completions",key:next.key,body:[
                "model":LANAccess.alias,"stream":true,"messages":[["role":"user","content":[image]] as Object]
            ]))
        }
        for bad in ["file:///tmp/a.png","https://example.org/img.png","data:image/jpeg;base64,QQ=="] {
            try check(try await photo(bad).0==400,"Invalid vision input reached engine")
        }
        let (status,reply)=try await photo("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        let visionAnswer=try JSONSerialization.jsonObject(with:reply) as? Object
        try check(status==200 && visionAnswer?["model"] as? String==LANAccess.alias,"One vision route or public ID")
        try localServer.startLocal(port:taken,backendPort:backend,name:plain.name,model:plain.name,ollama:true,
                                   routing:routing,onUsage:{_ in})
        try await pdfRequests(a.url,key:nil,model:LANAccess.alias,pinned:vision.name)
        try await pdfRequests(one.url,key:next.key,model:LANAccess.alias,pinned:vision.name)
        for path in [a.url+"/models",root+"models"] {
            let (status,data)=try await fetch(request(path))
            let json=try JSONSerialization.jsonObject(with:data) as? Object
            let rows=json?["data"] as? [Object]
            let info=json?["glimmer"] as? Object
            let routes=info?["routes"] as? [String:[String:String]]
            try check(status==200 && info?["provider_name"] as? String=="Glimmer · Mac" &&
                      info?["provider_id"] as? String=="glimmer" && info?["group_id"] as? String=="glimmer-mac" &&
                      info?["platform"] as? String=="macOS" &&
                      info?["base_url"] as? String==a.url && info?["authentication"] as? String=="none" &&
                      info?["group_by"] as? String=="base_url" && info?["protocol"] as? String=="openai-compatible" &&
                      info?["unified_model"] as? String==LANAccess.alias,"Missing local Agent configuration")
            try check(routes==["chat":["path":"/chat/completions","selector":"text_model"]],"Unsupported media routes")
            try check(rows?.compactMap{$0["id"] as? String}==[plain.name,vision.name,LANAccess.alias] &&
                      rows?.first?["name"] as? String==plain.title && rows?.first?["max_context"] as? Int==32768 &&
                      rows?.last?["max_context"]==nil && (rows?.last?["capabilities"] as? Object)?["chat_vision"] as? Bool==true &&
                      !String(decoding:data,as:UTF8.self).contains("hidden.gguf"),"Wrong public Agent fields")
        }
        let picture:Object=["type":"image_url","image_url":["url":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="]]
        for (address,key) in [(endpoint,nil),(one.url+"/chat/completions",Optional(next.key))] {
            func pinned(_ name:Any,_ overrides:Object=[:]) async throws->Int {
                let body:Object=["model":LANAccess.alias,"text_model":name,"messages":[["role":"user","content":"pinned"]]]
                return try await fetch(request(address,key:key,body:body.merging(overrides){_,v in v})).0
            }
            let schema:Object=["type":"object","properties":["value":["$ref":"#/$defs/item"]],"$defs":["item":["type":"string"]]]
            let format:Object=["type":"json_schema","json_schema":["name":"answer","schema":schema,"strict":true] as Object]
            try check(try await pinned(vision.name,["response_format":format])==200,"Explicit One text model was ignored")
            for bad in [LANAccess.alias,"","  ",42,NSNull()] as [Any] {
                try check(try await pinned(bad)==400,"Invalid text selector")
            }
            try check(try await pinned("missing")==404,"Unknown selector silently fell back")
            for (path,keyName) in [(ImageOptions.generate,"image_model"),(ImageOptions.video,"video_model")] {
                let url=String(address.dropLast("/v1/chat/completions".count))+path
                let fields:Object=["model":LANAccess.alias,"prompt":"test"]
                for (name,expected) in [("missing",404),(" ",400)] {
                    let media=fields.merging([keyName:name]){_,v in v}
                    try check(try await fetch(request(url,key:key,body:media)).0==expected,"Wrong status for \(keyName)")
                }
            }
            try check(try await pinned(vision.name,["image_model":"image"])==400,"Mixed selectors")
            try check(try await pinned(vision.name,["model":plain.name])>=400,"Bypassed One ID")
            try check(try await pinned(plain.name,["messages":[["role":"user","content":[picture]] as Object]])==404,
                      "Explicit text-only model accepted image input")
        }
        for address in [endpoint,root+"chat/completions"] {
            let (localCode,localReply)=try await fetch(request(address,body:[
                "model":LANAccess.alias,"messages":[["role":"user","content":[picture]] as Object]
            ]))
            try check(localCode==200,"One failed to route vision on \(address)")
            let localAnswer=try JSONSerialization.jsonObject(with:localReply) as? Object
            try check(localAnswer?["model"] as? String==LANAccess.alias,"One exposed its local auto-selected model ID")
        }
        let exact=UsageCount(calls:1,reported:1,input:12,output:15,cache:18,timedTokens:15,seconds:0.25)
        try check(localUsage==exact && sharedUsage==exact,"split timing lost or response counted more than once")
    }

    static func main() async {
        do { try await run() }
        catch let error as Failure { print(error.description); exit(1) }
        catch { print("LAN test failed, code", (error as NSError).code); exit(1) }
    }
}
