import Foundation

@main struct ExternalAuth {
    @MainActor static func main() async throws {
        let home=fm.temporaryDirectory.appendingPathComponent("Glimmer auth "+UUID().uuidString)
        let domain="local.mooebing.glimmer.test."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let server=Process(),port=try freePort(22301,locked:true)
        let key=UUID().uuidString,wrong=UUID().uuidString,name="maya-"+UUID().uuidString
        defer {
            if server.isRunning {server.terminate();server.waitUntilExit()}
            defaults.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:home)
        }
        func check(_ condition:Bool,_ detail:String)throws {
            if !condition {throw Issue("External auth: "+detail)}
        }
        func wait(_ condition:()->Bool)async throws {
            for _ in 0..<300 {
                if condition() {return}
                try await Task.sleep(for:.milliseconds(50))
            }
            throw Issue("External auth timed out")
        }
        func checkPreferences()throws {
            let data=try PropertyListSerialization.data(fromPropertyList:defaults.persistentDomain(forName:domain) ?? [:],format:.binary,options:0)
            for secret in [key,wrong] {
                try check(data.range(of:Data(secret.utf8))==nil,"credential written to preferences")
            }
        }
        let module=home.appendingPathComponent("serve")
        try fm.createDirectory(at:module,withIntermediateDirectories:true)
        try Data().write(to:module.appendingPathComponent("__init__.py"))
        let fixture=URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("strata.py")
        try fm.copyItem(at:fixture,to:module.appendingPathComponent("server.py"))
        let config=home.appendingPathComponent("fixture.json")
        try JSONSerialization.data(withJSONObject:["model_name":name]).write(to:config)
        server.currentDirectoryURL=home
        server.executableURL=URL(fileURLWithPath:"/usr/bin/python3")
        server.arguments=["-B","-m","serve.server","--engine","maya","--config",config.path,"--host","127.0.0.1","--port",String(port)]
        server.environment=["PATH":"/usr/bin:/bin","GLIMMER_TEST_AUTHORIZATION":"Bearer "+key]
        try server.run()
        defaults.set(try freePort(22351,locked:true),forKey:"enginePort")
        let first=Model(preferences:defaults)
        first.portHome=home
        let direct=try first.request("/v1/models",at:"http://127.0.0.1:\(port)")
        func status(_ request:URLRequest)async throws->Int {
            let (_,response)=try await first.session.data(for:request)
            return (response as? HTTPURLResponse)?.statusCode ?? 0
        }
        for _ in 0..<100 where server.isRunning {
            if (try? await status(direct))==401 {break}
            try await Task.sleep(for:.milliseconds(50))
        }
        try check(try await status(direct)==401 && LocalPorts.listeners().engines[port] == .projectMaya,"missing protected listener")
        first.beginLaunch()
        try await wait{!first.scanning}
        try check(!first.models.contains{$0.servicePort==port},"missing key accepted")
        first.portEnvironment=["MAYA_API_KEY":wrong]
        first.scan()
        try await wait{!first.scanning}
        try check(!first.models.contains{$0.servicePort==port},"invalid key accepted")
        try checkPreferences()
        first.portEnvironment=["MAYA_API_KEY":key]
        let state=home.appendingPathComponent("external-state")
        let post=home.appendingPathComponent("external-post")
        for mode in ["unloaded","loading","nested-idle","conflict","multiple"] {
            try Data(mode.utf8).write(to:state,options:.atomic)
            first.scan()
            try await wait{!first.scanning}
            try check(first.phase == .off && !fm.fileExists(atPath:post.path),"woke a dormant or ambiguous service: "+mode)
        }
        guard let model=first.models.first(where:{$0.servicePort==port && $0.name==name && $0.apiEngine == .projectMaya}) else{
            throw Issue("ProjectMaya was not discovered with MAYA_API_KEY")
        }
        first.select(model)
        try await wait{first.phase == .ready || !first.error.isEmpty}
        try check(!first.autoConnect && first.controlledService != nil && first.selected?.id==model.id,"picker did not connect")
        first.stop(releaseControl:false)
        try await wait{first.phase == .off}
        try check(try String(contentsOf:state,encoding:.utf8)=="multiple","disconnect unloaded the service")
        try Data("loaded".utf8).write(to:state,options:.atomic)
        first.browsing=true
        first.scan()
        try await wait{!first.scanning && (first.phase == .ready || !first.error.isEmpty)}
        try check(first.phase == .ready && first.browsing && first.process==nil,"refresh lost the picker or launched a process")
        first.stop(releaseControl:false)
        try await wait{first.phase == .off}
        try checkPreferences()
        let cleanDomain=domain+".clean",clean=UserDefaults(suiteName:cleanDomain)!
        defer {clean.removePersistentDomain(forName:cleanDomain)}
        clean.set(try freePort(22352,locked:true),forKey:"enginePort")
        let fresh=Model(preferences:clean)
        fresh.portHome=home
        fresh.portEnvironment=["MAYA_API_KEY":key]
        fresh.beginLaunch()
        try await wait{fresh.phase == .ready || !fresh.error.isEmpty}
        try check(!fresh.autoConnect && fresh.selected?.id==model.id && fresh.controlledService != nil,"first-launch detection failed")
        fresh.stop(releaseControl:false)
        try await wait{fresh.phase == .off}
        let restored=Model(preferences:defaults)
        restored.portHome=home
        restored.portEnvironment=["MAYA_API_KEY":key]
        restored.beginLaunch()
        try await wait{restored.phase == .ready || !restored.error.isEmpty}
        try check(!restored.autoConnect && restored.phase == .ready && restored.selected?.id==model.id && restored.controlledService != nil &&
                  restored.process==nil && restored.port != port,"failed automatic reconnect")
        let body:Object=["model":name,"messages":[["role":"user","content":"hello"]],"stream":false]
        let reply=try await restored.json("/v1/chat/completions",body,at:restored.endpoint)
        try check((reply["usage"] as? Object)?["total_tokens"] as? Int==11,"unauthenticated upstream call")
        try await wait{restored.usage.rows.contains{$0.model==name && $0.source=="chat" && $0.values.total==11}}
        restored.setSharing(true)
        try await wait{restored.access != nil || !restored.shareError.isEmpty}
        guard let lan=restored.access?.url,lan.hasPrefix("http://127.0.0.1:"),let shared=await restored.shareKeyForCopy() else{
            throw Issue("Missing loopback sharing listener")
        }
        var request=try restored.request("/chat/completions",body,at:lan)
        request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
        try check(try await status(request)==401,"upstream key granted shared access")
        request.setValue("Bearer "+shared,forHTTPHeaderField:"Authorization")
        try check(try await status(request)==200,"sharing did not apply upstream credentials")
        try await wait{restored.usage.rows.contains{$0.model==name && $0.source=="lan" && $0.values.total==11}}
        restored.setSharing(false)
        restored.setAutoConnect(true)
        restored.stop(releaseControl:false)
        try await wait{restored.phase == .off}
        let automatic=Model(preferences:defaults)
        automatic.portHome=home
        automatic.portEnvironment=["MAYA_API_KEY":key]
        automatic.beginLaunch()
        try await wait{automatic.phase == .ready || !automatic.error.isEmpty}
        try check(automatic.autoConnect && automatic.phase == .ready && automatic.controlledService != nil,"explicit auto-connect failed")
        for marker in ["busy","still-running"] {
            let flag=home.appendingPathComponent(marker)
            try Data().write(to:flag)
            automatic.stop()
            try await wait{automatic.phase != .stopping}
            try check(automatic.phase == .ready && !automatic.error.isEmpty && server.isRunning,"false stop when "+marker)
            try fm.removeItem(at:flag)
        }
        automatic.stop()
        try await wait{automatic.phase == .off}
        var authorized=direct
        authorized.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
        try check(try await status(authorized)==200 && server.isRunning,"stop killed external service")
        let (data,_)=try await first.session.data(for:authorized)
        let listing=try JSONSerialization.jsonObject(with:data) as? Object
        let row=(listing?["data"] as? [Object])?.first
        try check(Catalog.status(row ?? [:])=="unloaded","explicit stop did not unload the selected model")
        try checkPreferences()
        print("ProjectMaya credentials, inactive and ambiguous models, picker, refresh, cached startup, local and shared usage, disconnect and unload OK")
    }
}
