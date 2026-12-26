import Foundation

// Run against a tiny, disposable GGUF and loopback-only listeners. No system keychain.
@main struct IdleTests {
    @MainActor static func main() async throws {
        let root=URL(fileURLWithPath:CommandLine.arguments[1])
        let domain="local.mooebing.glimmer.idle."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let model=Model(preferences:defaults)
        let first=root.appendingPathComponent("Tiny.gguf"),second=root.appendingPathComponent("Other.gguf")
        try fm.copyItem(at:first,to:second)
        defer {
            if let p=model.process,p.isRunning {p.terminate()}
            try? fm.removeItem(at:second)
            defaults.removePersistentDomain(forName:domain)
        }
        let a=LocalModel(backend:.gguf,name:"Tiny",path:first.path)
        let b=LocalModel(backend:.gguf,name:"Other",path:second.path)
        model.base=URL(fileURLWithPath:ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"]!)
        model.portHome=root
        model.models=[a,b]
        model.apply(a)
        precondition(!model.unifiedAccess && model.unifiedPort==nil && !model.idleEnabled && model.idleMinutes==15)
        precondition(Model.idleChoices==[5,15,30,60])
        for legacy in [0,1,-5,5,15,30,60] {
            defaults.set(legacy,forKey:"idleMinutes")
            let previous=Model(preferences:defaults)
            let valid=Model.idleChoices.contains(legacy)
            precondition(previous.idleEnabled==valid && previous.idleMinutes==(valid ? legacy:15))
        }
        defaults.removeObject(forKey:"idleMinutes")
        model.setIdleMinutes(1)
        precondition(model.idleMinutes==15 && !model.idleEnabled)
        model.setIdleMinutes(30)
        let disabled=Model(preferences:defaults)
        precondition(disabled.idleMinutes==30 && !disabled.idleEnabled)
        model.setUnifiedAccess(true)
        precondition(model.unifiedAccess && model.unifiedPort==nil)
        model.setSharing(true)
        func wait(_ note:String,_ condition:()->Bool) async throws {
            for _ in 0..<800 {
                if condition() {return}
                try await Task.sleep(for:.milliseconds(25))
            }
            throw Issue("Timeout: \(note), \(model.error) \(model.shareError)")
        }
        func ids() async throws ->[String] {
            let body=try await model.json("/v1/models",at:model.endpoint)
            return (body["data"] as? [Object] ?? []).compactMap{$0["id"] as? String}
        }
        model.start()
        try await wait("initial"){model.phase == .ready && model.access != nil}
        let port=model.port,host=model.endpoint,alias="Glimmer Current"
        guard let access=model.access,let key=await model.shareKeyForCopy(),let original=model.process else{throw Issue("Missing engine")}
        precondition(model.unifiedPort==port)
        let list=try await ids()
        precondition(list==[a.name,alias])
        model.setUnifiedAccess(false)
        let single=try await ids()
        precondition(single==[a.name] && model.unifiedPort==nil)
        model.setUnifiedAccess(true)
        model.testIdleDelay = .milliseconds(250)
        model.setIdleMinutes(5)
        model.setIdleEnabled(true)
        model.setIdleMinutes(0)
        let restored=Model(preferences:defaults)
        precondition(restored.unifiedAccess && restored.unifiedPort==port && restored.idleEnabled && restored.idleMinutes==5)
        model.setIdleEnabled(false)
        try await Task.sleep(for:.milliseconds(350))
        precondition(!model.sleeping && original.isRunning && model.idleMinutes==5)
        model.setIdleEnabled(true)
        try await wait("idle"){model.sleeping && model.process==nil}
        let asleep=try await ids()
        precondition(asleep==list && !original.isRunning && model.phase == .ready && model.access?.url==access.url)
        let payload:Object=["model":alias,"messages":[["role":"user","content":"hi"]],"max_tokens":1,"stream":false]
        let local=try model.request("/v1/chat/completions",payload,at:host)
        var shared=payload
        shared["model"]=access.model
        var remote=try model.request("/chat/completions",shared,at:access.url)
        let (_,unauthorized)=try await model.session.data(for:remote)
        precondition((unauthorized as? HTTPURLResponse)?.statusCode==401 && model.sleeping && !model.waking)
        precondition(model.shareStatus=="模型已休眠 请求时唤醒")
        remote.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
        let lan=remote
        // A missing file fails closed. Restoring it allows another request to retry on the same port.
        let moved=root.appendingPathComponent("Moved.gguf")
        try fm.moveItem(at:first,to:moved)
        let (_,failed)=try await model.session.data(for:local)
        try fm.moveItem(at:moved,to:first)
        precondition((failed as? HTTPURLResponse)?.statusCode==503 && model.sleeping && model.usage.rows.isEmpty)
        // Two simultaneous clients must resume one engine and keep their own usage attribution.
        model.testIdleDelay = .seconds(30)
        async let one=model.session.data(for:local)
        async let two=model.session.data(for:lan)
        try await wait("wake began"){model.waking && model.shareStatus=="当前连接 1 台设备"}
        model.select(b)
        precondition(model.notice?.text.contains("请求处理中")==true)
        let (l,r)=try await (one,two)
        precondition((l.1 as? HTTPURLResponse)?.statusCode==200 && (r.1 as? HTTPURLResponse)?.statusCode==200)
        try await wait("usage"){model.usage.rows.count==2 && model.shareStatus=="等待设备接入"}
        precondition(model.usage.rows.allSatisfy{$0.modelID==a.usageID && $0.values.calls==1})
        precondition(!model.sleeping && !model.waking && model.process?.isRunning==true && model.endpoint==host)
        model.testIdleDelay = .milliseconds(200)
        model.setIdleMinutes(15)
        try await wait("second sleep"){model.sleeping && model.process==nil}
        model.testIdleDelay = .seconds(30)
        model.draft="hi"
        model.send()
        try await wait("internal wake"){!model.generating && model.process?.isRunning==true}
        // The fixture immediately emits EOS, so the draft is restored.
        precondition(model.phase == .ready && !model.sleeping && model.endpoint==host)
        model.testIdleDelay = .milliseconds(100)
        model.setIdleMinutes(30)
        try await wait("third sleep"){model.sleeping && model.process==nil}
        model.setIdleEnabled(false)
        precondition(model.shareStatus=="正在唤醒模型")
        try await wait("disable sleep"){!model.sleeping && model.process?.isRunning==true}
        let reopened=Model(preferences:defaults)
        precondition(!reopened.idleEnabled && reopened.idleMinutes==30)
        model.select(b)
        try await wait("same port across switch"){model.phase == .ready && model.selected?.id==b.id}
        let switched=try await ids()
        precondition(switched==[b.name,alias] && model.endpoint==host)
        precondition(model.shareStatus=="开启后可供局域网设备访问")
        let (_,reply)=try await model.session.data(for:local)
        precondition((reply as? HTTPURLResponse)?.statusCode==200)
        try await wait("second model usage"){model.usage.rows.contains{$0.modelID==b.usageID && $0.values.calls==1}}
        model.setIdleMinutes(60)
        precondition(!model.idleEnabled)
        model.setIdleEnabled(true)
        try await wait("sleep before stop"){model.sleeping && model.process==nil}
        let request=Task {try? await model.session.data(for:local)}
        try await wait("wake before stop"){model.waking && model.process != nil}
        model.stop()
        _=await request.value
        try await wait("stop during wake"){model.phase == .off}
        precondition(!model.waking && model.process==nil)
        let blocker=LANServer()
        try blocker.startLocal(port:port,backendPort:port==11525 ? 11526:11525,name:"fixture",model:"fixture",ollama:false){_ in}
        defer {blocker.stop()}
        model.start()
        try await wait("fixed port conflict"){model.phase == .off}
        precondition(model.error.contains(String(port)) && model.unifiedPort==port && model.process==nil)
        print("Idle, authenticated concurrent wake, internal chat, pin conflict, stable alias and per-model usage OK")
    }
}
