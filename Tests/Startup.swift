import Foundation
import ServiceManagement

@main struct StartupTests {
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
        let first=app()
        precondition(!first.launchAtLogin && !first.loginBusy && !first.autoConnect)
        precondition(!first.hideMenuBarIcon)
        first.setHideMenuBarIcon(true)
        let hidden=app()
        precondition(hidden.hideMenuBarIcon && !hidden.launchAtLogin && !hidden.autoConnect)
        hidden.setHideMenuBarIcon(false)
        precondition(!app().hideMenuBarIcon && changes.isEmpty)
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
