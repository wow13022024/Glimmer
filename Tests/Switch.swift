import Foundation
import Combine
@main struct Test {
    static func switchHeaders(_ tiny:URL) throws {
        let dir=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:dir,withIntermediateDirectories:true)
        defer {try? fm.removeItem(at:dir)}
        let headers=Catalog.SwitchHeaders()
        let file=dir.appendingPathComponent("tiny.gguf")
        try fm.copyItem(at:tiny,to:file)
        let model=LocalModel(backend:.gguf,name:"tiny",path:file.path)
        let fresh=Catalog.inspectedGGUF(model,headers:headers)
        precondition(fresh != nil && Catalog.inspectedGGUF(model,headers:headers)==fresh)
        var data=try Data(contentsOf:file)
        let name=data.range(of:Data("Glimmer fixture".utf8))!
        data[name.lowerBound]=65
        try data.write(to:file)
        precondition(Catalog.inspectedGGUF(model,headers:headers)?.modelName=="Alimmer fixture")
        let config:Object=["model_type":"fixture"]
        let weights=dir.appendingPathComponent("model.safetensors")
        let raw="8\0\0\0\0\0\0\0"+#"{"a":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#+"   x"
        try Data("{}".utf8).write(to:dir.appendingPathComponent("tokenizer.json"))
        try Data(raw.utf8).write(to:weights)
        func valid()->Bool {(try? MLXRuntime.validatedSize(in:dir,config:config,headers:headers)) != nil}
        precondition(valid() && valid())
        let invalid=dir.appendingPathComponent("bad")
        try Data(raw.replacingOccurrences(of:"[0,1]",with:"[0,2]").utf8).write(to:invalid)
        try fm.removeItem(at:weights)
        try fm.createSymbolicLink(at:weights,withDestinationURL:invalid)
        precondition(!valid())
        try Data(raw.utf8).write(to:invalid)
        precondition(valid())
        try Data("x".utf8).write(to:dir.appendingPathComponent("model-new.safetensors"))
        precondition(!valid())
        print("Switch rechecks same-size replacements, symlink targets and shard changes OK")
    }

    @MainActor static func draftRecovery() async {
        let domain="local.mooebing.glimmer.tests."+UUID().uuidString
        let prefs=UserDefaults(suiteName:domain)!
        defer {prefs.removePersistentDomain(forName:domain)}
        let a=LocalModel(backend:.ollama,name:"test:latest",path:"/test/a")
        let b=LocalModel(backend:.ollama,name:"test:latest",path:"/test/b")
        let m=Model(preferences:prefs)
        m.models=[a,b]
        precondition(m.modelList("test").map(\.id)==[a.id,b.id])
        var changed=a
        changed.modelName="aurora-v2-7b"
        changed.capabilities=["视觉"]
        m.models=[changed]
        await Task.yield()
        precondition(m.modelList("aurora_v2").first?.title=="Aurora-V2 7B")
        precondition(m.modelList("视觉").map(\.id)==[a.id])
        m.models=[b,a]
        try? await Task.sleep(for:.milliseconds(10))
        precondition(m.modelList("视觉").isEmpty && m.modelList("").map(\.id)==[b.id,a.id])
        m.models=[]
        m.apply(a)
        m.draft=" 第一份草稿 "
        m.apply(b)
        precondition(m.draft.isEmpty && m.updateNeedsConfirmation)
        m.draft="第二份草稿"
        m.apply(nil)
        m.apply(a)
        precondition(m.draft==" 第一份草稿 ")
        m.phase = .ready
        m.send();m.reply?.cancel();await m.reply?.value
        precondition(m.draft==" 第一份草稿 " && m.turns.isEmpty && !m.generating)
        m.send();m.draft="下一条";m.reply?.cancel();await m.reply?.value
        precondition(m.draft=="下一条" && m.turns.isEmpty)
        m.phase = .off
        m.draft=""
        m.apply(b)
        precondition(m.draft=="第二份草稿")
        m.draft=""
        m.apply(a)
        precondition(m.draft.isEmpty && !m.updateNeedsConfirmation)
        var disk=a
        disk.size=12345
        disk.manifestDigest=String(repeating:"a",count:64)
        func discover(_ digest:String?)->LocalModel {
            var entry:Object=["name":disk.name,"size":disk.size,"servicePort":11434]
            entry["digest"]=digest
            return Catalog.merge([disk],["models":[entry]],nil).first{$0.backend == .external}!
        }
        let linked=discover(disk.manifestDigest),unverified=discover(nil)
        precondition(linked.repository==disk.path && unverified.repository==nil)
        m.apply(disk)
        m.turns=[["role":"user","content":"本地会话"]]
        m.draft="同一模型"
        m.apply(linked)
        precondition(m.draft=="同一模型" && m.turns.first?["content"]=="本地会话")
        m.draft="服务草稿"
        m.apply(unverified)
        precondition(m.draft.isEmpty && m.turns.isEmpty && m.updateNeedsConfirmation)
        m.apply(b)
        precondition(m.draft.isEmpty && m.turns.isEmpty)
        m.apply(disk)
        precondition(m.draft=="服务草稿" && m.turns.count==1)
        var replaced=disk
        replaced.manifestDigest=String(repeating:"b",count:64)
        m.apply(replaced)
        precondition(m.draft.isEmpty && m.turns.isEmpty)
        m.apply(linked)
        precondition(m.draft=="服务草稿" && m.turns.count==1)
        m.clearChat()
        m.apply(b)
        m.apply(disk)
        precondition(m.turns.isEmpty && m.draft.isEmpty && !m.updateNeedsConfirmation)
        print("Per-model drafts and cancellation before first text OK")
    }

    @MainActor static func preferenceMigration() throws {
        let name="local.mooebing.glimmer.tests."+UUID().uuidString
        let legacy=name+".old"
        let defaults=UserDefaults(suiteName:name)!
        defer {
            defaults.removePersistentDomain(forName:legacy)
            defaults.removePersistentDomain(forName:name)
        }
        let model=LocalModel(backend:.ollama,name:"example:latest",path:"/test")
        let usage=Data("[]".utf8)
        defaults.setPersistentDomain(["modelCatalog":try JSONEncoder().encode([model]),
            "folders":["/test"],"lastModel":model.id,"ctx."+model.id:16,"share."+model.id:true,
            "hasShareKey":true,"usage.v1":usage,"unrelated":"ignored","context":32],forName:legacy)
        defaults.set(64,forKey:"context")
        Model.migratePreferences(to:defaults,from:legacy)
        let restored=Model(preferences:defaults)
        restored.restoreSelection()
        precondition(restored.selected==model && restored.folders==["/test"] && restored.shareEnabled)
        precondition(restored.context==16 && defaults.integer(forKey:"context")==64)
        precondition(defaults.bool(forKey:"hasShareKey") && defaults.data(forKey:"usage.v1")==usage)
        precondition(defaults.object(forKey:"unrelated")==nil)
        defaults.removeObject(forKey:"folders")
        Model.migratePreferences(to:defaults,from:legacy)
        precondition(defaults.object(forKey:"folders")==nil && defaults.persistentDomain(forName:legacy)?["folders"] != nil)
        print("Preference migration and repeat launch OK")
    }

    // Use a disposable preference domain, an in-memory credential and loopback only.
    @MainActor static func sharedSelection() async throws {
        let domain="local.mooebing.glimmer.tests."+UUID().uuidString
        let preferences=UserDefaults(suiteName:domain)!
        defer {preferences.removePersistentDomain(forName:domain)}
        let keys=LANKeyStore()
        let a=LocalModel(backend:.ollama,name:"test:latest",path:"/test/a")
        let b=LocalModel(backend:.ollama,name:"test:latest",path:"/test/b")
        func restored()->Model {
            let model=Model(shareKeys:keys,preferences:preferences)
            model.restoreSelection()
            return model
        }
        func connection(_ model:Model)async throws->LANAccess {
            for _ in 0..<200 {
                if let access=model.access {return access}
                if !model.shareError.isEmpty {throw Issue(model.shareError)}
                try await Task.sleep(nanoseconds:10_000_000)
            }
            throw Issue("share timeout")
        }
        let first=restored()
        first.apply(a)
        precondition(!first.shareEnabled && first.shareStatus=="开启后可供局域网设备访问")
        first.setSharing(true)
        precondition(first.access==nil && first.shareStatus=="等待模型启动")
        first.phase = .ready
        precondition(first.shareStatus=="正在开启共享")
        let old=try await connection(first)
        precondition(first.shareStatus=="等待设备接入")
        first.phase = .off
        precondition(first.access==nil && first.shareEnabled)
        let next=restored()
        precondition(next.selected==a && next.shareEnabled)
        next.phase = .loading
        precondition(next.access==nil && next.shareStatus=="正在启动模型")
        next.phase = .ready
        let resumed=try await connection(next)
        precondition(resumed.verifier==old.verifier)
        next.resetShareKey()
        while next.resettingKey {try await Task.sleep(nanoseconds:10_000_000)}
        guard let changed=next.access else {throw Issue("share disappeared")}
        precondition(changed.verifier != old.verifier && changed.url==resumed.url)
        next.phase = .off
        next.apply(b)
        precondition(!next.shareEnabled)
        next.apply(a)
        next.phase = .ready
        let again=try await connection(next)
        precondition(again.verifier==changed.verifier)
        next.setSharing(false)
        next.phase = .off
        let off=restored()
        precondition(!off.shareEnabled && off.access==nil)
        off.phase = .ready
        off.setSharing(true)
        off.setSharing(false)
        try await Task.sleep(nanoseconds:50_000_000)
        precondition(!off.shareEnabled && off.access==nil)
        off.testingHost=LANHost(ip:"invalid",mask:"255.0.0.0",interface:"lo0")
        off.setSharing(true)
        for _ in 0..<200 where off.shareError.isEmpty {try await Task.sleep(for:.milliseconds(10))}
        precondition(off.shareStatus=="共享已暂停")
        off.setSharing(false)
        off.phase = .off
        let legacy=LANKeyStore(legacyKey:Data(repeating:0x1b,count:32))
        let upgrade=Model(shareKeys:legacy,preferences:preferences)
        upgrade.apply(a)
        upgrade.setSharing(true)
        upgrade.phase = .ready
        for _ in 0..<200 where !upgrade.needsShareAuthorization {try await Task.sleep(for:.milliseconds(10))}
        let silent=await legacy.secretReads
        precondition(silent==0 && upgrade.access==nil && upgrade.needsShareAuthorization && upgrade.phase == .ready)
        precondition(upgrade.shareStatus=="等待授权")
        upgrade.authorizeSharing()
        let migrated=try await connection(upgrade)
        let copy=await upgrade.shareKeyForCopy()
        precondition(copy==String(repeating:"1b",count:32) && !upgrade.needsShareAuthorization)
        upgrade.phase = .off
        let reopened=Model(shareKeys:legacy,preferences:preferences)
        reopened.restoreSelection()
        reopened.phase = .ready
        let recovered=try await connection(reopened)
        let count=await legacy.secretReads
        precondition(count==1 && recovered.verifier==migrated.verifier)
        reopened.phase = .off
        print("share preference, restart, migration without automatic secret reads, reset and cancellation OK")
    }
    @MainActor static func main() async throws {
        try switchHeaders(URL(fileURLWithPath:CommandLine.arguments[1]).appendingPathComponent("Tiny.gguf"))
        await draftRecovery()
        try preferenceMigration()
        try await sharedSelection()
        let model=Model()
        let fixture=try fixtureEngine()
        defer {try? fm.removeItem(at:fixture)}
        model.base=fixture
        let testPort=try freePort(11434)
        model.preferences.set(testPort,forKey:"enginePort")
        // Keep client configuration isolated while using the installed Qwen fixture.
        model.folders=[CommandLine.arguments[1]]+Catalog.files([]).filter{$0.backend == .ollama && $0.name.hasPrefix("qwen4:")}.map(\.path)
        func wait(_ test:()->Bool) async throws{
            for _ in 0..<900 {
                if test(){return}
                if !model.error.isEmpty {throw Issue(model.error)}
                try await Task.sleep(nanoseconds:100_000_000)
            }
            throw Issue("timeout")
        }
        model.scan()
        try await wait{!model.scanning}
        print(model.models.map{$0.menuTitle})
        guard let q=model.models.first(where:{$0.backend == .ollama && $0.name.hasPrefix("qwen4:")}),let tiny=model.models.first(where:{$0.backend == .gguf && $0.name=="Tiny"}) else{throw Issue("fixture absent")}
        // Check the maximum without allocating a 1M context in the engine smoke test.
        model.apply(q)
        precondition(model.context==q.contexts.last)
        model.preferences.set(32.0,forKey:q.contextKey)
        model.apply(q)
        model.select(q)
        var changes=0
        let observation=model.objectWillChange.sink{changes+=1}
        model.scan()
        precondition(model.scanning && model.selectable)
        try await wait{!model.scanning}
        observation.cancel()
        precondition(changes==0 && model.selected==q)
        print("no view updates during unchanged scan")
        model.scan()
        model.select(tiny)
        precondition(tiny.maxContext==8192 && tiny.contexts==[8] && model.contextTokens==8192)
        model.start()
        precondition(model.phase == .starting)
        print("start during refresh OK")
        try await wait{model.phase == .ready}
        print("GGUF ready",model.endpoint)
        model.turns=[["role":"user","content":"fixture"]]
        model.select(q)
        // The running service can refine model metadata after launch.
        try await wait{model.phase == .ready && model.selected?.id==q.id}
        precondition(model.turns.isEmpty)
        print("Qwen ready",model.actualContext ?? -1,model.port);precondition(model.port==testPort)
        if q.name=="qwen4:35b-a3b-dflash2-nvfp4" {
            // The same public model tag can be a mixed export with additional language-layer formats.
            let expected=["Ollama","MLX","NVFP4"]+(q.layerPrecisions ?? []).filter{$0 != "NVFP4"}+["DFlash2"]
            precondition(q.badges==expected && Set(q.badges).count==q.badges.count)
            precondition(q.maxContext==1048576 && q.contexts==[8,16,32,64,128,256,512,1024])
            precondition(model.actualContext==model.contextTokens && model.context==32)
        }
        let tags=try await model.json("/api/tags")
        let matched=Catalog.merge([q],tags,nil).filter{$0.name==q.name}
        precondition(matched.count==1 && matched.first?.backend == .external && matched.first?.size==q.size)
        print("Qwen disk and Ollama API sizes match")
        precondition(model.access == nil)
        model.testingHost=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0")
        model.setSharing(true)
        try await wait { model.access != nil || !model.shareError.isEmpty }
        guard let access=model.access,access.url.hasPrefix("http://127.0.0.1:") else {throw Issue("loopback unavailable")}
        let body:Object=["model":access.model,"messages":[["role":"user","content":"请直接回答三加四等于几，仅回复数字。"]],"stream":false,"max_tokens":128,"reasoning_effort":"off"]
        var request=try model.request("/chat/completions",body,at:access.url)
        guard let token=await model.shareKeyForCopy() else {throw Issue("missing key")}
        request.setValue("Bearer "+token,forHTTPHeaderField:"Authorization")
        let (response,status)=try await model.session.data(for:request)
        let result=try JSONSerialization.jsonObject(with:response) as? Object
        let message=(result?["choices"] as? [Object])?.first?["message"] as? Object
        guard (status as? HTTPURLResponse)?.statusCode==200,
              let content=message?["content"] as? String,content.contains("7") else{throw Issue("real model share chat failed")}
        print("Qwen share through isolated loopback OK")
        try await wait{model.usage.rows.contains{$0.source=="lan"}}
        let remote=UsageReport(model.usage.rows,period:0,selected:model.selected,models:model.models).lan
        print("LAN counts",remote)
        precondition(remote.calls==1 && remote.output>0 && remote.input+remote.cache>0)
        model.draft="请只回答一加一的结果";model.send()
        try await wait{!model.generating}
        print("answer",model.turns.last?["content"] ?? "missing")
        precondition(model.error.isEmpty && model.turns.last?["role"]=="assistant")
        let usage=UsageReport(model.usage.rows,period:0,selected:model.selected,models:model.models)
        print("Local counts",usage.local)
        precondition(usage.local.calls==1 && usage.local.input>0 && usage.local.output>0 && usage.local.speed != nil)
        precondition(usage.total.calls==2 && usage.total.total==usage.local.total+remote.total)
        model.select(tiny)
        try await wait{model.phase == .ready && model.selected==tiny}
        precondition(model.turns.first?["content"]=="fixture" && model.access == nil)
        model.stop()
        try await wait{model.phase == .off}
        precondition(!model.shareEnabled)
        model.select(q)
        precondition(model.shareEnabled && model.access == nil)
        model.setSharing(false)
        model.select(tiny)
        model.select(q)
        precondition(!model.shareEnabled)
        print("switch, chat separation, share selection and stop OK")
    }
}
