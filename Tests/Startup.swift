import Foundation
import ServiceManagement

@main struct StartupTests {
    @MainActor static func checkMemoryWarnings(_ model:Model) async throws {
        let gib:UInt64=1<<30
        precondition(MemoryCondition.classify(.normal,available:0,total:64*gib) == .normal)
        precondition(MemoryCondition.classify(.warning,available:8*gib,total:64*gib) == .elevated)
        precondition(MemoryCondition.classify(.warning,available:nil,total:64*gib) == .elevated)
        precondition(MemoryCondition.classify(.warning,available:gib,total:8*gib) == .elevated)
        precondition(MemoryCondition.classify(.warning,available:gib,total:64*gib) == .low)
        precondition(MemoryCondition.classify(.critical,available:nil,total:64*gib) == .low)
        precondition(MemoryCondition.classify([],available:0,total:64*gib) == nil)
        var readings=0
        await MemoryCondition.waitForRelease(while:{true},read:{
            readings+=1
            return readings==1 ? .low:.normal
        })
        precondition(readings==2)
        await MemoryCondition.waitForRelease(while:{false},read:{preconditionFailure("Cancelled switch sampled memory")})
        readings=0
        await MemoryCondition.waitForRelease(while:{true},read:{readings+=1;return nil})
        precondition(readings==1)
        readings=0
        await MemoryCondition.waitForRelease(while:{true},read:{readings+=1;return .low})
        precondition(readings==6)

        var pressure:MemoryCondition? = .normal
        model.readMemory={pressure}
        model.memoryCheckDelay = .milliseconds(30)
        func settle() async throws {try await Task.sleep(for:.milliseconds(100))}
        let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,size:ImageCatalog.h3Files.values.reduce(0,+),modelFormat:"MLX")
        let text=LocalModel(backend:.mlx,name:"large",size:Int64.max)
        model.apply(text);model.apply(h3)
        precondition(model.notice==nil)
        pressure = .low
        model.checkMemory()
        try await settle()
        precondition(model.notice==nil,"仅选中模型不提示")
        model.phase = .starting
        pressure = .normal
        model.checkMemory()
        model.phase = .ready
        try await settle()
        precondition(model.notice==nil,"瞬时压力不提示")
        pressure = .low
        model.checkMemory()
        model.showNotice("请检查模型文件")
        try await settle()
        precondition(model.notice?.message=="请检查模型文件")
        model.notice=nil
        try await settle()
        precondition(model.notice?.message=="系统可用内存不足 请先释放内存")
        model.notice=nil
        model.phase = .stopping
        model.phase = .off
        model.apply(text)
        model.phase = .loading
        model.phase = .ready
        try await settle()
        precondition(model.notice==nil,"持续低内存时切换模型不重复提示")
        pressure = .normal
        model.checkMemory()
        pressure = .low
        model.checkMemory()
        try await settle()
        precondition(model.notice != nil)
        pressure = .normal
        model.checkMemory()
        precondition(model.notice==nil)
        model.phase = .off
        model.apply(nil)
        print("Memory pressure, transient loads, notice priority, switch suppression and recovery OK")
    }

    @MainActor static func main() async throws {
        let root=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("Glimmer 启动 "+UUID().uuidString)
        let domain="local.mooebing.glimmer.test."+UUID().uuidString
        let prefs=UserDefaults(suiteName:domain)!
        try fm.createDirectory(at:root,withIntermediateDirectories:true)
        defer {
            prefs.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:root)
        }
        func wait(_ condition:()->Bool)async throws {
            for _ in 0..<300 {
                if condition() {return}
                try await Task.sleep(for:.milliseconds(10))
            }
            throw Issue("Startup test timed out")
        }
        var status=SMAppService.Status.notRegistered
        var changes=[Bool]()
        var deny=false
        let item=Model.LoginItem(status:{status},change:{enabled in
            changes.append(enabled)
            if deny {throw Issue("Denied")}
            status=enabled ? .enabled:.notRegistered
        })
        func app()->Model {
            let model=Model(preferences:prefs,loginItem:item)
            model.portHome=root
            return model
        }
        let config=root.appendingPathComponent("opencode.json")
        let group=#"{"options":{"baseURL":"http://127.0.0.1:11744/v1"},"models":{"auto":{"modelID":"Glimmer One"},"manual":{"id":"local"}}}"#
        let local=LocalModel(backend:.gguf,name:"local")
        func one(_ providers:String,_ model:LocalModel) throws->OpenCodeEndpoint? {
            let contents="{\"provider\":{"+providers+"}}"
            try Data(contents.utf8).write(to:config)
            let entries=OpenCodeEndpoint.read(home:root,env:["OPENCODE_CONFIG":config.path])
            return OpenCodeEndpoint.one(entries,catalog:[model])
        }
        let provider="\"glimmer\":"+group
        let match=try one(provider,local)
        precondition(match?.port==11744 && match?.sync(to:11745)==false)
        let duplicate=try one(provider+",\"also\":"+group,local)
        let mixed=try one(provider.replacingOccurrences(of:"\"manual\":",with:"\"manual\":{},\"other\":"),local)
        let split=try one(provider.replacingOccurrences(of:"\"manual\":",with:#""remote":{"options":{"baseURL":"https://example.org/v1"}},"manual":"#),local)
        let reserved=try one(provider,LocalModel(backend:.compatible,name:"local",servicePort:11744))
        precondition(duplicate==nil && mixed==nil && split==nil && reserved==nil)
        let single=try one(provider.replacingOccurrences(of:#","manual":{"id":"local"}"#,with:""),local)
        precondition(single?.port==11744 && single?.dedicated==true)
        let localURL=#""options":{"baseURL":"http://127.0.0.1:11744/v1"},"#
        let pinned=provider.replacingOccurrences(of:#""modelID":"#,with:localURL+#""modelID":"#)
        func pinLocal(_ value:String)->String {value.replacingOccurrences(of:#""id":"#,with:localURL+#""id":"#)}
        func withImage(_ value:String)->String {
            value.replacingOccurrences(of:#""manual":"#,with:#""image":{"modelID":"Glimmer One","type":"image"},"manual":"#)
        }
        for value in [pinned,pinLocal(provider),pinLocal(pinned),withImage(provider),withImage(pinned)] {
            let selected=try one(value,local)
            precondition(selected?.port==11744 && selected?.sync(to:11745)==false)
            let occupied=try one(value,LocalModel(backend:.compatible,name:"local",servicePort:11744))
            precondition(occupied==nil)
        }
        for option in [#""id":"unknown""#,#""options":{"baseURL":null},"id":"local""#,
                       #""options":{"baseURL":"http://127.0.0.1:11744/api"},"id":"local""#] {
            let rejected=try one(pinned.replacingOccurrences(of:#""id":"local""#,with:option),local)
            precondition(rejected==nil)
        }
        // A split provider can still have only one ID on the local endpoint.
        let inherited=try one(provider.replacingOccurrences(of:#""id":"local""#,with:#""options":{"baseURL":"https://example.org/v1"}"#),local)
        let overridden=try one(provider.replacingOccurrences(of:#""modelID":"#,with:#""options":{"baseURL":"http://localhost:11746/v1"},"modelID":"#),local)
        precondition(inherited==nil && overridden==nil)
        try await checkMemoryWarnings(app())
        let first=app()
        precondition(first.autoCheckUpdates && !first.updateBusy && !first.updateNeedsConfirmation)
        var checks=[Bool]()
        first.configureUpdateChecks={checks.append($0)}
        first.setAutoCheckUpdates(false)
        first.setAutoCheckUpdates(false)
        precondition(!app().autoCheckUpdates && checks==[false])
        first.setAutoCheckUpdates(true)
        precondition(app().autoCheckUpdates && checks==[false,true])
        first.draft="未发送"
        precondition(first.updateNeedsConfirmation)
        first.draft=""
        let previous=LocalModel(backend:.ollama,name:"previous",path:root.path)
        first.apply(previous)
        first.turns=[["role":"user","content":"临时对话"]]
        first.apply(nil)
        precondition(first.turns.isEmpty && first.updateNeedsConfirmation)
        first.apply(previous)
        first.turns=[]
        first.apply(nil)
        precondition(!first.updateNeedsConfirmation)
        first.generating=true
        precondition(first.updateBusy)
        first.generating=false
        first.phase = .starting
        precondition(!first.canToggleModel && first.displayPhase == .off)
        try await wait{first.displayPhase == .loading}
        precondition(first.canToggleModel)
        first.phase = .loading
        precondition(first.canToggleModel && first.updateBusy && first.updateNeedsConfirmation)
        first.phase = .ready
        precondition(first.canToggleModel && !first.updateBusy && first.updateNeedsConfirmation)
        first.phase = .stopping
        precondition(!first.canToggleModel && first.displayPhase == .ready)
        first.phase = .off
        precondition(first.canToggleModel && !first.updateBusy && !first.updateNeedsConfirmation)
        // A model can become ready while the keychain is servicing a reset.
        let sizes=Model(preferences:prefs)
        var exact=LocalModel(backend:.gguf,name:"exact-limit",maxContext:98000)
        sizes.apply(exact)
        precondition(sizes.contextTokens==98000)
        prefs.set(16.0,forKey:exact.contextKey)
        sizes.apply(LocalModel(backend:.ollama,name:"other",maxContext:1048576))
        precondition(sizes.contextTokens==1048576)
        sizes.apply(exact)
        precondition(sizes.context==16)
        let reopened=Model(preferences:prefs)
        reopened.restoreSelection()
        precondition(reopened.context==16)
        exact.maxContext=4096
        reopened.apply(exact)
        precondition(reopened.contextTokens==4096)
        let sharing=Model(shareKeys:LANKeyStore(failReset:true),preferences:prefs,loginItem:item)
        sharing.portHome=root
        sharing.apply(LocalModel(backend:.ollama,name:"share-reset:latest",path:root.path))
        sharing.setSharing(true)
        sharing.phase = .loading
        sharing.resetShareKey()
        sharing.phase = .ready
        precondition(sharing.showSharedModelLoading && sharing.updateBusy)
        try await wait{!sharing.resettingKey}
        precondition(!sharing.shareError.isEmpty && sharing.shareEnabled && sharing.access==nil)
        precondition(!sharing.showSharedModelLoading && !sharing.updateBusy)
        sharing.setSharing(false)
        sharing.setSharing(true)
        try await wait{sharing.access != nil}
        let original=sharing.access!.verifier
        sharing.resetShareKey()
        try await wait{!sharing.resettingKey}
        precondition(sharing.access?.verifier==original && !sharing.updateBusy)
        sharing.setSharing(false)
        sharing.phase = .off
        print("Failed key reset releases pending share and keeps active key OK")
        precondition(!first.launchAtLogin && !first.loginBusy && !first.autoConnect)
        precondition(!first.hideMenuBarIcon && !first.hideDockIcon)
        // Existing installations may only have the menu bar preference.
        prefs.set(true,forKey:"hideMenuBarIcon")
        let hidden=app()
        precondition(hidden.hideMenuBarIcon && !hidden.hideDockIcon && !hidden.launchAtLogin && !hidden.autoConnect)
        hidden.setHideDockIcon(true)
        precondition(!hidden.hideMenuBarIcon && hidden.hideDockIcon)
        let dockHidden=app()
        precondition(!dockHidden.hideMenuBarIcon && dockHidden.hideDockIcon)
        dockHidden.setHideMenuBarIcon(true)
        precondition(dockHidden.hideMenuBarIcon && !dockHidden.hideDockIcon)
        let menuHidden=app()
        precondition(menuHidden.hideMenuBarIcon && !menuHidden.hideDockIcon)
        menuHidden.setHideMenuBarIcon(false)
        precondition(!menuHidden.hideMenuBarIcon && !menuHidden.hideDockIcon)
        menuHidden.setHideDockIcon(true)
        menuHidden.setHideDockIcon(false)
        let bothVisible=app()
        precondition(!bothVisible.hideMenuBarIcon && !bothVisible.hideDockIcon && changes.isEmpty)
        prefs.set(true,forKey:"hideMenuBarIcon")
        prefs.set(true,forKey:"hideDockIcon")
        let repaired=app()
        precondition(repaired.hideMenuBarIcon && !repaired.hideDockIcon && !prefs.bool(forKey:"hideDockIcon"))
        repaired.setHideMenuBarIcon(false)
        print("Menu bar and Dock visibility, restart and conflicting preferences OK")
        first.setLaunchAtLogin(true)
        first.setLaunchAtLogin(false)
        try await wait{!first.loginBusy}
        precondition(first.launchAtLogin && !first.autoConnect && changes==[true])
        status = .requiresApproval
        first.refreshLoginState()
        first.setLaunchAtLogin(true)
        precondition(!first.launchAtLogin && first.notice?.text.contains("登录项")==true && changes==[true])
        status = .enabled
        first.refreshLoginState()
        precondition(first.launchAtLogin && first.notice==nil)
        deny=true
        first.setLaunchAtLogin(false)
        try await wait{!first.loginBusy}
        precondition(first.launchAtLogin && first.notice?.text.contains("无法关闭")==true)
        deny=false
        first.setLaunchAtLogin(false)
        try await wait{!first.loginBusy}
        precondition(!first.launchAtLogin && changes==[true,false,false])
        print("Login item approval, activation refresh, duplicate click and refusal OK")

        // Identical names, different paths. Missing files must fail before running an engine.
        let a=LocalModel(backend:.gguf,name:"same",path:root.appendingPathComponent("a/same.gguf").path)
        let b=LocalModel(backend:.gguf,name:"same",path:root.appendingPathComponent("b/same.gguf").path)
        let library=ModelLibrary(prefs)
        let snapshot=ModelLibrary.Snapshot([a,b])
        library.save([b,a],prepared:snapshot)
        precondition(library.restore()?.models==[b,a],"Changed order must not persist a stale discovery snapshot")
        library.save([a,b],prepared:snapshot)
        precondition(library.restore()?.models==[a,b])
        library.remember(b)
        precondition(library.restore()?.selected==b)
        // Scanning can replace a file with a managed profile or a live service.
        let managed=LocalModel(backend:.strata,name:"managed",path:b.path)
        let live=LocalModel(backend:.external,name:b.name,diskUsageID:b.usageID,servicePort:14210)
        precondition(library.selectionIndex(in:[a,b],aliases:[:],selected:b)==1)
        precondition(library.selectionIndex(in:[a,managed],aliases:[:],selected:b)==1)
        precondition(library.selectionIndex(in:[a,live],aliases:[:],selected:b)==1)
        precondition(library.selectionIndex(in:[a,managed],aliases:[b.id:managed.id],selected:nil)==1)
        precondition(library.selectionIndex(in:[],aliases:[:],selected:b)==nil)
        prefs.set(11,forKey:"modelCatalogVersion")
        let upgrading=ModelLibrary(prefs)
        precondition(upgrading.restore()?.selected==b && !upgrading.hasCatalog)
        var refreshed=b
        refreshed.notes=["NVFP4"]
        upgrading.save([a,refreshed])
        precondition(!upgrading.hasCatalog && prefs.integer(forKey:"modelCatalogVersion")==11)
        let retry=ModelLibrary(prefs)
        precondition(retry.restore()?.selected==refreshed && !retry.hasCatalog)
        retry.save([a,refreshed],fullScan:true)
        precondition(retry.restore()?.selected==refreshed && retry.hasCatalog)
        let originalCatalog=prefs.data(forKey:"modelCatalog")
        library.remember(a)
        precondition(prefs.data(forKey:"modelCatalog")==originalCatalog)
        prefs.set(Data([1]),forKey:"modelCatalog")
        let fallbackLibrary=ModelLibrary(prefs)
        precondition(fallbackLibrary.restore()?.selected==a && !fallbackLibrary.hasCatalog)
        let engine=LocalModel(backend:.compatible,name:"mlx_lm.server",servicePort:14211)
        library.remember(engine)
        precondition(fallbackLibrary.restore()==nil,"不能从旧选择恢复引擎占位项")
        var embedding=b
        embedding.modelName="Qwen3 Embedding 4B"
        library.remember(embedding)
        precondition(fallbackLibrary.restore()==nil,"不能从旧选择恢复向量模型")
        var stale=a
        stale.modelName="llama.cpp"
        let alias=LocalModel(backend:.compatible,name:"PolyStrata",servicePort:14212,modelName:"Qwen4 35B-A3B")
        library.save([engine,stale,embedding,alias])
        let repairedCatalog=library.restore(preferred:engine.id)
        precondition(repairedCatalog?.models==[a,alias] && repairedCatalog?.selected==a)
        library.remember(nil)
        for key in ["lastModel","lastName","modelCatalog","modelCatalogVersion","checkedModelEngines"] {
            prefs.removeObject(forKey:key)
        }
        print("Catalog snapshot identity, selection and recovery OK")
        let index=ModelPickerIndex()
        index.prepare([a,b])
        precondition(index.matches("",selectedID:b.id).map(\.id)==[b.id,a.id])
        let repeated=index.matches("",selectedID:b.id)
        for _ in 0..<100 {
            let same=index.matches("",selectedID:b.id)
            repeated.withUnsafeBufferPointer { first in
                same.withUnsafeBufferPointer { next in precondition(first.baseAddress==next.baseAddress) }
            }
        }
        precondition(index.matches("",selectedID:a.id).map(\.id)==[a.id,b.id])
        var updated=a
        updated.notes=["AWQ_4BIT"]
        index.prepare([b,a])
        index.prepare([b,updated])
        precondition(index.matches("",selectedID:nil).map(\.id)==[b.id,a.id])
        precondition(index.matches("ＡＷＱ 4 bit",selectedID:nil).map(\.id)==[a.id])
        index.prepare([b])
        await Task.yield()
        precondition(index.matches("",selectedID:a.id).map(\.id)==[b.id])
        precondition(index.matches("no-such-test-model",selectedID:b.id).isEmpty)
        index.prepare([])
        precondition(index.matches("",selectedID:b.id).isEmpty)
        let large=(1...257).map{LocalModel(backend:.gguf,name:"model-\($0)-NVFP4")}
        index.prepare(large)
        try await Task.sleep(for:.milliseconds(10))
        precondition(index.matches("4bit",selectedID:nil).map(\.id)==large.map(\.id))
        index.prepare(large.reversed())
        await Task.yield()
        index.prepare(Array(large.dropLast()))
        try await Task.sleep(for:.milliseconds(20))
        let expected=large.dropLast().map(\.id)
        precondition(index.matches("",selectedID:nil).map(\.id)==expected)
        await Task.yield()
        precondition(index.matches("NVFP4",selectedID:nil).map(\.id)==expected)
        print("Repeated picker searches reuse the current list and invalidate on selection or catalog changes")
        func cache(_ models:[LocalModel])throws {
            prefs.set(try JSONEncoder().encode(models),forKey:"modelCatalog")
            prefs.set(Model.catalogVersion,forKey:"modelCatalogVersion")
        }
        first.setAutoConnect(true)
        try cache([a,b])
        let noTarget=app()
        noTarget.beginLaunch()
        precondition(noTarget.autoConnect && !noTarget.launchAtLogin && noTarget.selected==a)
        precondition(prefs.string(forKey:"autoConnectModel")==nil)
        noTarget.select(b)
        precondition(prefs.string(forKey:"autoConnectModel")==b.id)
        try cache([a])
        let fallback=app()
        fallback.beginLaunch()
        try await wait{fallback.notice != nil}
        precondition(fallback.phase == .off && fallback.selected==a && fallback.error.isEmpty)
        precondition(prefs.string(forKey:"autoConnectModel")==b.id)
        try cache([a,b])
        let restored=app()
        var starts=[String]()
        restored.changed={ [weak restored] in
            if let restored,restored.phase == .starting,let selected=restored.selected {starts.append(selected.id)}
        }
        restored.beginLaunch()
        precondition(restored.selected==b)
        restored.beginLaunch()
        try await wait{!starts.isEmpty && restored.phase == .off}
        precondition(starts==[b.id] && restored.selected==b && !restored.error.isEmpty && restored.process==nil)
        restored.refreshLoginState()
        restored.restoreSelection()
        restored.beginLaunch()
        restored.scan(folder:root.path)
        try await wait{!restored.scanning}
        precondition(starts==[b.id] && prefs.string(forKey:"autoConnectModel")==b.id)
        print("Exact saved target, no automatic fallback, one attempt per launch and manual refresh OK")

        try cache([a])
        fallback.start()
        try await wait{fallback.phase == .off}
        precondition(prefs.string(forKey:"autoConnectModel")==a.id)
        let cancelled=app()
        cancelled.beginLaunch()
        cancelled.stop()
        cancelled.beginLaunch()
        try await Task.sleep(for:.milliseconds(50))
        precondition(cancelled.error.isEmpty && cancelled.phase == .off && cancelled.autoConnect)
        let disabled=app()
        disabled.beginLaunch()
        disabled.setAutoConnect(false)
        try await Task.sleep(for:.milliseconds(50))
        precondition(disabled.error.isEmpty && disabled.phase == .off && !app().autoConnect)
        precondition(prefs.string(forKey:"autoConnectModel")==nil)
        disabled.setAutoConnect(true)
        disabled.phase = .ready
        disabled.setAutoConnect(false)
        precondition(disabled.phase == .ready)
        print("Manual start remembers target, cancellation, persistence and independent switches OK")
    }
}
