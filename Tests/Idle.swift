import Foundation
import Network

// Run against a tiny, disposable GGUF and loopback-only listeners. No system keychain.
@main struct IdleTests {
    @MainActor static func main() async throws {
        let root=URL(fileURLWithPath:CommandLine.arguments[1])
        let domain="local.mooebing.glimmer.idle."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let keys=LANKeyStore(),oneKeys=LANKeyStore(one:true)
        let model=Model(shareKeys:keys,oneKeys:oneKeys,preferences:defaults)
        let first=root.appendingPathComponent("Tiny.gguf"),second=root.appendingPathComponent("Other.gguf")
        try fm.copyItem(at:first,to:second)
        defer {
            if let p=model.process,p.isRunning {p.terminate()}
            try? fm.removeItem(at:second)
            defaults.removePersistentDomain(forName:domain)
        }
        let a=LocalModel(backend:.gguf,name:"Tiny",path:first.path)
        let b=LocalModel(backend:.gguf,name:"Other",path:second.path)
        let fixture=try fixtureEngine()
        defer {try? fm.removeItem(at:fixture)}
        model.base=fixture
        model.portHome=root
        let config=root.appendingPathComponent("one-\(UUID().uuidString).json")
        model.portEnvironment=["OPENCODE_CONFIG":config.path]
        defer {try? fm.removeItem(at:config)}
        model.models=[a,b]
        model.apply(a)
        if CommandLine.arguments.contains("--cycles") {
            model.port=try freePort(0)
            model.testIdleDelay = .milliseconds(15)
            model.enableRouting()
            defer { model.disableRouting() }
            model.start()
            func until(_ label:String,_ condition:()->Bool) async throws {
                for _ in 0..<2000 {
                    if condition() {return}
                    try await Task.sleep(for:.milliseconds(10))
                }
                throw Issue("Timeout \(label): \(model.error)")
            }
            try await until("initial load"){model.phase == .ready}
            let endpoint=model.endpoint
            var baseline=0
            for i in 1...100 {
                let previous=model.process!
                let next=i.isMultiple(of:2) ? a:b
                model.select(next)
                try await until("switch \(i)"){model.phase == .ready && model.selected?.id==next.id}
                precondition(!previous.isRunning && model.process?.isRunning==true)
                let worker=model.process!
                model.setIdleEnabled(true)
                try await until("sleep \(i)"){model.sleeping && model.process==nil}
                precondition(!worker.isRunning && model.readySince==nil)
                model.setIdleEnabled(false)
                try await until("wake \(i)"){!model.sleeping && !model.waking && model.process?.isRunning==true}
                precondition(model.endpoint==endpoint && model.readySince != nil && model.pending==nil)
                if i.isMultiple(of:10) {
                    let fds=try fm.contentsOfDirectory(atPath:"/dev/fd").count
                    if i==10 {baseline=fds}
                    print("Switch + sleep + wake",i,"FDs",fds)
                    fflush(stdout)
                    precondition(fds<=baseline+12)
                }
            }
            // Only the private worker created by this test may be terminated.
            model.process!.terminate()
            try await until("unexpected exit"){model.phase == .off && model.process==nil}
            model.start()
            try await until("restart"){model.phase == .ready && model.process?.isRunning==true}
            precondition(model.endpoint==endpoint)
            model.stop()
            try await until("cleanup"){model.phase == .off && model.process==nil}
            print("100 switches, 100 sleeps/wakes and restart after worker exit passed")
            return
        }
        precondition(!model.unifiedAccess && model.unifiedPort==nil && !model.idleEnabled && model.idleMinutes==15)
        defaults.set(true,forKey:"unifiedAccess")
        defaults.set(11485,forKey:"unifiedPort")
        let legacy=Model(preferences:defaults)
        precondition(!legacy.unifiedAccess && !legacy.shareEnabled)
        legacy.port=11789
        precondition(legacy.localAPIURL=="http://127.0.0.1:11789/v1")
        legacy.setUnifiedAccess(true)
        precondition(legacy.unifiedPort==11485 && legacy.unifiedAccess && !legacy.shareEnabled)
        precondition(legacy.localAPIURL=="http://127.0.0.1:11485/v1")
        legacy.setUnifiedAccess(false)
        precondition(!legacy.unifiedAccess && legacy.unifiedPort==nil)
        precondition(legacy.localAPIURL==legacy.endpoint+"/v1" && legacy.port != 11485)
        defaults.removeObject(forKey:"unifiedPort")
        // Cancellation releases the One port briefly. Isolate it from installed
        // clients and parallel backends that also try 11434...11524.
        defaults.set(try freePort(0),forKey:"enginePort")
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
        let alias="Glimmer One"
        precondition(!model.shareEnabled)
        guard let firstKey=await model.shareKeyForCopy(),let oneKey=await model.shareKeyForCopy(one:true)
        else {throw Issue("Offline key copy failed")}
        precondition(firstKey != oneKey && model.access==nil && model.oneSharing.access==nil)
        precondition(model.shareURL(one:false) != model.shareURL(one:true) && model.sharedModelID==a.name)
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
        func listing(_ url:String,_ key:String)async throws->[String] {
            var req=try model.request("/models",at:url)
            req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
            let (body,response)=try await model.session.data(for:req)
            guard (response as? HTTPURLResponse)?.statusCode != 401 else{return []}
            let result=try JSONSerialization.jsonObject(with:body) as? Object
            return (result?["data"] as? [Object] ?? []).compactMap{$0["id"] as? String}
        }
        func expectClosed(_ url:String,_ key:String) async throws {
            do {
                _=try await listing(url,key)
                throw Issue("Inactive listener still answering")
            } catch let error as URLError where [.cannotConnectToHost,.networkConnectionLost].contains(error.code) {}
        }
        model.start()
        try await wait("initial"){model.phase == .ready && model.access != nil}
        guard let originalStart=model.readySince else{throw Issue("No initial runtime")}
        let port=model.port,host=model.endpoint
        guard let access=model.access,let key=await model.shareKeyForCopy(),let original=model.process else{throw Issue("Missing engine")}
        let normal=try await listing(access.url,key),wrongNormal=try await listing(access.url,oneKey)
        precondition(normal==[a.name] && key==firstKey && wrongNormal.isEmpty)
        let before=try await ids()
        precondition(before==normal && model.oneSharing.access==nil)
        model.setUnifiedAccess(true)
        model.setSharing(false) // A stale control cannot overwrite this model's preference.
        precondition(model.shareEnabled && model.access==nil)
        try await wait("One only"){model.oneSharing.access != nil}
        try await expectClosed(access.url,key)
        let oneURL=model.oneSharing.access!.url
        let oneList=try await listing(oneURL,oneKey),wrongOne=try await listing(oneURL,key)
        precondition(oneURL != access.url && oneList==[alias] && wrongOne.isEmpty)
        model.setSharing(false,one:true)
        try await expectClosed(oneURL,oneKey)
        let localOnly=try await ids()
        precondition(model.unifiedAccess && model.endpoint==host && localOnly==[alias])
        precondition(!model.shareEnabled && model.access==nil && model.oneSharing.access==nil)
        let afterRestart=Model(shareKeys:keys,oneKeys:oneKeys,preferences:defaults)
        afterRestart.apply(b)
        precondition(afterRestart.unifiedAccess && !afterRestart.shareEnabled)
        afterRestart.apply(a)
        precondition(afterRestart.unifiedAccess && !afterRestart.shareEnabled)
        model.setUnifiedAccess(false)
        let offSingle=try await ids()
        precondition(offSingle==[a.name] && !model.shareEnabled && model.access==nil)
        try await expectClosed(access.url,key)
        model.setUnifiedAccess(true)
        let offOne=try await ids()
        precondition(offOne==[alias] && !model.shareEnabled && model.oneSharing.access==nil)
        try await expectClosed(oneURL,oneKey)
        model.setSharing(true,one:true)
        try await wait("One sharing re-enabled"){model.oneSharing.access?.url==oneURL}
        let resumed=try await listing(oneURL,oneKey)
        precondition(resumed==oneList && model.access==nil)
        for wrongID in [a.name,"Glimmer Current"] {
            var invalid=try model.request("/chat/completions",["model":wrongID,"messages":[["role":"user","content":"hi"]]],at:oneURL)
            invalid.setValue("Bearer "+oneKey,forHTTPHeaderField:"Authorization")
            let (_,result)=try await model.session.data(for:invalid)
            precondition((result as? HTTPURLResponse)?.statusCode==400)
            let localRequest=try model.request("/v1/chat/completions",["model":wrongID,"messages":[["role":"user","content":"hi"]]],at:host)
            let (_,localResult)=try await model.session.data(for:localRequest)
            precondition((localResult as? HTTPURLResponse)?.statusCode==404)
        }
        model.resetShareKey(one:true)
        try await wait("rotate One"){!model.oneSharing.resetting}
        guard let replacement=await model.shareKeyForCopy(one:true) else{throw Issue("Missing One key")}
        let invalidated=try await listing(oneURL,oneKey)
        precondition(replacement != oneKey && invalidated.isEmpty && model.access==nil)
        precondition(model.unifiedPort==port)
        let list=try await ids()
        precondition(list==[alias])
        model.setUnifiedAccess(false)
        try await wait("normal restored"){model.access?.url==access.url}
        try await expectClosed(oneURL,replacement)
        let recovered=try await listing(access.url,key)
        precondition(model.shareEnabled && model.oneSharing.access==nil && recovered==normal)
        let single=try await ids()
        precondition(single==[a.name] && model.unifiedPort==nil && model.localAPIURL==host+"/v1")
        model.setUnifiedAccess(true)
        precondition(model.shareEnabled && model.shareURL(one:true)==oneURL)
        try await wait("One resumed"){model.oneSharing.access?.url==oneURL}
        model.testIdleDelay = .milliseconds(250)
        model.setIdleMinutes(5)
        model.setIdleEnabled(true)
        model.setIdleMinutes(0)
        let restored=Model(shareKeys:keys,oneKeys:oneKeys,preferences:defaults)
        let copied=await restored.shareKeyForCopy(one:true)
        precondition(restored.shareEnabled && restored.oneSharing.access==nil && copied==replacement)
        precondition(restored.unifiedAccess && restored.unifiedPort==port && restored.idleEnabled && restored.idleMinutes==5)
        model.setIdleEnabled(false)
        try await Task.sleep(for:.milliseconds(350))
        precondition(!model.sleeping && original.isRunning && model.idleMinutes==5)
        // An editor can preconnect without sending a request. This must not keep the worker resident.
        let standby=NWConnection(host:"127.0.0.1",port:NWEndpoint.Port(rawValue:UInt16(port))!,using:.tcp)
        standby.start(queue:.global())
        defer {standby.cancel()}
        try await wait("preconnected socket"){model.updateBusy}
        model.setIdleEnabled(true)
        for _ in 0..<100 where !model.sleeping {try await Task.sleep(for:.milliseconds(20))}
        guard model.sleeping else{throw Issue("Preconnected client prevented idle sleep")}
        standby.cancel()
        try await wait("idle"){model.sleeping && model.process==nil}
        precondition(model.readySince==nil)
        let asleep=try await ids()
        precondition(asleep==list && !original.isRunning && model.phase == .ready && model.oneSharing.access?.url==oneURL && model.access==nil)
        let payload:Object=["model":alias,"messages":[["role":"user","content":"hi"]],"max_tokens":1,"stream":false]
        let local=try model.request("/v1/chat/completions",payload,at:host)
        var remote=try model.request("/chat/completions",payload,at:oneURL)
        let (_,unauthorized)=try await model.session.data(for:remote)
        precondition((unauthorized as? HTTPURLResponse)?.statusCode==401 && model.sleeping && !model.waking)
        precondition(model.shareStatus=="模型已休眠 请求时唤醒")
        remote.setValue("Bearer "+replacement,forHTTPHeaderField:"Authorization")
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
        try await wait("wake began"){model.waking && model.localInUse && model.oneSharing.activity.local && model.sharing.activity.count()==0}
        precondition(model.shareStatus=="当前连接 1 台设备")
        model.select(b)
        precondition(model.notice?.text.contains("请求处理中")==true)
        let (l,r)=try await (one,two)
        precondition((l.1 as? HTTPURLResponse)?.statusCode==200 && (r.1 as? HTTPURLResponse)?.statusCode==200)
        try await wait("usage"){model.usage.rows.count==2 && !model.localInUse && model.oneSharing.activity.count()==0}
        precondition(model.usage.rows.allSatisfy{$0.modelID==a.usageID && $0.values.calls==1})
        precondition(!model.sleeping && !model.waking && model.process?.isRunning==true && model.endpoint==host)
        // A slow switch preflight must finish before the old worker can go to sleep.
        let params=NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host:"127.0.0.1",port:.any)
        let slow=try NWListener(using:params)
        slow.newConnectionHandler={connection in
            connection.start(queue:.global())
            DispatchQueue.global().asyncAfter(deadline:.now()+0.55) {connection.cancel()}
        }
        slow.start(queue:.main)
        defer {slow.cancel()}
        try await wait("slow API"){(slow.port?.rawValue ?? 0)>0}
        let awake=model.process!
        model.testIdleDelay = .milliseconds(200)
        model.setIdleMinutes(15)
        model.select(LocalModel(backend:.compatible,name:"missing",servicePort:Int(slow.port!.rawValue)))
        try await Task.sleep(for:.milliseconds(350))
        guard model.error.isEmpty,!model.sleeping,awake.isRunning else{throw Issue("Preflight lost active model")}
        try await wait("failed preflight"){!model.error.isEmpty}
        model.error=""
        try await wait("second sleep"){model.sleeping && model.process==nil}
        model.testIdleDelay = .seconds(30)
        model.draft="hi"
        model.send()
        precondition(model.shareStatus=="当前连接 1 台设备")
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
        let rawPort=port==11731 ? 11732:11731
        let providers=["provider":[
            "raw":["options":["baseURL":"http://127.0.0.1:\(rawPort)/v1"],"models":[b.name:Object()]],
            "one":["options":["baseURL":"http://127.0.0.1:11733/v1"],"models":[alias:Object()]]
        ]] as Object
        try JSONSerialization.data(withJSONObject:providers).write(to:config)
        guard let run=model.readySince,run>originalStart else{throw Issue("Wake did not restart runtime")}
        model.select(b)
        try await wait("same port across switch"){model.phase == .ready && model.selected?.id==b.id}
        precondition(model.readySince==run)
        let switched=try await ids()
        precondition(switched==[alias] && model.endpoint==host)
        let configured=OpenCodeEndpoint.read(home:root,env:model.portEnvironment)
        precondition(configured.first{$0.key=="raw"}?.port==rawPort)
        precondition(configured.first{$0.key=="one"}?.port==port)
        precondition(model.shareEnabled)
        try await wait("One follows model"){model.oneSharing.access?.url==oneURL}
        precondition(model.access==nil && model.sharedModelID==b.name && model.shareURL(one:false)==access.url)
        let (_,oneResponse)=try await model.session.data(for:lan)
        precondition((oneResponse as? HTTPURLResponse)?.statusCode==200)
        try await wait("second model LAN usage"){model.usage.rows.contains{$0.modelID==b.usageID && $0.source=="lan" && $0.values.calls==1}}
        precondition(model.shareEnabled && model.unifiedAccess)
        let (_,reply)=try await model.session.data(for:local)
        precondition((reply as? HTTPURLResponse)?.statusCode==200)
        try await wait("second model usage"){model.usage.rows.contains{$0.modelID==b.usageID && $0.source != "lan" && $0.values.calls==1}}
        model.setUnifiedAccess(false)
        let singleB=try await ids()
        precondition(singleB==[b.name] && model.oneSharing.access==nil && model.shareEnabled)
        try await wait("B alone"){model.access != nil}
        let normalB=try await listing(access.url,key)
        precondition(normalB==[b.name])
        model.setSharing(false)
        precondition(model.localAPIURL==host+"/v1" && model.sharedModelID==b.name)
        model.generating=true
        precondition(model.shareStatus=="当前连接 1 台设备")
        model.generating=false
        precondition(model.shareStatus=="开启后可供局域网设备访问")
        model.setUnifiedAccess(true)
        precondition(!model.shareEnabled && model.currentShare.access==nil)
        try await expectClosed(access.url,key)
        try await expectClosed(oneURL,replacement)
        let onlyLocal=try await ids()
        precondition(onlyLocal==[alias] && model.localAPIURL==host+"/v1")
        let (_,localOnlyReply)=try await model.session.data(for:local)
        precondition((localOnlyReply as? HTTPURLResponse)?.statusCode==200)
        try await wait("local only usage"){model.usage.rows.contains{$0.modelID==b.usageID && $0.source != "lan" && $0.values.calls==2}}
        precondition(!model.shareEnabled && model.access==nil && model.oneSharing.access==nil)
        print("One local chat HTTP 200, both LAN listeners closed, usage attributed to B")
        model.select(a)
        try await wait("switch in progress"){model.selected?.id==a.id && model.phase == .starting}
        precondition(model.readySince==run && model.displayPhase != .off)
        model.stop()
        try await wait("switch cancelled"){model.phase == .off}
        precondition(model.readySince==nil)
        model.start()
        try await wait("restart after cancellation"){model.phase == .ready}
        guard let restarted=model.readySince,restarted>run else{throw Issue("Cancelled runtime carried over")}
        // A second stop may arrive before the old process has finished unloading.
        model.changed={
            guard model.phase == .stopping else{return}
            model.changed=nil
            model.stop()
        }
        model.select(b)
        try await wait("stop during unload"){model.phase == .off}
        precondition(model.pending==nil && model.selected?.id==a.id && model.readySince==nil)
        model.start()
        try await wait("restart after unload"){model.phase == .ready}
        // A destination may disappear after preflight but before the second engine starts.
        model.changed={
            guard model.phase == .stopping else{return}
            model.changed=nil
            try? fm.removeItem(at:second)
        }
        model.select(b)
        try await wait("switch failed"){model.phase == .off && model.selected?.id==b.id}
        precondition(model.readySince==nil && !model.error.isEmpty)
        try fm.copyItem(at:first,to:second)
        model.start()
        try await wait("restart after failure"){model.phase == .ready}
        guard let recoveredStart=model.readySince,recoveredStart>restarted else{throw Issue("Failed runtime carried over")}
        model.stop()
        try await wait("manual stop"){model.phase == .off}
        precondition(model.readySince==nil)
        model.start()
        try await wait("manual restart"){model.phase == .ready}
        guard let newRun=model.readySince,newRun>recoveredStart else{throw Issue("Manual restart kept old runtime")}
        // Borrow the test's own tiny engine from a second controller, without probing other services.
        guard let args=model.process?.arguments,let index=args.firstIndex(of:"--port"),
              let enginePort=Int(args[index+1]) else{throw Issue("No fixture port")}
        precondition(LocalPorts.listeners().engines[enginePort]==nil)
        legacy.portHome=root
        legacy.apply(a)
        legacy.phase = .ready
        precondition(legacy.readySince != nil)
        legacy.select(LocalModel(backend:.compatible,name:b.name,servicePort:enginePort))
        try await wait("switch to borrowed engine"){legacy.phase == .ready && legacy.borrowed}
        precondition(legacy.readySince==nil && legacy.process==nil)
        legacy.stop()
        try await wait("disconnect"){legacy.phase == .off}
        precondition(model.process?.isRunning==true && model.readySince==newRun)
        print("Runtime across direct switches, borrowed engines, sleep, cancellation, failure and manual restarts OK")
        model.setSharing(true,one:true)
        try await wait("One after B"){model.oneSharing.access?.url==oneURL}
        model.setIdleMinutes(60)
        precondition(!model.idleEnabled)
        model.setIdleEnabled(true)
        try await wait("sleep before stop"){model.sleeping && model.process==nil}
        let request=Task {try? await model.session.data(for:local)}
        try await wait("wake before stop"){model.waking && model.process != nil && model.localInUse}
        precondition(model.shareStatus=="当前连接 1 台设备")
        model.stop()
        _=await request.value
        try await wait("stop during wake"){model.phase == .off}
        precondition(!model.waking && model.process==nil && model.readySince==nil)
        let blocker=LANServer()
        try blocker.startLocal(port:port,backendPort:port==11525 ? 11526:11525,name:"fixture",model:"fixture",ollama:false){_ in}
        defer {blocker.stop()}
        // A model can finish loading after another process takes its probed port.
        let listener=LANServer()
        let bound=try freePort(port,excluding:11525) { candidate in
            try listener.startLocal(port:candidate,backendPort:11525,name:"test",model:"test",ollama:false){_ in}
        }
        precondition(bound != port && bound != 11525)
        listener.stop()
        model.start()
        try await wait("fixed port conflict"){model.phase == .off}
        precondition(model.error.contains(String(port)) && model.unifiedPort==port && model.process==nil)
        print("Idle, authenticated concurrent wake, internal chat, pin conflict, stable alias and per-model usage OK")
    }
}
