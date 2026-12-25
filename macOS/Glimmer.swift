import SwiftUI
import AppKit
import Combine
import Metal
import ServiceManagement

let accent = Color(red:1,green:0.73,blue:0.35)
enum Phase:String {
    case off = "已停止", starting = "正在启动", loading = "加载中", ready = "运行中", stopping = "正在停止"
}
final class LocalOnly:NSObject,URLSessionTaskDelegate {
    func urlSession(_ session:URLSession,task:URLSessionTask,willPerformHTTPRedirection response:HTTPURLResponse,newRequest request:URLRequest,completionHandler:@escaping (URLRequest?)->Void){completionHandler(nil)}
}
func freePort(_ preferred:Int,locked:Bool=false,excluding:Int?=nil)throws->Int {
    let candidates=[preferred]+(locked ? []:Array(11434...11524).filter{$0 != preferred})
    for port in candidates where port != excluding && OpenCodeEndpoint.valid(port) {
        let fd=socket(AF_INET,SOCK_STREAM,0)
        guard fd>=0 else{break}
        defer{close(fd)}
        var reuse:Int32=1
        setsockopt(fd,SOL_SOCKET,SO_REUSEADDR,&reuse,socklen_t(MemoryLayout<Int32>.size))
        var a=sockaddr_in()
        a.sin_len=UInt8(MemoryLayout<sockaddr_in>.size);a.sin_family=sa_family_t(AF_INET)
        a.sin_port=UInt16(port).bigEndian;a.sin_addr.s_addr=inet_addr("127.0.0.1")
        let result=withUnsafePointer(to:&a){ptr in ptr.withMemoryRebound(to:sockaddr.self,capacity:1){Darwin.bind(fd,$0,socklen_t(MemoryLayout<sockaddr_in>.size))}}
        if result==0{return port}
    }
    if locked {throw Issue("本地端口 \(preferred) 被占用，请释放后重试。")}
    throw Issue("没有可用的本地端口。")
}
@MainActor final class Model:ObservableObject {
    private(set) var readySince:ContinuousClock.Instant?
    @Published var phase = Phase.off {
        didSet {
            if phase == .ready && oldValue != .ready {readySince=borrowed ? nil:.now}
            if phase == .off {readySince=nil}
            if phase != .starting && phase != .loading {autoConnecting=false}
            updateDisplayPhase()
            if phase == .ready {
                restoringShare = shareEnabled && (oldValue == .loading || oldValue == .starting)
                startSharingIfNeeded()
            }
            else { closeShare() }
            changed?()
        }
    }
    // The service always uses phase. Only the labels coalesce short-lived states.
    @Published private(set) var displayPhase = Phase.off
    private var phaseLabel: Task<Void, Never>?
    private func updateDisplayPhase() {
        let next:Phase = phase == .starting ? .loading : phase
        // Starting and loading share a single deadline. Fast failures never paint either state.
        if phase == .loading && phaseLabel != nil {return}
        phaseLabel?.cancel()
        phaseLabel=nil
        guard next != displayPhase else{return}
        guard next == .loading || next == .stopping else {
            displayPhase=next
            return
        }
        let previousNotice=notice?.id
        phaseLabel = Task { [weak self] in
            do { try await Task.sleep(for:.milliseconds(next == .stopping ? 300:180)) } catch {return}
            guard let self,!Task.isCancelled else{return}
            self.phaseLabel=nil
            if next == .loading,let previousNotice,self.notice?.id==previousNotice {self.notice=nil}
            self.displayPhase=next
            self.changed?()
        }
    }
    enum Page {case navigation, settings, sharing, usage}
    @Published var page:Page?
    lazy var usage=UsageBook(preferences)
    @Published private(set) var shareEnabled=false
    @Published private(set) var access:LANAccess?
    private(set) var shareError="" {
        didSet {
            if !shareError.isEmpty {showNotice(shareError)}
            else if notice?.message==oldValue {notice=nil}
        }
    }
    @Published private(set) var needsShareAuthorization=false
    @Published private(set) var resettingKey=false
    @Published private(set) var keyRevision=0
    private let server=LANServer()
    private let localAPI=LANServer()
    private var upstream=11434
    private let shareKeys:LANKeyStore
    let preferences:UserDefaults
    private var shareID=UUID()
    private var shareRequested=false
    private var restoringShare=false
    var showSharedModelLoading:Bool {
        shareEnabled && (phase == .starting || phase == .loading || (restoringShare && shareRequested))
    }
    #if DEBUG
    var testingHost=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0")
    #endif

    struct LoginItem {
        var status:()->SMAppService.Status
        var change:(Bool) async throws->Void
        static var current:Self {
            #if DEBUG
            // The UI and isolated test executables must never register themselves.
            var state=SMAppService.Status.notRegistered
            return Self(status:{state},change:{state=$0 ? .enabled:.notRegistered})
            #else
            return Self(status:{SMAppService.mainApp.status},change:{enabled in
                try await Task.detached {
                    if enabled {try SMAppService.mainApp.register()}
                    else {try await SMAppService.mainApp.unregister()}
                }.value
            })
            #endif
        }
    }
    private let loginItem:LoginItem
    @Published private(set) var launchAtLogin=false
    @Published private(set) var loginBusy=false
    @Published private(set) var autoConnect=false
    @Published private(set) var hideMenuBarIcon=false
    @Published private(set) var autoCheckUpdates=true
    var checkUpdates:(()->Void)?
    var configureUpdateChecks:((Bool)->Void)?

    func setAutoCheckUpdates(_ enabled:Bool) {
        guard enabled != autoCheckUpdates else{return}
        autoCheckUpdates=enabled
        preferences.set(enabled,forKey:"autoCheckUpdates")
        configureUpdateChecks?(enabled)
    }

    var updateBusy:Bool {
        generating || phase == .starting || phase == .loading || phase == .stopping ||
            loginBusy || resettingKey || shareRequested || localAPI.hasRequests || server.hasRequests
    }
    var updateNeedsConfirmation:Bool {
        phase != .off || !draft.isEmpty || !turns.isEmpty ||
            histories.contains { $0.key != selected?.id && !$0.value.isEmpty }
    }
    private var didLaunch=false
    private var launchTask:Task<Void,Never>?
    private var autoConnecting=false
    private let approvalHint="请在系统设置的登录项中允许 Glimmer"

    init(shareKeys:LANKeyStore=LANKeyStore(),preferences:UserDefaults?=nil,loginItem:LoginItem = .current) {
        self.loginItem=loginItem
        self.shareKeys=shareKeys
        #if DEBUG
        self.preferences=preferences ?? UserDefaults(suiteName:"local.mooebing.glimmer.test."+UUID().uuidString)!
        #else
        self.preferences=preferences ?? .standard
        if preferences == nil { Self.migratePreferences(to:self.preferences,from:"local.weiguang.Halo") }
        #endif
        folders=self.preferences.stringArray(forKey:"folders") ?? []
        mlxEnvironment=self.preferences.string(forKey:"mlxEnvironment")
        autoConnect=self.preferences.bool(forKey:"autoConnect")
        hideMenuBarIcon=self.preferences.bool(forKey:"hideMenuBarIcon")
        autoCheckUpdates=self.preferences.object(forKey:"autoCheckUpdates") as? Bool ?? true
        refreshLoginState()
    }

    // System Settings can revoke consent while Glimmer is open. Never register again
    // without an explicit click or display a locally saved preference as OS approval.
    func refreshLoginState(){
        guard !loginBusy else{return}
        let status=loginItem.status()
        let enabled=status == .enabled
        if launchAtLogin && status == .requiresApproval {showNotice(approvalHint)}
        if launchAtLogin != enabled {launchAtLogin=enabled}
        if enabled && notice?.message==approvalHint {notice=nil}
    }

    func setLaunchAtLogin(_ enabled:Bool) {
        guard !loginBusy else{return}
        let status=loginItem.status()
        if enabled && status == .requiresApproval {
            launchAtLogin=false
            showNotice(approvalHint)
            return
        }
        if enabled ? status == .enabled:status == .notRegistered {refreshLoginState();return}
        loginBusy=true
        Task {
            var denied=false
            do {try await loginItem.change(enabled)}
            catch {denied=(error as NSError).code==kSMErrorLaunchDeniedByUser}
            loginBusy=false
            let current=loginItem.status()
            launchAtLogin=current == .enabled
            if enabled && (current == .requiresApproval || (denied && !launchAtLogin)) {
                showNotice(approvalHint)
            }else if launchAtLogin != enabled || (!enabled && current == .requiresApproval) {
                showNotice(enabled ? "无法启用开机自启 请检查登录项":"无法关闭开机自启 请检查登录项")
            }else if notice?.message==approvalHint {notice=nil}
        }
    }

    func setAutoConnect(_ enabled:Bool) {
        guard enabled != autoConnect else{return}
        autoConnect=enabled
        preferences.set(enabled,forKey:"autoConnect")
        preferences.set(enabled ? selected?.id:nil,forKey:"autoConnectModel")
        if !enabled {
            cancelLaunchTask()
            if autoConnecting {stop()}
        }
    }

    func setHideMenuBarIcon(_ hidden:Bool) {
        guard hidden != hideMenuBarIcon else{return}
        hideMenuBarIcon=hidden
        preferences.set(hidden,forKey:"hideMenuBarIcon")
        changed?()
    }

    private func rememberConnection(_ model:LocalModel){
        if autoConnect {preferences.set(model.id,forKey:"autoConnectModel")}
    }

    private func cancelLaunchTask(){
        launchTask?.cancel()
        launchTask=nil
    }

    // Run exactly once per process. Catalog restoration may pick an unrelated fallback
    // for display, so use only the ID saved by an explicit selection or manual start.
    func beginLaunch(startNow:Bool=false) {
        guard !didLaunch else{return}
        didLaunch=true
        let wanted=autoConnect ? preferences.string(forKey:"autoConnectModel"):nil
        restoreSelection()
        if !hasCatalog {scan()}
        guard startNow || wanted != nil else{return}
        let initialScan=scanTask
        launchTask=Task { [weak self] in
            await initialScan?.value
            guard !Task.isCancelled,let self else{return}
            self.launchTask=nil
            guard self.hasCatalog,self.phase == .off,!self.generating else{return}
            if startNow {self.start();return}
            guard self.autoConnect,let wanted else{return}
            guard let target=self.models.first(where:{$0.id==wanted}) else{
                self.showNotice("上次选择的模型不可用 请刷新列表")
                return
            }
            if self.selected?.id != wanted {self.apply(target)}
            self.autoConnecting=true
            self.start()
        }
    }

    static func migratePreferences(to defaults:UserDefaults,from oldDomain:String) {
        let marker="didImportHaloPreferences"
        guard !defaults.bool(forKey:marker) else {return}
        let keys:Set<String>=["folders","modelCatalog","lastModel","lastName","lastSelection","context","hasShareKey","usage.v1"]
        for (key,value) in defaults.persistentDomain(forName:oldDomain) ?? [:] {
            guard keys.contains(key) || key.hasPrefix("ctx.") || key.hasPrefix("share.") else {continue}
            if defaults.object(forKey:key)==nil {defaults.set(value,forKey:key)}
        }
        defaults.set(true,forKey:marker)
    }

    // Ending a session must not erase the user's choice for this model.
    private func closeShare(){
        shareID=UUID()
        restoringShare=false
        needsShareAuthorization=false
        shareRequested=false
        server.stop()
        if access != nil {access=nil;changed?()}
        if !shareError.isEmpty {shareError=""}
    }

    func setSharing(_ enabled:Bool){
        guard let model=selected else{return}
        preferences.set(enabled,forKey:"share."+model.id)
        shareEnabled=enabled
        if enabled {startSharingIfNeeded()} else {closeShare()}
    }

    func authorizeSharing() {
        guard needsShareAuthorization, !shareRequested else {return}
        startSharingIfNeeded(authorize:true)
    }

    private func startSharingIfNeeded(authorize:Bool=false){
        guard phase == .ready, shareEnabled, access == nil, !chatName.isEmpty else {return}
        shareRequested=true
        guard !resettingKey else{return}
        shareError=""
        #if DEBUG
        let network:LANHost?=testingHost
        #else
        let network=LANHost.current()
        #endif
        guard let host=network else {
            shareRequested=false
            shareError="未找到局域网地址，请先连接 Wi-Fi 或以太网。"
            return
        }
        let id=UUID()
        shareID=id
        Task { [self] in
            do {
                guard id==shareID else{return}
                let verifier=try await shareKeys.verifier(allowCreation:!preferences.bool(forKey:"hasShareKey"),authorize:authorize)
                guard id==shareID, phase == .ready, shareEnabled, !resettingKey else{return}
                shareRequested=false
                needsShareAuthorization = verifier == nil
                guard let verifier, let model=selected else{return}
                preferences.set(true,forKey:"hasShareKey")
                // Borrowing a file must not replace its public ID with a server alias or directory path.
                let sharedName=model.appleCLI || (borrowed && (model.backend == .gguf || model.backend == .mlx)) ? model.name:chatName
                access=try server.start(host:host,backendPort:upstream,model:sharedName,verifier:verifier,upstreamModel:chatName,
                                        preferredPort:preferences.integer(forKey:"sharePort"),upstreamKey:upstreamKey,onUsage:{ [weak self] count in
                    Task { @MainActor in self?.usage.record(count,model:model,lan:true) }
                }){ [weak self] in
                    Task { @MainActor in
                        guard let self,self.shareID==id else{return}
                        self.closeShare()
                        self.shareError="网络地址已改变，请确认网络后关闭再打开共享。"
                    }
                }
                if let access,let bound=URL(string:access.url)?.port {preferences.set(bound,forKey:"sharePort")}
                changed?()
            }catch{
                if id==shareID {shareRequested=false;shareError=error.localizedDescription}
            }
        }
    }

    func shareKeyForCopy() async -> String? {
        guard let active=access, !resettingKey else{return nil}
        let id=shareID
        do {
            let key=try await shareKeys.keyForCopy(active.verifier)
            guard id==shareID, !resettingKey, access?.verifier==active.verifier else{return nil}
            shareError=""
            return key
        } catch {
            if id==shareID {shareError=error.localizedDescription}
            return nil
        }
    }

    func resetShareKey(){
        guard !resettingKey else{return}
        resettingKey=true
        if access == nil {shareID=UUID()}
        Task {
            do {
                let verifier=try await shareKeys.reset()
                preferences.set(true,forKey:"hasShareKey")
                if let active=access {
                    server.replaceKey(verifier)
                    access=LANAccess(url:active.url,verifier:verifier,model:active.model)
                }
                keyRevision+=1
                resettingKey=false
                if shareRequested || needsShareAuthorization {needsShareAuthorization=false;startSharingIfNeeded()}
                else if access != nil || !shareEnabled {shareError=""}
                else if phase == .ready {shareError="密钥已重置，请确认网络后关闭再打开共享。"}
            }catch{
                // A pending start was held back by this reset. Leave any active relay intact.
                shareRequested=false
                restoringShare=false
                resettingKey=false
                shareError=error.localizedDescription
            }
        }
    }
    struct Notice:Identifiable {
        let id=UUID()
        let message:String
        var text:String {
            message.split { $0.isWhitespace || "，。！？、；：,!?;".contains($0) }.joined(separator:" ")
        }
    }
    @Published var notice:Notice?
    func showNotice(_ text:String) {
        notice=Notice(message:text)
    }
    var error="" {
        didSet {
            if !error.isEmpty {showNotice(error)}
            else if phase != .starting && notice?.message==oldValue {notice=nil}
        }
    }
    @Published var chat = false
    @Published var draft = ""
    @Published var turns = [[String:String]]()
    @Published var generating = false
    @Published var context = 32.0
    var contextTokens:Int {Int(context*1024)}
    @Published var models=[LocalModel]()
    @Published var selected:LocalModel?
    @Published var browsing=false
    @Published var choosingContext=false
    private(set) var scanning=false
    private var scanID=UUID()
    private var scanTask:Task<Void,Never>?
    private(set) var hasCatalog=false
    static let catalogVersion=5
    private func saveCatalog(){
        if let data=try? JSONEncoder().encode(models) {
            preferences.set(data,forKey:"modelCatalog")
            preferences.set(true,forKey:"checkedModelEngines")
            preferences.set(Self.catalogVersion,forKey:"modelCatalogVersion")
            hasCatalog=true
        }
    }
    func restoreSelection(){
        let defaults=preferences
        if let data=defaults.data(forKey:"modelCatalog"),
           let cached=try? JSONDecoder().decode([LocalModel].self,from:data) {
            // Recheck catalogs from releases that stored files without a compatible engine.
            hasCatalog=defaults.integer(forKey:"modelCatalogVersion")==Self.catalogVersion
            if !defaults.bool(forKey:"checkedModelEngines") && defaults.object(forKey:"apiPorts")==nil {
                let ports=cached.filter{$0.backend == .compatible}.compactMap(\.servicePort)
                defaults.set(Array(Set(ports.filter(OpenCodeEndpoint.valid)).sorted().prefix(12)),forKey:"apiPorts")
            }
            models=cached
            let last=defaults.string(forKey:"lastModel")
            apply(cached.first{$0.id==last} ?? cached.first)
        }else if let data=defaults.data(forKey:"lastSelection"),
           let item=try? JSONDecoder().decode(LocalModel.self,from:data){
            models=[item];apply(item)
        }
    }
    @Published var port=11434
    #if DEBUG
    var portHome=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    var portEnvironment=[String:String]()
    #else
    let portHome=home
    let portEnvironment=ProcessInfo.processInfo.environment
    #endif
    private var enginePort:Int? {
        let saved=preferences.integer(forKey:"enginePort")
        return OpenCodeEndpoint.valid(saved) ? saved:nil
    }
    private func clientEntries()->[OpenCodeEndpoint] {
        OpenCodeEndpoint.read(home:portHome,env:portEnvironment)
    }
    private var apiRoutes:[OpenCodeRoute] {
        guard let data=preferences.data(forKey:"openCodeRoutes"),
              let routes=try? JSONDecoder().decode([OpenCodeRoute].self,from:data) else{return []}
        return Array(routes.suffix(12))
    }
    private func managedPort(_ model:LocalModel)->Int? {
        if model.backend == .ollama,let hint=OpenCodeEndpoint.localPort(portEnvironment["OLLAMA_HOST"]) {return hint}
        return enginePort
    }
    private func portFor(_ model:LocalModel?,entries:[OpenCodeEndpoint]?=nil)->Int {
        guard let model else{return enginePort ?? 11434}
        let client=OpenCodeEndpoint.match(entries ?? clientEntries(),model)
        if client?.port==model.servicePort,model.servicePort != nil {return enginePort ?? 11434}
        return client?.port ?? managedPort(model) ?? 11434
    }
    private func servicePort(_ model:LocalModel)->Int {
        if let saved=model.servicePort,OpenCodeEndpoint.valid(saved){return saved}
        return model.backend == .studio ? 1234:11434
    }
    private struct ServiceList {
        var rows=[Object]()
        var excluded=Set<Int>()
        var fallback=[Int]()
        var listing:Object {["models":rows]}
    }
    private func services(_ kind:Backend,_ ports:[Int],manual:Bool=false)async->ServiceList {
        let route=kind == .compatible ? "/v1/models":kind == .studio ? "/api/v1/models":"/api/tags"
        return await withTaskGroup(of:(Int,Int,[Object]?,Bool).self) { group in
            for port in ports {
                group.addTask {
                    guard let (status,listing)=try? await self.response(route,nil,at:"http://127.0.0.1:\(port)",timeout:1.5) else{return (port,0,nil,false)}
                    let rows=listing[kind == .compatible ? "data":"models"] as? [Object]
                    let success=status==200 && (listing["error"]==nil || listing["error"] is NSNull)
                    // Some servers return a generic 200 for unsupported paths. Only
                    // an explicit connection may retry these as compatible endpoints.
                    return (port,status,success ? rows:nil,manual && success && listing["models"]==nil)
                }
            }
            var list=ServiceList(),rows=[Int:[Object]]()
            for await (port,status,models,missingRoute) in group {
                if let models {
                    rows[port]=models
                }
                if kind == .studio && (models != nil || [401,403].contains(status)) {list.excluded.insert(port)}
                if kind != .compatible && (missingRoute || [404,405,501].contains(status)) {list.fallback.append(port)}
            }
            for port in ports {
                for var row in rows[port] ?? [] {row["servicePort"]=port;list.rows.append(row)}
            }
            return list
        }
    }
    func studioAndAPI(_ studioPorts:[Int],_ apiPorts:[Int])async->(Object,Object) {
        let studio=await services(.studio,studioPorts)
        // A valid native list, even an empty one, is authoritative. Never infer
        // an alternate protocol from an authentication failure or a timeout.
        var seen=studio.excluded
        let ports=(apiPorts+studio.fallback.sorted()).filter{seen.insert($0).inserted}
        let api=await services(.compatible,Array(ports.prefix(12)))
        return (studio.listing,api.listing)
    }
    private enum Target {
        case service(Int,context:Int?=nil,instance:String?=nil)
        case local(LocalModel,URL?=nil,StrataProfile?=nil)
    }
    private var checking:Task<Void,Never>?

    private func resolveStrata(_ model:LocalModel)async throws->Target {
        // Re-read just this installation. Never launch from paths or arguments in the cache.
        let profile=await Task.detached { [portEnvironment,portHome] in
            StrataProfile.catalog(environment:portEnvironment,userHome:portHome,target:model.path)[model.path] ?? nil
        }.value
        try Task.checkCancellation()
        guard let profile,profile.name==model.name,profile.file==model.path else{
            throw Issue("Strata 配置或配套文件已变更 请刷新模型列表")
        }
        let found=await Task.detached{LocalPorts.listeners()}.value
        try Task.checkCancellation()
        let ports=found.engines.compactMap { key,engine in
            engine == .strata && (process==nil || key != upstream) ? key:nil
        }.sorted()
        guard ports.count<=12 else{throw Issue("Strata 服务较多 请按端口接入本机")}
        let listing=await services(.compatible,ports).listing
        try Task.checkCancellation()
        let live=Catalog.serviceModels(.compatible,listing,engines:found.engines)
        let matches=live.filter{$0.name==model.name}
        if !matches.isEmpty {
            guard matches.count==1,let port=matches[0].servicePort,
                  models.filter({$0.backend == .strata && $0.name==model.name}).count<=1 else {
                throw Issue("多个同名 Strata 模型 请选择对应端口")
            }
            return .service(port,context:matches[0].maxContext)
        }
        if let port=profile.port,ports.contains(port),!live.contains(where:{$0.servicePort==port}) {
            throw Issue("无法确认 Strata 服务 请检查访问权限")
        }
        var fresh=Catalog.strataModel(profile)
        fresh.diskUsageID=model.diskUsageID
        return .local(fresh,nil,profile)
    }

    private func llamaProperties(_ port:Int)async->(path:String?,context:Int?) {
        let props=try? await json("/props",at:"http://127.0.0.1:\(port)",timeout:1.5)
        let settings=props?["default_generation_settings"] as? Object
        return (props?["model_path"] as? String,Catalog.tokenLimit([settings?["n_ctx"]]))
    }
    // Recheck a known listener before borrowing it. Never open a path supplied by a service.
    private func runningFile(_ model:LocalModel)async throws->Target? {
        let engines:Set<APIEngine> = model.backend == .gguf ? [.llama,.llamafile]:[.mlx,.vlm]
        guard models.contains(where:{$0.apiEngine.map(engines.contains)==true}) else{return nil}
        let found=await Task.detached{LocalPorts.listeners()}.value
        try Task.checkCancellation()
        let pinned=Set(preferences.array(forKey:"apiPorts") as? [Int] ?? [])
        let ports=found.engines.compactMap { p,engine in
            engines.contains(engine) && !pinned.contains(p) && (process==nil || p != upstream) ? p:nil
        }.sorted()
        guard !ports.isEmpty else{return nil}
        guard ports.count<=12 else{throw Issue("本机服务较多 请按端口选择模型")}
        let list=await services(.compatible,ports)
        try Task.checkCancellation()
        let byPort=Dictionary(grouping:list.rows,by:{$0["servicePort"] as? Int})
        let rows=Catalog.serviceModels(.compatible,list.listing,engines:found.engines)
        let path=URL(fileURLWithPath:model.path).resolvingSymlinksInPath().path
        let matches=await withTaskGroup(of:Target?.self) { group in
            for row in rows {
                guard let p=row.servicePort else{continue}
                if model.backend == .gguf {
                    // A router's global properties cannot identify one model in a list.
                    guard byPort[p]?.count==1,byPort[p]?.first?["alias_of"]==nil else{continue}
                }else if row.name != model.path && row.name != path {continue}
                group.addTask {
                    var file=row.name,context=row.serviceContext
                    if model.backend == .gguf {
                        let props=await self.llamaProperties(p)
                        file=props.path ?? file
                        context=props.context ?? context
                    }
                    guard file.hasPrefix("/"),file==model.path || file==path else{return nil}
                    return .service(p,context:context,instance:row.name)
                }
            }
            var matches=[Target]()
            for await candidate in group {if let candidate {matches.append(candidate)}}
            return matches
        }
        try Task.checkCancellation()
        guard matches.count<=1 else{throw Issue("多个服务正在使用同一模型 请选择对应端口")}
        return matches.first
    }

    // A switch must not stop the current model just to discover the destination is missing.
    private func resolve(_ model:LocalModel,_ entries:[OpenCodeEndpoint])async throws->Target {
        let kind=model.backend
        if kind == .strata {return try await resolveStrata(model)}
        if model.appleCLI {
            let (fresh,runtime)=try await Task.detached { [portEnvironment,portHome] in
                try AppleCLI.resolve(model,portEnvironment,portHome)
            }.value
            return .local(fresh,runtime)
        }
        if kind == .mlx {
            if let existing=try await runningFile(model) {return existing}
            let runtime=try await Task.detached { [mlxEnvironment,portEnvironment,portHome] in
                try MLXRuntime.resolve(model,preferredEnvironment:mlxEnvironment,
                                       environment:portEnvironment,userHome:portHome)
            }.value
            return .local(model,runtime)
        }
        if kind == .gguf {
            let fresh=await Task.detached{Catalog.inspectedGGUF(model)}.value
            guard let fresh else {throw Issue("GGUF 文件异常，请刷新模型列表。")}
            if let existing=try await runningFile(fresh) {return existing}
            _=try engine(.gguf)
            return .local(fresh)
        }
        let disk=kind == .ollama
        let backend:Backend=disk ? .external:kind
        func matches(_ ports:[Int])async throws->[LocalModel] {
            // Never borrow the public entry point or a process we are about to stop.
            let candidates=ports.filter { phase != .ready || ($0 != port && (process==nil || $0 != upstream)) }
            let list=await services(backend,candidates)
            try Task.checkCancellation()
            let engines=model.apiEngine.map{engine in Dictionary(uniqueKeysWithValues:candidates.map{($0,engine)})} ?? [:]
            var live=Catalog.serviceModels(backend,list.listing,engines:engines).filter{
                $0.name==model.name && (model.size==0 || model.size==$0.size) &&
                    (model.apiOwner==nil || model.apiOwner==$0.apiOwner) &&
                    (model.manifestDigest==nil || model.manifestDigest==$0.manifestDigest)
            }
            if model.apiEngine == .llama || model.apiEngine == .llamafile,
               live.count==1,let p=live[0].servicePort,live[0].serviceContext==nil,
               list.rows.filter({$0["servicePort"] as? Int==p}).count==1 {
                live[0].serviceContext=await llamaProperties(p).context
                try Task.checkCancellation()
            }
            return live
        }
        if !disk {
            if kind == .compatible && !OpenCodeEndpoint.valid(model.servicePort ?? 0) {throw Issue("请刷新本机 API 列表。")}
            let saved=servicePort(model)
            if let engine=model.apiEngine,kind == .compatible {
                let found=await Task.detached{LocalPorts.listeners()}.value
                try Task.checkCancellation()
                if found.engines[saved]==engine,let active=try await matches([saved]).first {return .service(saved,context:active.serviceContext)}
                if model.separateService != true {
                    let ports=Set((found.byKind[kind] ?? []).filter{$0 != saved && found.engines[$0]==engine})
                    let live=try await matches(Array(ports.sorted().prefix(12)))
                    if live.count==1,let port=live[0].servicePort {return .service(port,context:live[0].serviceContext)}
                    if live.count>1 {throw Issue("有多个同名服务 请刷新后按端口选择模型")}
                }
                throw Issue("未找到原模型服务 请刷新模型列表")
            }
            if let active=try await matches([saved]).first {return .service(saved,context:active.serviceContext)}
            if kind == .compatible {throw Issue("未找到此模型，请检查本机 API 服务并刷新。")}
        }
        // Only read the local weights when starting a disk entry or considering fallback.
        let root=await Task.detached{model.verifiedRepository()}.value
        try Task.checkCancellation()
        if disk && model.manifestPath != nil && root==nil {
            throw Issue("模型清单或文件已变更，请刷新列表。")
        }
        if model.separateService != true && (!disk || root != nil) {
            let found=await Task.detached{LocalPorts.listeners()}.value
            let ports=LocalPorts.candidates(backend,env:portEnvironment,entries:entries,found:found.byKind)
                .filter{disk || $0 != servicePort(model)}
            let live=try await matches(ports)
            if live.count==1,let next=live.first?.servicePort {return .service(next)}
            if live.count>1 && !disk && root==nil {throw Issue("有多个同名服务，请刷新后按端口选择模型。")}
        }
        if disk || root != nil {
            _=try engine(.ollama)
            if disk {return .local(model)}
            if let root {return .local(LocalModel(backend:.ollama,name:model.name,path:root))}
        }
        throw Issue("未找到模型服务，请启动后刷新列表。")
    }
    @Published var borrowed=false
    @Published var actualContext:Int?
    @Published var folders=[String]()
    @Published private(set) var mlxEnvironment:String?
    var endpoint:String {"http://127.0.0.1:\(port)"}
    var hardware:String {
        let gib=ProcessInfo.processInfo.physicalMemory/1073741824
        return (MTLCreateSystemDefaultDevice()?.name ?? "Mac")+" · "+String(gib)+" GB"
    }
    var memoryHint:String? {
        guard let m=selected, m.size>0, UInt64(m.size)>ProcessInfo.processInfo.physicalMemory*7/10 else{return nil}
        if m.backend == .mlx || m.backend == .compatible {return "模型较大，建议先释放一些内存。"}
        return "模型文件较大，建议先用较短的上下文。"
    }
    var base=Bundle.main.resourceURL!.appendingPathComponent("Engine")
    var changed:(()->Void)?
    var process:Process?
    private var strataOwner:FileHandle?
    private var strataDirectory:URL?
    private var upstreamKey:String?
    private var engineGroup:pid_t?
    var work:Task<Void,Never>?
    var reply:Task<Void,Never>?
    var pending:LocalModel?
    var instance=""
    var loadedHere=false
    private var awaitingLoad=false
    var tag:String {selected?.name ?? ""}
    var ollama:Bool {selected?.backend == .ollama || selected?.backend == .external}
    var chatName:String {instance.isEmpty ? (selected?.backend == .mlx ? "default_model":tag) : instance}
    var histories=[String:[[String:String]]]()
    var selectable:Bool { !generating && (phase == .ready || phase == .off) }
    let session:URLSession = {
        let cfg=URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary=[:];cfg.timeoutIntervalForRequest=EngineTimeout.control
        return URLSession(configuration:cfg,delegate:LocalOnly(),delegateQueue:nil)
    }()
    func request(_ path:String,_ body:Object?=nil,at address:String?=nil) throws->URLRequest{
        var r=URLRequest(url:URL(string:(address ?? "http://127.0.0.1:\(upstream)")+path)!)
        if address==nil,let upstreamKey {r.setValue("Bearer "+upstreamKey,forHTTPHeaderField:"Authorization")}
        if let body{
            r.httpMethod="POST";r.setValue("application/json",forHTTPHeaderField:"Content-Type")
            r.httpBody=try JSONSerialization.data(withJSONObject:body)
        }
        return r
    }
    private func serviceError(_ obj:Object?)->Issue? {
        // Backends may echo prompts, tokens or private paths in their errors.
        let text=(obj?["error"] as? Object)?["message"] as? String ?? obj?["error"] as? String
        guard let text else{return nil}
        if text.contains("上下文") || text.lowercased().contains("context length") {
            return Issue("已超出上下文限制，请缩短对话。")
        }
        return Issue("本机服务请求失败，请检查模型状态。")
    }
    private func response(_ path:String,_ body:Object?,at address:String?,timeout:Double)async throws->(Int,Object){
        var r=try request(path,body,at:address);r.timeoutInterval=timeout
        let (data,res)=try await session.data(for:r)
        let obj=(try? JSONSerialization.jsonObject(with:data)) as? Object ?? [:]
        return ((res as? HTTPURLResponse)?.statusCode ?? 0,obj)
    }
    func json(_ path:String,_ body:Object?=nil,at address:String?=nil,timeout:Double=EngineTimeout.control)async throws->Object{
        let (status,obj)=try await response(path,body,at:address,timeout:timeout)
        if let issue=serviceError(obj){throw issue}
        guard status==200 else{throw Issue("服务未响应，请检查模型状态。")}
        return obj
    }
    func addService(_ port:Int)async->Bool {
        guard phase == .off,!scanning,OpenCodeEndpoint.valid(port) else{return false}
        scanning=true
        let ticket=UUID()
        scanID=ticket
        defer {if ticket==scanID {scanning=false}}
        // A cached native service is not proof the port still belongs to it.
        let prior=models.filter{$0.servicePort==port && ($0.backend == .studio || $0.backend == .external)}
        if let kind=prior.first?.backend {
            let native=await services(kind,[port],manual:true)
            guard ticket==scanID,phase == .off else{return false}
            if native.fallback.isEmpty {
                let live=Catalog.serviceModels(kind,native.listing)
                return live.count==prior.count && live.allSatisfy { model in
                    prior.contains{$0.backend==kind && $0.name==model.name && $0.size==model.size && $0.manifestDigest==model.manifestDigest}
                }
            }
        }
        let listing=await services(.compatible,[port]).listing
        guard ticket==scanID,phase == .off else{return false}
        let found=Catalog.merge([],nil,nil,listing)
        guard !found.isEmpty else{return false}
        let saved=preferences.array(forKey:"apiPorts") as? [Int] ?? []
        preferences.set(Array(([port]+saved.filter{$0 != port}).prefix(12)),forKey:"apiPorts")
        let updated=models.filter{$0.servicePort != port}+found
        models=updated
        saveCatalog()
        if let next=updated.first(where:{$0.id==selected?.id}) ?? found.first {apply(next)}
        return true
    }
    // Keep filesystem work, client configuration and catalog merging off the UI thread.
    nonisolated private func discover(_ paths:[String],folder:String?,previous:[LocalModel])async
        -> (models:[LocalModel],entries:[OpenCodeEndpoint],hasFiles:Bool,missingStrata:Bool)? {
        let (base,env,user,preferred,saved,remembered)=await MainActor.run {
            (self.base,portEnvironment,portHome,mlxEnvironment,preferences.array(forKey:"apiPorts") as? [Int] ?? [],apiRoutes)
        }
        guard !Task.isCancelled else{return nil}
        async let disk=Catalog.inventory(folder.map{[$0]} ?? paths,defaults:folder==nil,environment:env,userHome:user,useIndex:user==home)
        let entries=OpenCodeEndpoint.read(home:user,env:env)
        let routes=entries.compactMap{$0.originalAPI(remembered)}
        let found=folder==nil ? LocalPorts.listeners():LocalPorts()
        guard !Task.isCancelled else{return nil}
        func ports(_ kind:Backend)->[Int] {
            guard folder==nil else{return []}
            // An automatically discovered API port can now belong to another program.
            let cached=kind == .compatible ? saved:previous.filter{$0.backend==kind}.compactMap(\.servicePort)
            return LocalPorts.candidates(kind,env:env,entries:entries,found:found.byKind,cached:cached,routes:routes)
        }
        let ollamaPorts=ports(.external),studioPorts=ports(.studio),apiPorts=ports(.compatible)
        async let ol=services(.external,ollamaPorts).listing
        async let studioAPI=studioAndAPI(studioPorts,apiPorts)
        let inventory=await disk
        var files=inventory.models
        guard !Task.isCancelled else{return nil}
        if let folder {
            let added=Set(files.map(\.id))
            files+=Catalog.excluding(folder,from:previous,preserveHidden:true).filter{!added.contains($0.id)}
        }
        let types=Set(files.compactMap(\.mlxArchitecture))
        let engines=MLXRuntime.engines(for:types,preferredEnvironment:preferred,environment:env,userHome:user)
        let ollama=Self.executable(.ollama,base:base,env:env,home:user)
        let gguf=Self.executable(.gguf,base:base,env:env,home:user)
        let (ollamaList,(studioList,apiList))=await (ol,studioAPI)
        guard !Task.isCancelled else{return nil}
        // A live service can supply a model even without a local executable.
        let enginesByPort=found.engines.filter{!saved.contains($0.key)}
        let updated=Catalog.merge(files,ollamaList,studioList,apiList,previous:previous,engines:enginesByPort).filter { model in
            switch model.backend {
            case .ollama:return ollama != nil
            case .gguf:return gguf != nil
            case .mlx:return model.mlxArchitecture.flatMap{engines[$0]} != nil
            case .compatible:
                guard folder==nil,let port=model.servicePort,model.apiEngine==nil,!saved.contains(port),
                      routes.contains(where:{$0.upstream==port}) else{return true}
                return routes.contains{$0.upstream==port && $0.name==model.name && $0.owner==model.apiOwner}
            default:return true
            }
        }
        return (updated,entries,!files.isEmpty,inventory.missingStrata)
    }
    private func selectionIndex(in updated:[LocalModel])->Int? {
        let last=preferences.string(forKey:"lastModel")
        if let exact=updated.firstIndex(where:{$0.id==last}) {return exact}
        if let selected,selected.backend == .gguf,
           let i=updated.firstIndex(where:{$0.backend == .strata && $0.catalogPath==selected.catalogPath}) {return i}
        let prior=preferences.string(forKey:"lastName")
        let sameName=updated.indices.filter{updated[$0].name==prior}
        let linked=sameName.first{updated[$0].usageID==selected?.usageID}
        let sameService=sameName.first{selected?.servicePort != nil && selected?.backend==updated[$0].backend && selected?.servicePort==updated[$0].servicePort}
        return linked ?? sameService ?? (sameName.count==1 ? sameName[0]:nil) ??
            updated.firstIndex{$0.name=="qwen4:35b-a3b-dflash2-nvfp4"} ?? updated.indices.first
    }
    func scan(folder:String?=nil){
        guard phase == .off,!scanning,!generating else{return}
        cancelLaunchTask()
        scanning=true
        let ticket=UUID()
        scanID=ticket
        let paths=folders,previous=models
        scanTask=Task{
            defer {if scanID==ticket {scanning=false;scanTask=nil}}
            guard let result=await discover(paths,folder:folder,previous:previous),
                  scanID==ticket else{return}
            var updated=result.models
            var chosen=selectionIndex(in:updated)
            // A click during /api/show may select a disk entry now represented by a service.
            while folder==nil,let index=chosen {
                let before=selected?.id
                updated[index]=await serviceDetails(updated[index])
                guard scanID==ticket else{return}
                if selected?.id==before {break}
                chosen=selectionIndex(in:updated)
            }
            guard phase == .off,paths==folders else{return}
            let changedList=models != updated
            if changedList { models=updated }
            if changedList || !hasCatalog {saveCatalog()}
            let next=chosen.map{updated[$0]}
            if selected != next {apply(next,entries:result.entries)}
            else {
                let target=portFor(next,entries:result.entries)
                if port != target {port=target}
                if changedList {changed?()}
            }
            if result.missingStrata && !updated.contains(where:{$0.backend == .strata || $0.apiEngine == .strata}) {
                showNotice("请检查 Strata 运行环境和模型配套文件")
            }else if let folder {
                let prefix=URL(fileURLWithPath:folder).resolvingSymlinksInPath().path+"/"
                if !updated.contains(where:{($0.catalogPath+"/").hasPrefix(prefix)}) {
                    showNotice("此目录没有可直接启动的模型")
                }
            }else if updated.isEmpty && result.hasFiles {
                showNotice("已找到模型 但没有匹配的本机引擎")
            }
        }
    }
    func chooseMLXEnvironment(automatic:Bool=false){
        guard phase == .off,!scanning else{return}
        if automatic {
            mlxEnvironment=nil
            preferences.removeObject(forKey:"mlxEnvironment")
        }else{
            let panel=NSOpenPanel()
            panel.canChooseDirectories=true;panel.canChooseFiles=false;panel.showsHiddenFiles=true
            panel.prompt="使用此环境"
            panel.message="请选择已安装 MLX-LM 的虚拟环境或含 .venv 或 venv 的项目。独立 MLX 模型将使用其中的程序，请只选择可信目录。"
            guard panel.runModal() == .OK,phase == .off,let folder=panel.url else{return}
            guard let root=MLXRuntime.projectEnvironment(in:folder) else {
                showNotice("请选择已安装 MLX-LM 的虚拟环境。")
                return
            }
            mlxEnvironment=root.path
            preferences.set(root.path,forKey:"mlxEnvironment")
        }
        if selected?.backend == .mlx {error=""}
        scan()
    }
    func manageFolder(_ remove:String?=nil){
        guard !scanning,phase == .off else{return}
        if let remove {
            folders.removeAll{$0==remove}
            models=Catalog.excluding(remove,from:models,keeping:folders)
            let next=models.first{$0.id==selected?.id} ?? models.first
            if selected != next {apply(next)}
            saveCatalog()
        }else{
            let panel=NSOpenPanel();panel.canChooseDirectories=true;panel.canChooseFiles=false
            panel.prompt="添加目录"
            guard panel.runModal() == .OK,let url=panel.url else{return}
            if url.path=="/" || url.path==home.path {showNotice("请选择具体的模型目录。");return}
            if !folders.contains(url.path){folders.append(url.path)}
            scan(folder:url.path)
        }
        preferences.set(folders,forKey:"folders")
    }
    private func serviceDetails(_ model:LocalModel)async->LocalModel {
        guard model.backend == .external,model.maxContext==nil || model.capabilities==nil,
              let show=try? await json("/api/show",["model":model.name],at:"http://127.0.0.1:\(servicePort(model))",timeout:1.5) else{return model}
        var result=model
        result.readMetadata(show)
        result.maxContext=Catalog.contextLimit(show["model_info"] as? Object) ?? model.maxContext
        return result
    }
    private func restoreContext(_ model:LocalModel){
        let options=model.contexts
        let saved=preferences.double(forKey:"ctx."+model.id)
        let prior=model.name=="qwen4:35b-a3b-dflash2-nvfp4" ? preferences.double(forKey:"context") : 0
        let fallback:Double=memoryHint != nil || ProcessInfo.processInfo.physicalMemory < 32*1024*1024*1024 ? 8:32
        let preferred=saved>0 ? saved:prior
        let target=options.contains(preferred) ? preferred : (preferred>0 ? min(preferred,fallback):fallback)
        context=options.last{$0<=target} ?? options[0]
    }
    private func updateDetails(_ model:LocalModel){
        guard selected?.id==model.id,selected != model else{return}
        let limitChanged=selected?.maxContext != model.maxContext
        selected=model
        if let i=models.firstIndex(where:{$0.id==model.id}) {models[i]=model;saveCatalog()}
        preferences.set(try? JSONEncoder().encode(model),forKey:"lastSelection")
        if limitChanged {restoreContext(model)}
    }
    func apply(_ next:LocalModel?,entries:[OpenCodeEndpoint]?=nil){
        let switching=selected?.id != next?.id
        if switching {
            notice=nil
            choosingContext=false
            closeShare()
            shareEnabled=next.map{preferences.bool(forKey:"share."+$0.id)} ?? false
        }
        if let old=selected { histories[old.id]=turns }
        if switching {draft="";turns=next.flatMap{histories[$0.id]} ?? []}
        selected=next;error="";actualContext=nil;borrowed=false;instance=""
        port=portFor(next,entries:entries)
        if let next{
            let d=preferences
            d.set(try? JSONEncoder().encode(next),forKey:"lastSelection")
            d.set(next.id,forKey:"lastModel");d.set(next.name,forKey:"lastName")
            restoreContext(next)
            if switching,let hint=memoryHint {showNotice(hint)}
        }
        else {preferences.removeObject(forKey:"lastSelection")}
        changed?()
    }
    func select(_ model:LocalModel){
        guard selectable else{return}
        cancelLaunchTask()
        if phase == .off || selected?.id==model.id {rememberConnection(model)}
        checking?.cancel()
        guard model.id != selected?.id else{return}
        if phase == .ready {
            error=""
            checking=Task {
                do {
                    _=try await resolve(model,clientEntries())
                    guard !Task.isCancelled,phase == .ready,!generating else{return}
                    pending=model
                    stop()
                }catch{
                    if !Task.isCancelled,phase == .ready {
                        self.error=(error as? Issue)?.message ?? "模型切换失败，已保留当前模型。"
                    }
                }
            }
            return
        }
        apply(model)
        if model.backend == .external && (model.maxContext==nil || model.capabilities==nil) {
            Task {
                guard phase == .off,selected==model else{return}
                let details=await serviceDetails(model)
                if phase == .off,selected==model {updateDetails(details)}
            }
        }
    }
    func start(){
        guard phase == .off,!generating,let model=selected else{return}
        cancelLaunchTask()
        if !autoConnecting {rememberConnection(model)}
        scanTask?.cancel();scanTask=nil
        scanID=UUID();scanning=false;browsing=false;choosingContext=false
        phase = .starting;error=""
        work=Task{
            do{
                guard phase == .starting else{return}
                let entries=clientEntries()
                let unique=models.filter{$0.name==model.name}.count==1 && model.separateService != true
                let client=unique ? OpenCodeEndpoint.match(entries,model):nil
                let target=try await resolve(model,entries)
                try Task.checkCancellation()
                guard phase == .starting else{return}
                switch target {
                case .service(let next,let actual,let alias):
                    upstream=next
                    if let alias {instance=alias}
                    else if model.backend != .ollama && model.backend != .strata && model.servicePort != next {
                        var updated=model
                        updated.servicePort=next
                        updateDetails(updated)
                    }
                    phase = .loading
                    let preferred=client?.port ?? enginePort ?? 11434
                    port=try freePort(preferred==upstream ? (enginePort ?? 11434):preferred,excluding:upstream)
                    if model.backend == .studio {try await loadStudio()}
                    else if model.backend == .compatible || model.backend == .strata || alias != nil {
                        borrowed=true
                        actualContext=actual
                        try await warmup()
                    }else {try await loadOllama(external:true)}
                case .local(let local,let runtime,let profile):
                    if local.backend == .gguf || local.backend == .strata || local.appleCLI {updateDetails(local)}
                    let preferred=client?.port ?? managedPort(model) ?? 11434
                    port=try freePort(preferred,locked:client.map{$0.models.count != 1} ?? false)
                    upstream=try freePort(11525,excluding:port)
                    try launch(local,runtime:runtime,profile:profile)
                    try await waitForService()
                    try Task.checkCancellation()
                    if ollama {try await loadOllama(external:false)}
                    else{
                        phase = .loading
                        try await warmup()
                    }
                }
                try Task.checkCancellation()
                guard phase != .stopping else{return}
                let book=usage
                try localAPI.startLocal(port:port,backendPort:upstream,name:model.name,model:chatName,ollama:ollama,upstreamKey:upstreamKey) { count in
                    Task { @MainActor in book.record(count,model:model) }
                }
                preferences.set(port,forKey:"enginePort")
                notice=nil
                if let client,!client.sync(to:port) {error="模型已启动，OpenCode 地址未同步。"}
                else if let client,client.port != port,model.backend == .compatible,model.apiEngine==nil,
                        !(preferences.array(forKey:"apiPorts") as? [Int] ?? []).contains(upstream),
                        client.port==upstream || client.originalAPI(apiRoutes)?.upstream==upstream {
                    var routes=apiRoutes.filter{$0.provider != client.providerID}
                    routes.append(OpenCodeRoute(provider:client.providerID,name:model.name,owner:model.apiOwner ?? "",
                                                upstream:upstream,proxy:port))
                    preferences.set(try? JSONEncoder().encode(routes.suffix(12)),forKey:"openCodeRoutes")
                }
                phase = .ready
            }catch{
                if Task.isCancelled || phase == .stopping{return}
                let hint=model.backend == .mlx ? "MLX 加载失败，请检查模型文件和内存。" : "启动失败，请检查模型文件和本机服务。"
                self.error=(error as? Issue)?.message ?? hint
                stop()
            }
        }
    }
    nonisolated private static func executable(_ kind:Backend,base:URL,env:[String:String],home:URL)->URL? {
        let gguf=kind == .gguf
        let binary=gguf ? "llama-server":"ollama"
        if #available(macOS 27,*) {
            let bundled=base.appendingPathComponent(gguf ? "lib/ollama/llama-server":"ollama")
            if fm.isExecutableFile(atPath:bundled.path) {return bundled}
        }
        var dirs=["/opt/homebrew/bin","/usr/local/bin",home.path+"/.local/bin"]
        let apps=["/Applications/Ollama.app/Contents/Resources",home.path+"/Applications/Ollama.app/Contents/Resources"]
        if gguf {
            dirs+=["/opt/homebrew/opt/llama.cpp/bin","/usr/local/opt/llama.cpp/bin"]
            dirs+=(apps+["/opt/homebrew/opt/ollama","/usr/local/opt/ollama"]).map{$0+"/lib/ollama"}
        }else {dirs=apps+dirs}
        dirs+=(env["PATH"] ?? "").split(separator:":").map(String.init)
        for dir in dirs where dir.hasPrefix("/") {
            let url=URL(fileURLWithPath:dir).appendingPathComponent(binary)
            if fm.isExecutableFile(atPath:url.path),
               (try? url.resolvingSymlinksInPath().resourceValues(forKeys:[.isRegularFileKey]).isRegularFile)==true {return url}
        }
        return nil
    }
    private func engine(_ kind:Backend)throws->URL {
        if let url=Self.executable(kind,base:base,env:portEnvironment,home:portHome) {return url}
        throw Issue("本机引擎已不可用 请刷新模型列表")
    }
    private func launch(_ model:LocalModel,runtime:URL?,profile:StrataProfile?)throws{
        let p=Process()
        var env=ProcessInfo.processInfo.environment
        for key in env.keys where key.hasPrefix("OLLAMA_") || key.hasPrefix("LLAMA_ARG_") || key.lowercased().hasSuffix("_proxy"){env[key]=nil}
        env["LLAMA_ARG_CORS_ORIGINS"]="localhost";env["NO_PROXY"]="*";env["HF_HUB_OFFLINE"]="1";env["TRANSFORMERS_OFFLINE"]="1"
        let local=["--host","127.0.0.1","--port",String(upstream)]
        switch model.backend{
        case .ollama:
            p.executableURL=try engine(.ollama)
            p.arguments=["serve"]
            env.merge(["OLLAMA_MODELS":model.path,"OLLAMA_HOST":"127.0.0.1:\(upstream)","OLLAMA_NO_CLOUD":"1","OLLAMA_NOPRUNE":"1","OLLAMA_CONTEXT_LENGTH":"\(contextTokens)","OLLAMA_KEEP_ALIVE":"-1","OLLAMA_MAX_LOADED_MODELS":"1","OLLAMA_NUM_PARALLEL":"1"]){_,v in v}
        case .gguf:
            p.executableURL=try engine(.gguf)
            p.arguments=local+["--offline","-m",model.path,"--alias",model.name,"-c",String(contextTokens),"-np","1"]
        case .strata:
            guard let profile else{throw Issue("请刷新 Strata 模型列表")}
            let dir=fm.temporaryDirectory.appendingPathComponent("glimmer-strata-"+UUID().uuidString)
            try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
            strataDirectory=dir
            let key=UUID().uuidString+UUID().uuidString
            let plan=try profile.prepare(port:upstream,context:contextTokens,directory:dir,apiKey:key,environment:env)
            let owner=Pipe()
            p.standardInput=owner
            strataOwner=owner.fileHandleForWriting
            upstreamKey=key
            p.executableURL=plan.executable
            p.currentDirectoryURL=plan.cwd
            p.arguments=plan.args
            env=plan.environment
        case .basalt,.splash:
            guard let runtime else{throw Issue("引擎不可用 请刷新模型列表")}
            p.executableURL=runtime
            p.currentDirectoryURL=URL(fileURLWithPath:"/")
            p.standardInput=FileHandle.nullDevice
            for key in env.keys where key.hasPrefix("BASALT_") || key.hasPrefix("SPLASH_") || key.hasPrefix("PYTHON") {env[key]=nil}
            env["PYTHONSAFEPATH"]="1"
            env["PYTHONNOUSERSITE"]="1"
            env["HF_HUB_DISABLE_TELEMETRY"]="1"
            let key=UUID().uuidString+UUID().uuidString
            upstreamKey=key
            var args=["serve","--model",AppleCLI.identifier(model)]+local
            if model.backend == .basalt {
                env["BASALT_API_KEY"]=key
                args+=["--model-path",model.path,"--rest","--no-cloud-fallback","--session-log","off"]
            }else{
                env["SPLASH_API_KEY"]=key
                env["SPLASH_DATA_DIR"]=portEnvironment["SPLASH_DATA_DIR"]
                args+=["--offline","--max-context",String(contextTokens),"--idle-release","off"]
                if let draft=model.splashDraft {
                    args+=["--model-dir",model.path,"--draft-model",draft]
                    if model.modelFormat=="GGUF" {args.append("--language-only")}
                }
            }
            p.arguments=args
        case .mlx:
            guard let runtime else{throw Issue("未选择 MLX 引擎")}
            // Use the entry point's own interpreter even if the app inherited another environment.
            env["PYTHONHOME"]=nil
            env["PYTHONPATH"]=nil
            p.executableURL=runtime
            p.arguments=local+["--model",model.path]
        default:throw Issue("服务配置无效")
        }
        p.environment=env
        p.standardOutput=FileHandle.nullDevice
        p.standardError=FileHandle.nullDevice
        p.terminationHandler={ [weak self] child in Task{@MainActor in
            guard let self,self.process === child else{return}
            // Only a private group we observed at launch. An interrupted Splash launcher
            // can leave its preparation or inference worker running after the parent exits.
            if let group=self.engineGroup {kill(-group,SIGKILL);self.engineGroup=nil}
            if self.phase != .stopping && self.error.isEmpty {
                self.error=self.strataDirectory != nil ? "Strata 已退出 请检查组件和可用内存":"引擎已退出，请检查模型格式和可用内存。"
            }
            self.work?.cancel();self.reply?.cancel();self.process=nil
            self.finish()
        }}
        try p.run();process=p
        let pid=p.processIdentifier
        if model.appleCLI,pid>1,getpgid(pid)==pid {engineGroup=pid}
    }
    private func warmup()async throws{
        let result=try await json("/v1/chat/completions",["model":chatName,"messages":[["role":"user","content":"Hi"]],"max_tokens":1,"stream":false])
        if (borrowed || selected?.backend == .strata || selected?.appleCLI==true) && (result["choices"] as? [Object])?.isEmpty != false {throw Issue("本机 API 不支持聊天补全。")}
    }
    func waitForService()async throws{
        for _ in 0..<500{
            try await Task.sleep(nanoseconds:400_000_000)
            guard process?.isRunning==true else{throw Issue("引擎未能启动，请检查模型格式和可用内存。")}
            // Recent MLX-LM scans the entire HF cache on /v1/models, which can also fail on a fresh Mac.
            if selected?.backend == .mlx, (try? await json("/health",timeout:2))?["status"] as? String == "ok" {return}
            if let model=selected,model.appleCLI {
                let basalt=model.backend == .basalt
                let endpoint=basalt ? "/v1/models/current":"/v1/models"
                guard let (code,listing)=try? await response(endpoint,nil,at:nil,timeout:2) else{continue}
                if code==401 || code==403 {throw Issue("引擎身份验证失败 请检查运行组件")}
                guard code==200 else{continue}
                let expected=AppleCLI.identifier(model)
                // Basalt can stay online in stub mode. Only accept the loaded model,
                // not another entry in its global Hugging Face cache.
                let row=basalt ? listing:(listing["data"] as? [Object])?.first{$0["id"] as? String==expected}
                guard let row,row["owned_by"] as? String==model.backend.rawValue.lowercased(),
                      let id=row["id"] as? String,!id.isEmpty,
                      !basalt || row["display_name"] as? String==expected else{throw Issue("引擎返回的模型不符 请刷新列表")}
                if ["failed","error","stub"].contains(Catalog.status(row) ?? "") {throw Issue("引擎加载失败 请检查模型文件")}
                if basalt && row["is_ready"] as? Bool != true {continue}
                actualContext=Catalog.tokenLimit([row["effective_context"]]) ?? Catalog.contextLimit(row)
                instance=id
                return
            }
            guard selected?.backend == .strata else{
                if (try? await json(ollama ? "/api/version":"/v1/models",timeout:2)) != nil {return}
                continue
            }
            guard let (code,listing)=try? await response("/v1/models",nil,at:nil,timeout:2) else{continue}
            if code==401 || code==403 {throw Issue("Strata 身份验证失败 请检查运行组件")}
            guard code==200,let rows=listing["data"] as? [Object],!rows.isEmpty else{continue}
            guard let row=rows.first(where:{$0["id"] as? String==tag && $0["alias_of"] as? String==nil})
                else{throw Issue("Strata 返回的模型不符 请刷新列表")}
            let state=Catalog.status(row)
            if state=="loading" {continue}
            if state=="error" || state=="failed" {throw Issue("Strata 加载失败 请检查模型配套文件")}
            actualContext=Catalog.contextLimit(row)
            return
        }
        throw URLError(.timedOut)
    }
    func running()async throws->Object?{
        let ps=try await json("/api/ps")
        guard let models=ps["models"] as? [Object] else{throw Issue("未能确认已加载的模型，请检查 Ollama 服务。")}
        return models.first{($0["name"] as? String)==tag || ($0["model"] as? String)==tag}
    }
    private func requestLoad(_ path:String,_ body:Object)async throws->Object{
        try Task.checkCancellation()
        awaitingLoad=true
        defer {awaitingLoad=false}
        let result=try await json(path,body)
        try Task.checkCancellation()
        return result
    }
    func loadOllama(external:Bool)async throws{
        phase = .loading
        let info=try await json("/api/show",["model":tag])
        if info["remote_host"] != nil || info["remote_model"] != nil {throw Issue("仅可启动本地模型")}
        if let caps=info["capabilities"] as? [String],!caps.contains("completion"){throw Issue("该模型不支持文字对话")}
        if var model=selected {
            model.readMetadata(info)
            model.maxContext=Catalog.contextLimit(info["model_info"] as? Object) ?? model.maxContext
            updateDetails(model)
        }
        if external,let live=try await running(){
            borrowed=true;actualContext=live["context_length"] as? Int;return
        }
        _=try await requestLoad("/api/generate",["model":tag,"stream":false,"keep_alive":external ? 300 : -1,"options":["num_ctx":contextTokens]])
        loadedHere=true
        guard phase == .loading else{return}
        guard let live=try await running() else{throw Issue("模型未驻留，请检查可用内存。")}
        actualContext=live["context_length"] as? Int
    }
    func loadStudio()async throws{
        phase = .loading
        let list=try await json("/api/v1/models")
        guard let item=(list["models"] as? [Object])?.first(where:{$0["key"] as? String==tag}) else{throw Issue("模型已变更，请刷新列表。")}
        if var model=selected {
            model.readMetadata(item)
            model.maxContext=Catalog.contextLimit(item) ?? model.maxContext
            updateDetails(model)
        }
        if let live=(item["loaded_instances"] as? [Object])?.first,let key=live["id"] as? String {
            instance=key;borrowed=true;actualContext=(live["config"] as? Object)?["context_length"] as? Int;return
        }
        let res=try await requestLoad("/api/v1/models/load",["model":tag,"context_length":contextTokens])
        guard let key=res["instance_id"] as? String else{throw Issue("未能加载 LM Studio 模型")}
        instance=key;loadedHere=true
        actualContext=(res["load_config"] as? Object)?["context_length"] as? Int
    }
    func stop(){
        cancelLaunchTask()
        guard phase != .off,phase != .stopping else{return}
        checking?.cancel();checking=nil
        phase = .stopping;localAPI.stop();reply?.cancel()
        if let p=process {
            work?.cancel()
            if p.isRunning {
                // EOF lets Strata shut down the inference workers it owns.
                if let owner=strataOwner {try? owner.close();strataOwner=nil}
                else {p.terminate()}
                Task { [weak self] in
                    try? await Task.sleep(for:.seconds(5))
                    guard self?.process === p,p.isRunning,p.processIdentifier>0 else{return}
                    kill(p.processIdentifier,SIGKILL)
                }
            }
            return
        }
        let opening=work
        // Cancel probes immediately, but keep an external load's reply so we can unload our instance.
        if !awaitingLoad {opening?.cancel()}
        Task {
            await opening?.value
            if loadedHere {
                do {
                    if ollama {_=try await json("/api/generate",["model":tag,"keep_alive":0],timeout:20)}
                    else {_=try await json("/api/v1/models/unload",["instance_id":instance],timeout:20)}
                }catch{self.error="未确认卸载，请检查本机服务。";pending=nil}
            }
            finish()
        }
    }
    func finish(){
        checking?.cancel();checking=nil
        localAPI.stop()
        try? strataOwner?.close()
        strataOwner=nil;upstreamKey=nil
        if let dir=strataDirectory {
            do {try fm.removeItem(at:dir)}
            catch {self.error="未能清理 Strata 临时配置"}
            strataDirectory=nil
        }
        loadedHere=false;borrowed=false;actualContext=nil;instance=""
        port=portFor(selected)
        phase = .off
        if let next=pending {pending=nil;apply(next);start()}
    }
    func send(){
        let original=draft
        let input=original.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !input.isEmpty, phase == .ready, !generating, let model=selected else{return}
        error="";draft="";generating=true
        turns.append(["role":"user","content":input])
        let messages=turns
        turns.append(["role":"assistant","content":""])
        reply=Task {
            var answer=""
            var nextUpdate=ContinuousClock.now
            let interrupted="模型回复中断，请重试。"
            defer {
                if answer.isEmpty {
                    turns.removeLast(2)
                    if !Task.isCancelled && draft.isEmpty {draft=original}
                } else if turns.last?["content"] != answer {
                    turns[turns.count-1]["content"]=answer
                }
                generating=false
            }
            do {
                try Task.checkCancellation()
                var body:Object=["model":chatName,"messages":messages,"stream":true]
                if ollama {
                    if !borrowed {body["keep_alive"]=process == nil ? 300 : -1;body["options"]=["num_ctx":contextTokens]}
                    if tag.lowercased().contains("qwen4"){body["think"]="high"}
                }else{
                    body["stream_options"]=["include_usage":true]
                }
                var req=try request(ollama ? "/api/chat":"/v1/chat/completions",body)
                req.timeoutInterval=EngineTimeout.generation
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
                    throw serviceError(obj) ?? Issue("HTTP \(status) 请求失败，请重试。")
                }
                var complete=false, limit=false
                var measured=ReplyUsage()
                var lines=stream.lines.makeAsyncIterator()
                while let line=try await lines.next() {
                    try Task.checkCancellation()
                    if line.isEmpty || line.hasPrefix(":") || line.hasPrefix("event:") || line.hasPrefix("id:") || line.hasPrefix("retry:") {continue}
                    let event=line.hasPrefix("data:")
                    let raw=event ? String(line.dropFirst(5)).trimmingCharacters(in:.whitespaces) : line
                    if raw=="[DONE]" {complete=true;break}
                    if raw.isEmpty {continue}
                    var data=Data(raw.utf8)
                    // Some engines ignore stream:true and return a single multi-line JSON object.
                    if !event && response.mimeType=="application/json" {
                        while let rest=try await lines.next() {
                            guard data.count+rest.utf8.count<16*1024*1024 else{throw Issue(interrupted)}
                            data.append(10)
                            data.append(contentsOf:rest.utf8)
                        }
                    }
                    guard let obj=(try? JSONSerialization.jsonObject(with:data)) as? Object else{throw Issue(interrupted)}
                    if let issue=serviceError(obj) {throw issue}
                    if ReplyUsage.failed(obj) {throw Issue(interrupted)}
                    measured.update(obj)
                    let choice=(obj["choices"] as? [Object])?.first
                    let message=choice?["message"] as? Object
                    if (choice?["finish_reason"] as? String ?? obj["done_reason"] as? String)=="length" {limit=true}
                    let msg=(obj["message"] as? Object) ?? (choice?["delta"] as? Object) ?? (answer.isEmpty ? message:nil)
                    if let text=msg?["content"] as? String,!text.isEmpty {
                        answer+=text
                        // Publish the first text immediately, then coalesce bursts of tokens.
                        if ContinuousClock.now >= nextUpdate {
                            turns[turns.count-1]["content"]=answer
                            nextUpdate = .now + .milliseconds(33)
                        }
                    }
                    if obj["done"] as? Bool == true {complete=true;break}
                    // Compatible engines can send usage after the final content delta.
                    if choice?["finish_reason"] is String || (!event && message != nil) {complete=true}
                }
                guard complete else{throw Issue(interrupted)}
                try Task.checkCancellation()
                // A reasoning-only response can consume the entire output budget without visible text.
                let counts=measured.result
                if !answer.isEmpty || (limit && (counts?.output ?? 0)>0) {
                    usage.record(counts ?? UsageCount(calls:1),model:model)
                }
                if answer.isEmpty {throw Issue("未收到文本回复，请重试。")}
            } catch {
                if !Task.isCancelled {
                    self.error=(error as? Issue)?.message ?? interrupted
                }
            }
        }
    }
}

struct Panel:View {
    private struct ChatBubble:View,Equatable {
        let text:String
        let mine:Bool
        var body:some View {
            spacedText(text.isEmpty ? "正在生成…":text)
                .textSelection(.enabled).centeredBody().padding(10)
                .haloSurface(HaloShape.control,tint:mine ? accent.opacity(0.15):nil)
                .frame(maxWidth:.infinity,alignment:mine ? .trailing:.leading)
        }
    }

    @Environment(\.displayScale) private var displayScale
    private static let icon:NSImage = NSImage(contentsOf:Bundle.main.resourceURL!.appendingPathComponent("icon_128x128.png")) ?? NSApp.applicationIconImage
    @ObservedObject var m:Model
    @State private var copyEvent: (port: Int, id: UUID)?
    @State private var writing=false
    @State private var followingReply=true
    private var choosing:Bool {m.browsing || m.choosingContext || m.page != nil}
    private var canWrite:Bool {m.chat && !choosing && m.phase == .ready}
    private var actionTint:Color? {
        switch m.displayPhase {
        case .ready, .stopping:
            return m.borrowed ? nil : Color(red:1,green:135.0/255,blue:120.0/255)
        case .off, .starting, .loading: return accent
        }
    }
    private var actionTitle:String {
        switch m.displayPhase {
        case .off: return "启动模型"
        case .ready: return m.borrowed ? "断开连接" : "停止模型"
        case .starting, .loading: return "加载中"
        case .stopping: return "正在停止"
        }
    }
    private func submit(){
        guard canWrite,!m.generating else{return}
        m.send()
        writing=true
    }
    private func header(navigating:Bool)->some View {
        HStack(spacing:10){
            Button {m.page=navigating ? nil:.navigation} label:{
                Image(nsImage:Self.icon).resizable().frame(width:46,height:46).clipShape(HaloShape.control)
            }.buttonStyle(QuietButton())
            .accessibilityLabel(navigating ? "返回主界面":"选择界面")
            .help(navigating ? "返回主界面":"功能")
            VStack(alignment:.leading,spacing:3){
                Text("GLIMMER").tracking(0.6).centeredText(.modelTitle).frame(height:27)
                Text("智能助手启动器").tracking(3.8).centeredText(.glimmer(11,500)).foregroundStyle(.secondary)
            }
            Spacer()
            if navigating {
                Button {m.page = .settings} label:{
                    lucideIcon("settings",size:15).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).accessibilityLabel("设置").help("设置")
                Button {m.page=nil} label:{
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("返回主界面")
            } else {
                if m.needsShareAuthorization {
                    Button {m.page = .sharing} label:{
                        Text("共享待授权").centeredText(.glimmer(11,500)).foregroundStyle(accent)
                            .frame(height:26).contentShape(Rectangle())
                    }.buttonStyle(QuietButton()).accessibilityLabel("授权恢复网络共享")
                }
                HStack(spacing:6){
                    Circle().fill(m.displayPhase == .ready ? Color.green : (m.displayPhase == .off ? .gray : .orange)).frame(width:7,height:7)
                    Text(m.displayPhase.rawValue).centeredText(.glimmer(12,500))
                }.padding(.horizontal,11).frame(height:26).haloSurface(HaloShape.compact)
            }
        }
    }
    private var navigation:some View {
        VStack(spacing:18){
            header(navigating:true)
            GeometryReader { bounds in
                let height = m.chat ? max(114,(bounds.size.height-14)/2) : 114
                ScrollView {
                    VStack(spacing:14){
                        PageCard(title:"网络共享",subtitle:"API 地址与访问密钥",artwork:"Share",expanded:m.chat){m.page = .sharing}
                            .frame(height:height).scrollEntry()
                        PageCard(title:"用量统计",subtitle:"调用次数与 Token 用量",artwork:"Usage",expanded:m.chat){m.page = .usage}
                            .frame(height:height).scrollEntry()
                    }.coordinateSpace(name:"entryList")
                }.scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(.horizontal,23).padding(.top,5).padding(.bottom,23)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .onExitCommand {m.page=nil}
    }
    var body:some View{
        VStack(spacing:18){
            header(navigating:false)
            VStack(alignment:.leading,spacing:13){
                GeometryReader { proxy in
                    let badges=ModelBadges(labels:m.selected?.badges.map{$0.uppercased()} ?? ["点击刷新查找本机模型"],width:proxy.size.width,scale:displayScale)
                    VStack(alignment:.leading,spacing:13) {
                        HStack {
                            Button{m.browsing=true}label:{
                                ModelName(m.selected?.displayTitle(badges.visibleLabels) ?? "选择本机模型")
                                    .centeredText(.modelTitle)
                                    .foregroundStyle(Color.primary)
                                    .lineLimit(1).truncationMode(.middle)
                                    .frame(maxWidth:.infinity,alignment:.leading)
                                    .contentShape(Rectangle())
                            }.buttonStyle(QuietButton(dimWhenDisabled:false)).disabled(!m.selectable)
                            .help(m.selected?.title ?? "选择本机模型").accessibilityHint("打开本机模型列表")
                            RefreshIcon(m:m)
                        }.frame(height:26)
                        badges
                    }
                }.frame(height:26+13+24)
                Divider()
                HStack {
                    Label {Text("上下文").centeredBody()} icon:{Image(systemName:"text.alignleft")}.foregroundStyle(.secondary)
                    Spacer()
                    if m.actualContext == nil && (m.selected?.backend == .mlx || m.selected?.backend == .basalt || m.selected?.backend == .compatible) {
                        Group {
                            if let max=m.selected?.maxContext {contextValue(Double(max)/1024,prefix:"引擎管理 · 最高 ")}
                            else {Text("引擎管理")}
                        }.centeredBody().foregroundStyle(.secondary)
                    } else if m.borrowed || (m.actualContext != nil && m.actualContext != m.contextTokens) {
                        Group {
                            if let actual=m.actualContext {contextValue(Double(actual)/1024)}
                            else {Text("已有服务")}
                        }.centeredBody().frame(minWidth:80)
                    } else {
                        ContextButton(value:m.context){m.choosingContext=true}.disabled(m.phase != .off || m.selected == nil)
                    }
                }.font(.contextText)
                HStack {
                    Label("本地服务",systemImage:"network").foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        NSPasteboard.general.clearContents()
                        if NSPasteboard.general.setString(m.endpoint,forType:.string) {copyEvent=(m.port,UUID())}
                    } label: {
                        CopyLabel(text:"127.0.0.1:\(String(m.port))",copied:copyEvent?.port == m.port)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(QuietButton()).help("复制本地服务地址")
                    .onChange(of:m.port) { _,_ in copyEvent=nil }
                    .task(id:copyEvent?.id) {
                        guard copyEvent != nil else{return}
                        try? await Task.sleep(for:.milliseconds(1500))
                        if !Task.isCancelled {copyEvent=nil}
                    }
                }.frame(height:16)
            }.padding(18).haloSurface(HaloShape.panel)
            HStack(spacing:10){
                Button{if m.phase == .off { m.start() } else {m.stop()}}label:{
                    HStack {
                        Group {
                            if m.displayPhase == .loading || m.displayPhase == .stopping {ModelProgressRing()}
                            else if m.displayPhase == .off {lucideIcon("play")}
                            else {lucideIcon("square",size:14)}
                        }.frame(width:16,height:16)
                        Text(actionTitle).centeredBody(600)
                        if m.displayPhase == .ready,let start=m.readySince {
                            ModelRuntime(start:start)
                        }
                    }.frame(maxWidth:.infinity).frame(height:44)
                        .foregroundStyle(actionTint == nil ? Color.white : Color.black)
                        .background(actionTint?.opacity(0.88) ?? Color.clear,in:HaloShape.control)
                        .contentShape(HaloShape.control)
                        .haloSurface(HaloShape.control,tint:actionTint ?? Color.gray.opacity(0.3))
                }.buttonStyle(QuietButton(dimWhenDisabled:m.phase == .off)).disabled(m.phase == .stopping || m.selected == nil || (m.phase == .off && m.generating))
                .accessibilityHint(m.displayPhase == .loading ? "点击取消加载" : "")
                .help(m.displayPhase == .loading ? "点击取消加载" : "")
                Button{
                    if m.chat {writing=false}
                    m.chat.toggle()
                }label:{
                    Label {Text(m.chat ? "收起":"对话").centeredBody()} icon:{
                        lucideIcon(m.chat ? "chevron-up":"message-square").offset(y:m.chat ? -0.5:-1)
                    }.frame(width:78,height:44).contentShape(Rectangle()).haloSurface(HaloShape.control)
                }.buttonStyle(QuietButton(dimWhenDisabled:false)).disabled(m.phase != .ready && !m.chat).acceptChatClick()
                Button {m.page = .navigation} label:{
                    Label {Text("功能").centeredBody()} icon:{
                        lucideIcon("layout-grid").offset(y:-0.5)
                    }.frame(width:78,height:44).contentShape(Rectangle()).haloSurface(HaloShape.control)
                }.buttonStyle(QuietButton()).help("功能")
            }
            if m.chat {
                HStack{Text("本地对话").font(.glimmer(13,500));Spacer();Button("清空"){m.turns=[];writing=canWrite}.disabled(m.generating).buttonStyle(QuietButton()).foregroundStyle(.secondary)}
                ScrollViewReader{reader in
                    ScrollView{
                        VStack(alignment:.leading,spacing:10){
                            if m.turns.isEmpty{Text("对话仅保留在本次应用会话中").foregroundStyle(.secondary).frame(maxWidth:.infinity).padding(.top,55)}
                            ForEach(m.turns.indices,id:\.self){i in
                                let turn=m.turns[i]
                                ChatBubble(text:turn["content"] ?? "",mine:turn["role"] == "user")
                                    .equatable().scrollEntry(start:nil)
                            }
                            Color.clear.frame(height:1).id("end")
                                .onGeometryChange(for:Bool.self){proxy in
                                    guard let viewport=proxy.bounds(of:.scrollView) else{return true}
                                    return viewport.maxY >= proxy.size.height-24
                                } action:{followingReply=$0}
                        }.coordinateSpace(name:"entryList")
                    }.frame(height:170)
                    .onAppear{reader.scrollTo("end",anchor:.bottom)}
                    .onChange(of:m.turns){old,new in
                        if followingReply || new.count>old.count {reader.scrollTo("end",anchor:.bottom)}
                    }
                }
                HStack(spacing:0){
                    SpacedField(query:$m.draft,prompt:m.phase == .ready ? "输入消息":"模型就绪后可输入",focus:$writing) {submit()}
                        .offset(y:-0.5)
                        .padding(.leading,12).frame(maxWidth:.infinity,minHeight:40)
                        .contentShape(Rectangle())
                        .onTapGesture{writing=true}.acceptChatClick()
                    Button{
                        if let event=NSApp.currentEvent,event.type == .leftMouseUp,event.clickCount>1 {return}
                        if m.generating {m.reply?.cancel();writing=true}
                        else {submit()}
                    }label:{
                        Image(systemName:m.generating ? "stop.circle.fill":"arrow.up.circle.fill")
                            .font(.system(size:20)).foregroundStyle(accent)
                            .frame(width:40,height:40).contentShape(Rectangle())
                    }.buttonStyle(QuietButton())
                    .accessibilityLabel(m.generating ? "停止生成":"发送")
                }.haloSurface(HaloShape.control).disabled(!canWrite)
                .task(id:canWrite){
                    guard canWrite else{writing=false;return}
                    await Task.yield()
                    guard !Task.isCancelled else{return}
                    writing=true
                }
            }
        }.padding(.horizontal,23).padding(.bottom,23).padding(.top,5).frame(width:390)
        .opacity(choosing ? 0:1).allowsHitTesting(!choosing).accessibilityHidden(choosing)
        .overlay {
            if m.page == .navigation {navigation}
            else if m.page == .settings {SettingsPanel(m:m)}
            else if m.page == .usage {UsagePanel(book:m.usage,selected:m.selected,models:m.models,expanded:m.chat,notify:m.showNotice){m.page=nil}}
            else if m.page == .sharing {SharingPanel(m:m)}
            else if m.browsing {ModelBrowser(m:m)}
            else if m.choosingContext,let model=m.selected {
                ContextBrowser(value:m.context,model:model,choose:{n in
                    guard m.phase == .off,model==m.selected,model.contexts.contains(n) else{return}
                    m.context=n
                    m.preferences.set(n,forKey:"ctx."+model.id)
                    m.choosingContext=false
                },close:{m.choosingContext=false})
            }
        }
        .overlay(alignment:.top) {
            // Align with the 46 pt icon row, independent of the page or chat height.
            NoticeBanner(m:m).frame(height:46).padding(.top,5)
        }
        .background(WindowSurface(uniform:m.choosingContext))
        .scrollIndicators(.never)
        .font(.glimmer(13))
        .tracking(dataTracking)
    }
}

private struct NoticeBanner:View {
    @ObservedObject var m:Model
    @State private var hovering=false
    var body:some View {
        ZStack {
            if let item=m.notice {
                Button {m.notice=nil} label:{
                    spacedText(item.text).centeredBody(500).lineLimit(1).fixedSize()
                        .foregroundStyle(.white).padding(.horizontal,16).frame(height:34)
                        .background(Color(red:0.215,green:0.212,blue:0.22),in:HaloShape.control)
                        .overlay(HaloShape.control.strokeBorder(.white.opacity(0.16),lineWidth:0.5))
                        .shadow(color:.black.opacity(0.22),radius:8,y:3)
                }.buttonStyle(QuietButton()).accessibilityHint("点击收起提示")
                .onHover {hovering=$0}
                .task(id:hovering ? nil:item.id){
                    guard !hovering else{return}
                    do {try await Task.sleep(for:.seconds(4))} catch {return}
                    if m.notice?.id==item.id {m.notice=nil}
                }
                .onDisappear {hovering=false}
                .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration:0.18),value:m.notice != nil)
    }
}

private struct ModelProgressRing:View {
    @State private var spinning=false

    var body:some View {
        ZStack {
            Circle().stroke(lineWidth:1.8).opacity(0.22)
            Circle().trim(from:0,to:0.37)
                .stroke(style:StrokeStyle(lineWidth:1.8,lineCap:.round))
                .rotationEffect(.degrees(spinning ? 360 : 0))
                .onAppear {
                    withAnimation(.linear(duration:0.9).repeatForever(autoreverses:false)) {spinning=true}
                }
        }.frame(width:12,height:12).accessibilityHidden(true)
    }
}

// Keep one clock per run. Only the small readout redraws each second.
struct ModelRuntime:View {
    let start:ContinuousClock.Instant
    @State private var seconds:Int64=0

    static func label(_ seconds:Int64)->String {
        String(format:"%02lld:%02lld:%02lld",seconds/3600,seconds/60%60,seconds%60)
    }

    var body:some View {
        Text(Self.label(seconds)).monospacedDigit().tracking(dataTracking).centeredText(.glimmer(12,500))
            .frame(minWidth:56)
            .opacity(0.76).lineLimit(1)
            .accessibilityLabel("已运行 "+Self.label(seconds))
            .task(id:start){
                while !Task.isCancelled {
                    seconds=start.duration(to:.now).components.seconds
                    do {try await Task.sleep(until:start + .seconds(seconds+1),clock:.continuous)}
                    catch {return}
                }
            }
    }
}

private struct RefreshIcon:View {
    @ObservedObject var m:Model
    var body:some View {
        RefreshButton(title:"刷新本机模型",busy:{m.scanning || (m.displayPhase == .off && m.phase != .off)}) {m.scan()}
            .font(.system(size:16,weight:.medium)).foregroundStyle(accent)
            .disabled(m.phase != .off || m.generating)
    }
}

private struct ModelRow:View {
    let item:LocalModel
    let current:Bool
    let choose:()->Void
    var body:some View {
        Button(action:choose) {
            HStack(spacing:12){
                Image(systemName:"cube").font(.system(size:17,weight:.medium))
                    .foregroundStyle(current ? accent : .secondary)
                    .frame(width:34,height:34).background(.white.opacity(0.055),in:HaloShape.compact)
                VStack(alignment:.leading,spacing:2){
                    ModelName(item.title).centeredText(.pickerOption)
                    spacedText(item.techniques.joined(separator:" · ")).centeredText(.glimmer(11)).foregroundStyle(.secondary)
                    let supported=item.capabilityLabels
                    spacedText(supported.isEmpty ? "能力未标明":supported.joined(separator:" · "))
                        .centeredText(.glimmer(11)).foregroundStyle(.secondary)
                }.lineLimit(1)
                Spacer(minLength:2)
                if current {Image(systemName:"checkmark.circle.fill").font(.system(size:17)).foregroundStyle(accent)}
            }.padding(.horizontal,12).padding(.vertical,7).frame(minHeight:74)
            .haloSurface(HaloShape.row,tint:current ? accent.opacity(0.15) : nil)
            .contentShape(Rectangle())
        }.buttonStyle(QuietButton())
            .help(item.path.isEmpty ? item.menuTitle : item.path)
            .accessibilityValue(current ? "已选择" : "")
    }

}

private struct ModelBrowser:View {
    @ObservedObject var m:Model
    @State private var search=""
    @State private var connecting=false
    var pastedPort:Int? {
        let address=search.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        guard m.phase == .off,address.range(of:#"^(?:http://)?(?:127\.0\.0\.1|localhost):[0-9]{1,5}(?:/v1)?/?$"#,options:.regularExpression) != nil else{return nil}
        return OpenCodeEndpoint.localPort(address)
    }
    func connect(_ port:Int) {
        guard !connecting else{return}
        connecting=true
        Task {
            let ok=await m.addService(port)
            connecting=false
            guard m.browsing,pastedPort==port else{return}
            if ok {search=""}else{m.showNotice("未找到模型，请检查本机 API 地址。")}
        }
    }
    @State private var folders=false
    var results:[LocalModel]{
        let q=search.trimmingCharacters(in:.whitespacesAndNewlines)
        var items=m.models.filter{q.isEmpty || ([$0.title,$0.menuTitle]+$0.techniques+$0.capabilityLabels).joined(separator:" ").localizedCaseInsensitiveContains(q)}
        if let i=items.firstIndex(where:{$0.id==m.selected?.id}),i>0{
            let current=items.remove(at:i)
            items.insert(current,at:0)
        }
        return items
    }
    var body:some View {
        VStack(alignment:.leading,spacing:15){
            HStack(spacing:10){
                Text(folders ? "模型目录":"选择模型").centeredText(.modelTitle)
                if !folders{
                    Text(String(m.models.count)).monospacedDigit().centeredText(.glimmer(12,500))
                        .foregroundStyle(accent).padding(.horizontal,8).frame(minWidth:24).frame(height:24).background(accent.opacity(0.10),in:HaloShape.badge)
                }
                Spacer()
                Button{close()}label:{
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            if folders{
                Text("移除目录不会删除模型文件").font(.glimmer(11)).foregroundStyle(.secondary)
                ScrollView{
                    VStack(spacing:8){
                        ForEach(m.folders,id:\.self){p in
                            HStack{
                                Image(systemName:"folder").foregroundStyle(accent)
                                spacedText(p).centeredBody().lineLimit(1).truncationMode(.middle).help(p)
                                Spacer()
                                Button{m.manageFolder(p);if m.folders.isEmpty{folders=false}}label:{
                                    Image(systemName:"minus.circle")
                                }.buttonStyle(QuietButton()).help("从列表移除")
                            }.padding(12).haloSurface(HaloShape.row).scrollEntry()
                        }
                    }.coordinateSpace(name:"entryList")
                }
            }else{
                HStack(spacing:9){
                    Image(systemName:"magnifyingglass").foregroundStyle(.secondary)
                    SpacedField(query:$search) {
                        if let port=pastedPort {connect(port)}
                        else if results.count==1,let first=results.first {choose(first)}
                    }.offset(y:-0.5).help("搜索模型，或粘贴本机 API 地址")
                    if !search.isEmpty {Button{search=""}label:{Image(systemName:"xmark.circle.fill")}.buttonStyle(QuietButton())}
                }.padding(.horizontal,12).frame(height:36).haloSurface(HaloShape.control)
                if let port=pastedPort {
                    Button{connect(port)}label:{
                        Label(connecting ? "正在连接":"接入本机",systemImage:"network")
                            .frame(maxWidth:.infinity).padding(14).haloSurface(HaloShape.row)
                    }.buttonStyle(QuietButton()).foregroundStyle(accent).disabled(connecting)
                    Spacer()
                }else if results.isEmpty {
                    Text(m.models.isEmpty ? "未发现可启动的本机模型":"没有匹配的模型")
                        .foregroundStyle(.secondary).frame(maxWidth:.infinity,maxHeight:.infinity)
                } else {
                    ScrollView{
                        VStack(spacing:7){
                            ForEach(results){item in
                                ModelRow(item:item,current:m.selected?.id==item.id){choose(item)}.scrollEntry()
                            }
                        }.padding(1).coordinateSpace(name:"entryList")
                    }.scrollBounceBehavior(.basedOnSize)
                }
            }
            Divider()
            HStack(spacing:12){
                if m.phase == .off{
                    Button{m.manageFolder();search=""}label:{Label {Text("添加目录").centeredBody()} icon:{Image(systemName:"folder.badge.plus")}}.buttonStyle(QuietButton()).foregroundStyle(accent)
                        .help("点击添加模型目录，右键指定 MLX 环境")
                        .contextMenu {
                            Button("指定 MLX 环境"){m.chooseMLXEnvironment()}
                            if let path=m.mlxEnvironment {
                                Text(path)
                                Button("恢复自动选择"){m.chooseMLXEnvironment(automatic:true)}
                            }
                        }
                    if m.folders.isEmpty { Spacer();spacedText(m.hardware).centeredText(.glimmer(11)).foregroundStyle(.secondary).lineLimit(1) }
                    else {
                        Button(folders ? "返回列表":"管理目录"){folders.toggle()}.buttonStyle(QuietButton()).foregroundStyle(.secondary)
                    }
                    Spacer()
                    RefreshIcon(m:m)
                }else{
                    Text(m.borrowed ? "切换时会断开连接，原模型继续运行":"选择其他模型将停止当前模型并切换").font(.glimmer(11)).foregroundStyle(.secondary)
                }
            }.frame(height:26)
        }.padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
        .onExitCommand {close()}
    }
    func close(){m.browsing=false}
    func choose(_ model:LocalModel){
        guard m.selectable else{return}
        m.select(model);close()
    }
}

@MainActor final class Delegate:NSObject,NSApplicationDelegate {
    let m=Model()
    #if !DEBUG
    private lazy var updates=AppUpdates(model:m)
    #endif
    var window:NSWindow!
    var status:NSStatusItem!
    private var modelItems=[NSMenuItem]()
    private var sharingItems=[NSMenuItem]()

    private var usageUpdates:AnyCancellable?
    private func watchUsage() {
        // Closing the window keeps the application alive. Check visibility even
        // when another app has keyboard focus.
        let visible=NotificationCenter.default.publisher(for:NSWindow.didChangeOcclusionStateNotification,object:window)
            .map { [weak window] _ in window?.occlusionState.contains(.visible)==true }
            .prepend(window.occlusionState.contains(.visible))
        usageUpdates=m.$page.combineLatest(m.$selected,m.$models,visible)
            .map {page,selected,models,shown in
                let name=selected.flatMap {$0.readsOpenCode(in:models) ? $0.name:nil}
                return UsageSchedule(name:name,visible:shown && page == .usage)
            }
            .removeDuplicates()
            .sink { [weak self] plan in self?.m.usage.watch(plan) }
    }

    private func actionsMenu(application:Bool)->NSMenu {
        let menu=NSMenu(title:application ? "Glimmer":"")
        menu.autoenablesItems=false
        func add(_ title:String,_ action:Selector,_ key:String="")->NSMenuItem {
            let item=menu.addItem(withTitle:title,action:action,keyEquivalent:key)
            item.target=self
            return item
        }
        _=add("显示窗口",#selector(show))
        modelItems.append(add("启动模型",#selector(toggle)))
        sharingItems.append(add("网络共享",#selector(openSharing)))
        _=add("用量统计",#selector(openUsage))
        _=add("退出软件",#selector(quit),application ? "q":"")
        return menu
    }
    var quitting=false
    func applicationDidBecomeActive(_ notification:Notification) {m.refreshLoginState()}
    func applicationDidFinishLaunching(_ notification: Notification) {
        let main=NSMenu()
        main.addItem(withTitle:"Glimmer",action:nil,keyEquivalent:"").submenu=actionsMenu(application:true)
        let edit=NSMenu(title:"编辑")
        for (s,a,k) in [("撤销","undo:","z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle:s,action:NSSelectorFromString(a),keyEquivalent:k)
        }
        main.addItem(withTitle:"编辑",action:nil,keyEquivalent:"").submenu=edit
        NSApp.mainMenu=main
        #if DEBUG
        if CommandLine.arguments.contains("--ui-test"),let path=ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"] {
            m.base=URL(fileURLWithPath:path)
            m.portHome=home
            m.portEnvironment=["OPENCODE_CONFIG":"/dev/null"]
        }
        #endif
        m.beginLaunch(startNow:CommandLine.arguments.contains("--start"))
        let host=NSHostingController(rootView:Panel(m:m))
        host.sizingOptions=[.preferredContentSize,.intrinsicContentSize]
        window=NSWindow(contentViewController:host)
        window.styleMask=[.titled,.closable,.miniaturizable,.fullSizeContentView]
        window.isOpaque=false;window.backgroundColor = .clear;window.hasShadow=true
        window.appearance=NSAppearance(named:.darkAqua);window.title="Glimmer";window.titleVisibility = .hidden;window.titlebarAppearsTransparent=true
        window.isReleasedWhenClosed=false;window.isMovableByWindowBackground=true
        watchUsage()
        window.contentView?.superview?.layoutSubtreeIfNeeded()
        window.center()
        m.changed={ [weak self] in self?.refresh() }
        refresh()
        if CommandLine.arguments.contains("--background") {window.orderFront(nil)}
        else {show()}
        #if DEBUG
        if CommandLine.arguments.contains("--ui-test"){runUITest()}
        #else
        updates.start()
        #endif
    }
    func refresh(){
        if quitting && m.phase == .off {NSApp.reply(toApplicationShouldTerminate:true);return}
        // Don't create a transient icon on a hidden cold start. Reuse its menu on later toggles.
        let showIcon = !m.hideMenuBarIcon
        if status == nil && showIcon {
            status=NSStatusBar.system.statusItem(withLength:NSStatusItem.squareLength)
            status.menu=actionsMenu(application:false)
        }
        if let status {
            if status.isVisible != showIcon {status.isVisible=showIcon}
            let image=m.displayPhase == .ready ? MenuBarIcon.running : MenuBarIcon.idle
            if status.button?.image !== image {status.button?.image=image}
            let tooltip=m.access == nil ? "Glimmer":"Glimmer · 网络共享中"
            if status.button?.toolTip != tooltip {status.button?.toolTip=tooltip}
        }
        let title:String
        switch m.displayPhase {
        case .off: title="启动模型"
        case .starting, .loading: title="正在加载"
        case .ready: title="停止模型"
        case .stopping: title="正在停止"
        }
        let tip=m.displayPhase == .loading ? "取消加载" : nil
        for item in modelItems where item.title != title || item.toolTip != tip {
            item.title=title
            item.toolTip=tip
            item.isEnabled=m.displayPhase != .stopping
        }
        let checked:NSControl.StateValue=m.access == nil ? .off : .on
        for item in sharingItems where item.state != checked {item.state=checked}
    }
    @objc func openSharing(){
        m.browsing=false;m.choosingContext=false;m.page = .sharing
        show()
    }
    @objc func openUsage(){
        m.browsing=false;m.choosingContext=false;m.page = .usage
        show()
    }
    @objc func quit(){NSApp.terminate(nil)}
    @objc func toggle(){if m.phase == .off{if m.selected != nil{m.start()};show()}else{m.stop()}}
    @objc func show(){NSApp.activate(ignoringOtherApps:true);window.makeKeyAndOrderFront(nil)}
    func applicationShouldHandleReopen(_ sender:NSApplication,hasVisibleWindows flag:Bool)->Bool{show();return true}
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply{
        if m.phase != .off {quitting=true;m.pending=nil;m.stop();return .terminateLater}
        return .terminateNow
    }
}
@main struct Entry { @MainActor static func main() {
let app=NSApplication.shared
let delegate=Delegate()
app.delegate=delegate
app.setActivationPolicy(.regular)
app.run()
withExtendedLifetime(delegate){} }}
