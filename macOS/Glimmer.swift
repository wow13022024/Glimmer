import AppKit
import Combine
import ServiceManagement

enum Phase:String {
    case off = "已停止", starting = "正在启动", loading = "加载中", ready = "运行中", stopping = "正在停止"
}

final class LocalOnly:NSObject,URLSessionTaskDelegate {
    func urlSession(_ session:URLSession,task:URLSessionTask,willPerformHTTPRedirection response:HTTPURLResponse,newRequest request:URLRequest,completionHandler:@escaping (URLRequest?)->Void){completionHandler(nil)}
}
func freePort(_ preferred:Int,locked:Bool=false,excluding:Int?=nil,claim:((Int)throws->Void)?=nil)throws->Int {
    let candidates=[preferred]+(locked ? []:Array(11434...11524).filter{$0 != preferred})
    for port in candidates where port != excluding {
        let ephemeral=port==0 && !locked && claim==nil
        guard ephemeral || OpenCodeEndpoint.valid(port) else{continue}
        // A relay must keep its socket. A probe alone can go stale during model startup.
        if let claim {
            do {try claim(port);return port}
            catch ShareError.portBusy {continue}
        }
        let fd=socket(AF_INET,SOCK_STREAM,0)
        guard fd>=0 else{break}
        defer{close(fd)}
        var reuse:Int32=1
        setsockopt(fd,SOL_SOCKET,SO_REUSEADDR,&reuse,socklen_t(MemoryLayout<Int32>.size))
        var a=sockaddr_in()
        a.sin_len=UInt8(MemoryLayout<sockaddr_in>.size);a.sin_family=sa_family_t(AF_INET)
        a.sin_port=UInt16(port).bigEndian;a.sin_addr.s_addr=inet_addr("127.0.0.1")
        let result=withUnsafePointer(to:&a){ptr in ptr.withMemoryRebound(to:sockaddr.self,capacity:1){Darwin.bind(fd,$0,socklen_t(MemoryLayout<sockaddr_in>.size))}}
        guard result==0 else{continue}
        if !ephemeral {return port}
        // Let the OS give each private engine a separate port, even on parallel launches.
        var size=socklen_t(MemoryLayout<sockaddr_in>.size)
        let status=withUnsafeMutablePointer(to:&a) { ptr in
            ptr.withMemoryRebound(to:sockaddr.self,capacity:1) {getsockname(fd,$0,&size)}
        }
        let assigned=Int(UInt16(bigEndian:a.sin_port))
        if status==0,assigned != excluding,OpenCodeEndpoint.valid(assigned) {return assigned}
    }
    if locked {throw Issue("本地端口 \(preferred) 被占用，请释放后重试。",allowsFallback:false)}
    throw Issue("没有可用的本地端口。",allowsFallback:false)
}
@MainActor final class Model:ObservableObject {
    private(set) var readySince:ContinuousClock.Instant?
    @Published var phase = Phase.off {
        didSet {
            if oldValue == .ready && phase != .ready {cancelScan()}
            // A direct switch passes through .off while the old engine hands over.
            if phase == .off && pending==nil {readySince=nil}
            if phase == .ready && oldValue != .ready {readySince=borrowed ? nil:(readySince ?? .now)}
            if phase != .starting && phase != .loading {autoConnecting=false}
            updateDisplayPhase()
            checkMemory()
            if phase == .ready {
                if let id=selected?.id {
                    let recent=preferences.stringArray(forKey:"recentEngines") ?? []
                    if recent.first != id {preferences.set([id]+recent.filter{$0 != id}.prefix(11),forKey:"recentEngines")}
                }
                let share=currentShare
                share.restoring = shareEnabled && (oldValue == .loading || oldValue == .starting)
                startSharingIfNeeded(share)
                scheduleIdle()
            }
            else {
                idleTimer.cancel()
                if !routingEnabled || (pending != nil && !unifiedAccess) {closeShares()}
            }
            changed?()
        }
    }
    // The service always uses phase. Only the labels coalesce short-lived states.
    @Published private(set) var displayPhase = Phase.off
    private var actionPhase:Phase {phase == .starting ? .loading:phase}
    var canToggleModel:Bool {phase != .stopping && displayPhase == actionPhase}
    private var phaseLabel: Task<Void, Never>?
    private func updateDisplayPhase() {
        if phase == .off && pending != nil {return}
        let next=actionPhase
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
    enum Page {case navigation, about, tea, settings, sharing, usage}
    @Published var page:Page?
    lazy var usage=UsageBook(preferences)
    // Only the active mode can listen. Its key and port never replace the other mode's.
    @MainActor final class ShareSession:ObservableObject {
        let one:Bool
        let keys:LANKeyStore
        let server=LANServer()
        var portKey:String {one ? "oneSharePort":"sharePort"}
        var keyFlag:String {one ? "hasOneShareKey":"hasShareKey"}
        var id=UUID()
        @Published fileprivate(set) var access:LANAccess?
        @Published fileprivate(set) var activity=DeviceActivity()
        @Published fileprivate(set) var error=""
        @Published fileprivate(set) var needsAuthorization=false
        @Published fileprivate(set) var resetting=false
        @Published fileprivate(set) var keyRevision=0
        @Published fileprivate(set) var requested=false
        var restoring=false
        init(one:Bool,keys:LANKeyStore) {self.one=one;self.keys=keys}
    }
    let sharing:ShareSession
    let oneSharing:ShareSession
    var currentShare:ShareSession {unifiedAccess ? oneSharing:sharing}
    private var shareUpdates:AnyCancellable?
    private let localAPI=LANServer()
    private let engineScheduler=EngineScheduler()
    private var routingEnabled=false
    private var listeningPort:Int?
    private var stoppingTask:Task<Void,Never>?
    @Published private var localActivity=DeviceActivity()
    var localInUse:Bool {localActivity.local}
    var processingRequest:Bool {
        phase == .ready && !sleeping && !waking && (generating || localActivity.generating || currentShare.activity.generating)
    }
    private var upstream=11434
    let preferences:UserDefaults
    @Published private(set) var shareEnabled=false
    var access:LANAccess? {sharing.access}
    var shareError:String {currentShare.error}
    var needsShareAuthorization:Bool {currentShare.needsAuthorization}
    var resettingKey:Bool {currentShare.resetting}
    var showSharedModelLoading:Bool {
        shareEnabled && (phase == .starting || phase == .loading || (currentShare.restoring && currentShare.requested))
    }
    var shareStatus:String {shareStatus(currentShare)}
    func shareStatus(_ share:ShareSession)->String {
        let devices=share.activity.count(includingHost:localInUse || (phase == .ready && generating))
        if devices>0 {return "当前连接 \(devices) 台设备"}
        guard shareEnabled else{return "开启后可供局域网设备访问"}
        guard share.access != nil else {
            if phase == .starting || phase == .loading {return "正在启动模型"}
            guard phase == .ready else{return "等待模型启动"}
            if share.needsAuthorization {return "等待授权"}
            return share.error.isEmpty ? "正在开启共享":"共享已暂停"
        }
        if phase == .off {return "收到请求自动唤醒模型"}
        if phase == .starting || phase == .loading {return "正在启动模型"}
        if waking {return "正在唤醒模型"}
        return sleeping ? "模型已休眠 请求时唤醒":"等待设备接入"
    }
    private var servingAPI:Bool {localAPI.hasRequests || sharing.server.hasRequests || oneSharing.server.hasRequests}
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
    private enum HiddenIcon {case menuBar,dock}
    @Published private var hiddenIcon:HiddenIcon?
    var hideMenuBarIcon:Bool {hiddenIcon == .menuBar}
    var hideDockIcon:Bool {hiddenIcon == .dock}
    @Published private(set) var autoCheckUpdates=true
    @Published private(set) var idleEnabled=false
    @Published private(set) var idleMinutes=15
    @Published private(set) var unifiedAccess=false
    private var restoreOneOnStop=false
    @Published private(set) var unifiedPort:Int?
    @Published private(set) var sleeping=false {didSet {
        if oldValue != sleeping {
            checkMemory()
            if phase == .ready {refreshRouting()}
        }
    }}
    @Published private(set) var waking=false {didSet {if oldValue != waking {checkMemory()}}}
    private let idleTimer=EngineIdleTimer()
    private var idleRelease:Task<Void,Never>?
    private var wakeTask:Task<Bool,Never>?
    private var sessionID=UUID()
    private var failedStartup:UUID?
    #if DEBUG
    var testIdleDelay:Duration?
    #endif
    var checkUpdates:(()->Void)?
    var configureUpdateChecks:((Bool)->Void)?

    func setAutoCheckUpdates(_ enabled:Bool) {
        guard enabled != autoCheckUpdates else{return}
        autoCheckUpdates=enabled
        preferences.set(enabled,forKey:"autoCheckUpdates")
        configureUpdateChecks?(enabled)
    }

    var updateBusy:Bool {
        generating || waking || idleRelease != nil || phase == .starting || phase == .loading || phase == .stopping ||
            loginBusy || servingAPI || [sharing,oneSharing].contains {$0.resetting || $0.requested}
    }
    var updateNeedsConfirmation:Bool {
        phase != .off || !draft.isEmpty || !drafts.isEmpty || !imageInputs.isEmpty || !imageDrafts.isEmpty ||
            !turns.isEmpty || !histories.isEmpty
    }
    private var didLaunch=false
    private var launchTask:Task<Void,Never>?
    private var autoConnecting=false
    private let approvalHint="请在系统设置的登录项中允许 Glimmer"

    init(shareKeys:LANKeyStore=LANKeyStore(),oneKeys:LANKeyStore=LANKeyStore(one:true),preferences:UserDefaults?=nil,loginItem:LoginItem = .current) {
        self.loginItem=loginItem
        sharing=ShareSession(one:false,keys:shareKeys)
        oneSharing=ShareSession(one:true,keys:oneKeys)
        #if DEBUG
        self.preferences=preferences ?? UserDefaults(suiteName:"local.mooebing.glimmer.test."+UUID().uuidString)!
        #else
        self.preferences=preferences ?? .standard
        if preferences == nil { Self.migratePreferences(to:self.preferences,from:"local.weiguang.Halo") }
        #endif
        folders=self.preferences.stringArray(forKey:"folders") ?? []
        mlxEnvironment=self.preferences.string(forKey:"mlxEnvironment")
        autoConnect=self.preferences.bool(forKey:"autoConnect")
        if self.preferences.bool(forKey:"hideMenuBarIcon") {
            hiddenIcon = .menuBar
            if self.preferences.bool(forKey:"hideDockIcon") {self.preferences.removeObject(forKey:"hideDockIcon")}
        } else if self.preferences.bool(forKey:"hideDockIcon") {
            hiddenIcon = .dock
        }
        autoCheckUpdates=self.preferences.object(forKey:"autoCheckUpdates") as? Bool ?? true
        if let minutes=self.preferences.object(forKey:"idleMinutes") as? Int,Self.idleChoices.contains(minutes) {
            idleMinutes=minutes
            // Older preferences used a positive duration as the on switch.
            let enabled=self.preferences.object(forKey:"idleEnabled")
            idleEnabled=enabled == nil || enabled as? Bool == true
        }
        // The old loopback-only preference was never permission to share on the LAN.
        unifiedAccess=self.preferences.bool(forKey:"glimmerOneEnabled")
        shareEnabled=unifiedAccess && self.preferences.bool(forKey:"oneShareEnabled")
        shareUpdates=sharing.objectWillChange.merge(with:oneSharing.objectWillChange).sink { [weak self] in
            self?.objectWillChange.send()
        }
        let fixed=self.preferences.integer(forKey:"unifiedPort")
        if unifiedAccess && OpenCodeEndpoint.valid(fixed) {unifiedPort=fixed}
        memoryEvents.setEventHandler { [weak self] in self?.checkMemory() }
        memoryEvents.resume()
        refreshLoginState()
    }

    deinit {
        session.invalidateAndCancel()
        memoryCheck?.cancel()
        memoryEvents.cancel()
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
        if hidden != hideMenuBarIcon {setHiddenIcon(hidden ? .menuBar:nil)}
    }

    func setHideDockIcon(_ hidden:Bool) {
        if hidden != hideDockIcon {setHiddenIcon(hidden ? .dock:nil)}
    }

    private func setHiddenIcon(_ icon:HiddenIcon?) {
        hiddenIcon=icon
        preferences.set(hideMenuBarIcon,forKey:"hideMenuBarIcon")
        preferences.set(hideDockIcon,forKey:"hideDockIcon")
        changed?()
    }

    static let idleChoices=[5,15,30,60]
    private func saveIdleSettings() {
        preferences.set(idleEnabled,forKey:"idleEnabled")
        preferences.set(idleMinutes,forKey:"idleMinutes")
        scheduleIdle()
    }
    func copyAgentInfo(to pasteboard:NSPasteboard = .general) {
        guard let port=listeningPort,let selected,
              let text=requestRouting(selected).agentConnectionText(port:port) else {
            showNotice("本地服务尚未就绪")
            return
        }
        pasteboard.clearContents()
        showNotice(pasteboard.setString(text,forType:.string) ? "已复制接入指令":"复制失败")
    }
    var reasoningEffort:String {
        guard let selected,!selected.effortOptions.isEmpty else{return "auto"}
        return selected.reasoningPolicy(preferences).choice
    }
    private var lastEffortChange=ContinuousClock.now
    func setReasoningEffort(_ level:String,for model:LocalModel,sentAt:ContinuousClock.Instant?=nil) {
        guard let current=selected,current.id==model.id,current.usageID==model.usageID,!current.effortOptions.isEmpty,
              level=="auto" || current.effortOptions.contains(level) else{return}
        if let sentAt {
            guard phase == .ready,!sleeping,level != "auto",sentAt>lastEffortChange else{return}
        }else if !selectable {return}
        // A delayed response must not undo a newer request or a manual slider change.
        lastEffortChange=sentAt ?? .now
        guard level=="auto" || level != preferences.string(forKey:current.effortKey) else{return}
        objectWillChange.send()
        if level=="auto" {preferences.removeObject(forKey:current.effortKey)}
        else {preferences.set(level,forKey:current.effortKey)}
    }
    func setIdleEnabled(_ enabled:Bool) {
        guard enabled != idleEnabled else{return}
        idleEnabled=enabled
        saveIdleSettings()
        if !enabled && sleeping && phase == .ready {_=beginWake()}
    }
    func setIdleMinutes(_ minutes:Int) {
        guard Self.idleChoices.contains(minutes),minutes != idleMinutes else{return}
        idleMinutes=minutes
        saveIdleSettings()
    }

    private func pin(_ value:Int?) {
        unifiedPort=value
        preferences.set(value,forKey:"unifiedPort")
    }
    private var previousOnePort:Int? {
        let saved=preferences.integer(forKey:"unifiedPort")
        return OpenCodeEndpoint.valid(saved) ? saved:nil
    }
    var localAPIURL:String {
        let target=unifiedAccess && phase == .off ? (unifiedPort ?? port):port
        return "http://127.0.0.1:\(target)/v1"
    }
    func setUnifiedAccess(_ enabled:Bool) {
        guard enabled != unifiedAccess || restoreOneOnStop else{return}
        if routingEnabled {localAPI.cancelRequests()}
        changeMode(enabled)
        if routingEnabled {refreshRouting()}
        else {localAPI.setUnifiedAccess(enabled);startSharingIfNeeded(currentShare)}
        changed?()
    }
    private func changeMode(_ enabled:Bool,automatic:Bool=false) {
        closeShare(currentShare)
        // Temporary use of another key cannot grant or revoke One's LAN access.
        if automatic && enabled && restoreOneOnStop {shareEnabled=preferences.bool(forKey:"oneShareEnabled")}
        unifiedAccess=enabled
        // A named request can borrow single-model mode without losing One on restart.
        restoreOneOnStop=automatic && !enabled
        if restoreOneOnStop {return}
        saveSharing()
        preferences.set(enabled,forKey:"glimmerOneEnabled")
        pin(enabled ? (listeningPort ?? (phase == .ready || phase == .loading ? port:previousOnePort)):nil)
        if phase == .off {port=portFor(selected)}
    }

    // The application's API outlives each individual engine. No process or
    // launch agent remains listening after the user quits Glimmer.
    func enableRouting() {
        routingEnabled=true
        refreshRouting()
    }
    func disableRouting() {
        routingEnabled=false
        cancelLaunchTask()
        cancelScan()
        checking?.cancel();checking=nil
        localAPI.stop()
        listeningPort=nil
        closeShares()
    }
    private func requestRouting(_ model:LocalModel,share:UUID?=nil)->LocalRouting {
        let ready=phase == .ready && !sleeping
        return LocalRouting(current:model,models:models,preferences:preferences,isReady:ready,
                            actualContext:ready ? actualContext:nil,lowMemory:{[readMemory] in readMemory() == .low},
                            speed:usage.performance.speed,prepare:{ [weak self] target,mayWake,one in
            try await self?.routeRequest(target,mayWake:mayWake,one:mayWake ? one:nil,share:share)
        },record:{ [weak self] count,model in
            Task { @MainActor in self?.usage.record(count,model:model,lan:share != nil) }
        })
    }
    private func refreshRouting() {
        guard routingEnabled else{return}
        guard let model=selected else {
            localAPI.stop()
            closeShares()
            listeningPort=nil
            return
        }
        let routing=requestRouting(model)
        if unifiedAccess,oneSharing.access != nil {
            oneSharing.server.updateRouting(requestRouting(model,share:oneSharing.id),unified:true)
        }else if !unifiedAccess,sharing.access != nil {
            sharing.server.updateRouting(routing,unified:false)
        }
        if let listeningPort {
            if port != listeningPort {port=listeningPort}
            localAPI.updateRouting(routing,unified:unifiedAccess)
        }else {
            do {
                let entries=clientEntries()
                let client=unifiedAccess ? oneClient(entries):OpenCodeEndpoint.match(entries,model,catalog:models)
                let target=try bindLocalAPI(model:model,client:client,routing:routing)
                listeningPort=target
                port=target
                if unifiedAccess {pin(target)}
                else {preferences.set(target,forKey:"enginePort")}
            }catch {
                showNotice("本地端口不可用 请释放后重试")
            }
        }
        startSharingIfNeeded(currentShare)
    }

    private func bindLocalAPI(model:LocalModel,client:OpenCodeEndpoint?,routing:LocalRouting?=nil)throws->Int {
        let reserved=phase == .off ? model.servicePort:upstream
        let locked=unifiedPort != nil || (client?.dedicated==false && client?.port==port && port != reserved)
        return try freePort(port,locked:locked,excluding:reserved) { [self] address in
            try localAPI.startLocal(port:address,backendPort:upstream,name:model.name,model:chatName,ollama:ollama,
                                    upstreamKey:upstreamKey,unified:unifiedAccess,scheduler:engineScheduler,engine:engineProvider(),
                                    image:ImageOptions(model,preferences:preferences),routing:routing,
                                    capabilities:model.capabilityLabels,
                                    onDevices:{ [weak self] activity in
                DispatchQueue.main.async {
                    guard let self,self.localActivity != activity,self.localAPI.activity==activity else{return}
                    self.localActivity=activity
                }
            }) { [weak self] count in
                Task { @MainActor in self?.usage.record(count,model:model) }
            }
        }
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
        ImageStore.removeAbandonedSessions(in:chatSession.deletingLastPathComponent())
        ImageStore.removeAbandonedWork(in:imageHistoryRoot)
        let saved=autoConnect && !startNow ? preferences.string(forKey:"autoConnectModel"):nil
        // Bind the listener and sharing policy to the intended startup model from the first frame.
        restoreSelection(preferred:saved)
        let requested=startNow || saved != nil
        if !hasCatalog {scan(observeRunning:!requested)}
        else if !requested {checkRunning()}
        guard requested else{return}
        let initialScan=scanTask
        launchTask=Task { [weak self] in
            await initialScan?.value
            guard !Task.isCancelled,let self else{return}
            self.launchTask=nil
            guard self.hasCatalog,self.phase == .off,!self.generating else{return}
            if startNow {self.start();return}
            // A scan can replace a saved service with its verified file or vice versa.
            guard self.autoConnect,let wanted=self.preferences.string(forKey:"autoConnectModel") else{return}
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

    private func shareProblem(_ share:ShareSession,_ message:String) {
        let old=share.error
        if old != message {share.error=message}
        if !message.isEmpty {showNotice(message)}
        else if !old.isEmpty && notice?.message==old {notice=nil}
    }

    // Retire the old authorization whenever the selected model or mode changes.
    private func closeShares(){
        closeShare(sharing)
        closeShare(oneSharing)
    }

    private func closeShare(_ share:ShareSession){
        share.id=UUID()
        share.restoring=false
        share.needsAuthorization=false
        share.requested=false
        let server=share.server
        if phase == .ready && (server.lastActivity != nil || server.hasRequests) {scheduleIdle()}
        server.stop()
        if share.activity.count()>0 {share.activity=DeviceActivity()}
        if share.access != nil {share.access=nil;changed?()}
        shareProblem(share,"")
    }

    private func saveSharing(){
        if unifiedAccess {preferences.set(shareEnabled,forKey:"oneShareEnabled")}
        else if let model=selected {preferences.set(shareEnabled,forKey:"share."+model.id)}
    }

    func setSharing(_ enabled:Bool,one:Bool=false){
        guard one==unifiedAccess,one || selected != nil else{return}
        shareEnabled=enabled
        if restoreOneOnStop && !enabled {preferences.set(false,forKey:"oneShareEnabled")}
        saveSharing()
        if enabled {startSharingIfNeeded(currentShare)} else {closeShare(currentShare)}
    }

    func authorizeSharing(one:Bool=false) {
        let share=one ? oneSharing:sharing
        guard share.needsAuthorization, !share.requested else {return}
        startSharingIfNeeded(share,authorize:true)
    }

    private var shareHost:LANHost? {
        #if DEBUG
        return testingHost
        #else
        return LANHost.current()
        #endif
    }

    func shareURL(one:Bool)->String? {
        let share=one ? oneSharing:sharing
        if let active=share.access {return active.url}
        guard let host=shareHost else{return nil}
        let saved=preferences.integer(forKey:share.portKey)
        let other=preferences.integer(forKey:(one ? sharing:oneSharing).portKey)
        let port=(host.firstPort...11524).contains(saved) && saved != other ? saved:host.suggestedPort(one:one,excluding:other)
        return "http://\(host.ip):\(port)/v1"
    }

    var sharedModelID:String? {access?.model ?? selected?.name}

    private func startSharingIfNeeded(_ share:ShareSession,authorize:Bool=false){
        guard share===currentShare,(phase == .ready || routingEnabled),shareEnabled,share.access == nil,
              !chatName.isEmpty,!share.requested,authorize || !share.needsAuthorization else{return}
        share.requested=true
        guard !share.resetting else{return}
        shareProblem(share,"")
        guard let host=shareHost else {
            share.requested=false
            shareProblem(share,"未找到局域网地址，请先连接 Wi-Fi 或以太网。")
            return
        }
        let id=UUID()
        share.id=id
        Task { [self,share] in
            do {
                guard id==share.id else{return}
                let verifier=try await share.keys.verifier(allowCreation:!preferences.bool(forKey:share.keyFlag),authorize:authorize)
                guard id==share.id,share===currentShare,(phase == .ready || routingEnabled),shareEnabled,!share.resetting else{return}
                share.requested=false
                share.needsAuthorization = verifier == nil
                guard let verifier,let model=selected else{return}
                preferences.set(true,forKey:share.keyFlag)
                let name=share.one ? LANAccess.alias:model.name
                // Older Studio and MLX clients may still send the former public ID.
                let legacy = !share.one && (model.backend == .studio || (model.backend == .mlx && !borrowed && !chatName.hasPrefix("/")))
                let other=share.one ? sharing:oneSharing
                let saved=preferences.integer(forKey:share.portKey)
                let reserved=preferences.integer(forKey:other.portKey)
                let skip=reserved != 0 ? reserved:host.suggestedPort(one:other.one,excluding:saved)
                let active=try share.server.start(host:host,backendPort:upstream,model:name,verifier:verifier,
                    upstreamModel:chatName,legacyID:legacy ? chatName:nil,preferredPort:saved,excluding:skip,one:share.one,scheduler:engineScheduler,
                    upstreamKey:upstreamKey,engine:engineProvider(share:id),image:ImageOptions(model,preferences:preferences),
                    routing:share.one && routingEnabled ? requestRouting(model,share:id):nil,
                    capabilities:model.capabilityLabels,reasoningLevels:model.intensityLevels,
                    onDevices:{ [weak share] activity in
                        DispatchQueue.main.async {
                            guard let share,share.id==id,share.activity != activity,share.server.activity==activity else{return}
                            share.activity=activity
                        }
                    },onUsage:{ [weak self] count in
                        Task { @MainActor in self?.usage.record(count,model:model,lan:true) }
                    }){ [weak self,weak share] in
                        Task { @MainActor in
                            guard let self,let share,share.id==id else{return}
                            self.closeShare(share)
                            self.shareProblem(share,"网络地址已改变，请确认网络后关闭再打开共享。")
                        }
                    }
                share.access=active
                if let bound=URL(string:active.url)?.port {
                    preferences.set(bound,forKey:share.portKey)
                    if saved==0 && bound != host.suggestedPort(one:share.one,excluding:skip) {
                        showNotice(share.one ? "Glimmer One 端口已变更 请重新复制地址":"共享端口已变更 请重新复制地址")
                    }
                }
                changed?()
            }catch{
                if id==share.id {share.requested=false;shareProblem(share,error.localizedDescription)}
            }
        }
    }

    func shareKeyForCopy(one:Bool=false) async -> String? {
        let share=one ? oneSharing:sharing
        guard !share.resetting else{return nil}
        let id=share.id,revision=share.keyRevision
        do {
            let verifier:LANVerifier
            if let active=share.access {verifier=active.verifier}
            else {
                // A copy before the first launch may create a key, never a listener.
                guard let stored=try await share.keys.verifier(allowCreation:!preferences.bool(forKey:share.keyFlag),authorize:true)
                else{return nil}
                preferences.set(true,forKey:share.keyFlag)
                verifier=stored
            }
            let key=try await share.keys.keyForCopy(verifier)
            guard !Task.isCancelled,id==share.id,revision==share.keyRevision,!share.resetting,
                  share.access==nil || share.access?.verifier==verifier else{return nil}
            if share.needsAuthorization {authorizeSharing(one:one)}
            else if share.access != nil || !shareEnabled {shareProblem(share,"")}
            return key
        } catch {
            if id==share.id {shareProblem(share,error.localizedDescription)}
            return nil
        }
    }

    func resetShareKey(one:Bool=false){
        let share=one ? oneSharing:sharing
        guard share===currentShare,!share.resetting else{return}
        share.resetting=true
        if share.access == nil {share.id=UUID()}
        Task {
            do {
                let verifier=try await share.keys.reset()
                preferences.set(true,forKey:share.keyFlag)
                if let active=share.access {
                    share.server.replaceKey(verifier)
                    if share.activity.count()>0 {share.activity=DeviceActivity()}
                    share.access=LANAccess(url:active.url,verifier:verifier,model:active.model)
                }
                share.keyRevision+=1
                share.resetting=false
                guard share===currentShare else{return}
                if share.requested || share.needsAuthorization {
                    share.requested=false
                    share.needsAuthorization=false
                    startSharingIfNeeded(share)
                }
                else if share.access != nil || !shareEnabled {shareProblem(share,"")}
                else if phase == .ready {shareProblem(share,"密钥已重置，请确认网络后关闭再打开共享。")}
            }catch{
                share.requested=false
                share.restoring=false
                share.resetting=false
                if share===currentShare {shareProblem(share,error.localizedDescription)}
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
    @Published var imageSize=ImageOptions.preferredSize(nil,h3:false) {didSet {updateMediaOptions()}}
    @Published private(set) var videoSeconds=3 {didSet {updateMediaOptions()}}
    func setVideoSeconds(_ value:Int) {
        guard selected?.isVideo==true,(1...5).contains(value) else{return}
        videoSeconds=value
    }
    private func updateMediaOptions() {
        guard !restoringImageOptions,let model=selected,model.isImage else{return}
        saveImageOptions()
        if let options=ImageOptions(model,preferences:preferences) {
            currentShare.server.updateImage(options)
            localAPI.updateImage(options)
        }
    }
    @Published var imageSteps=8 {didSet {saveImageOptions()}}
    @Published var imageStrength=0.7 {didSet {saveImageOptions()}}
    static let chatLimit=100
    @Published var imageInputs=[Data]()
    private var residualImages=false
    var hasChatContent:Bool {
        !turns.isEmpty || !draft.isEmpty || !imageInputs.isEmpty || (selected?.isImage==true && residualImages)
    }
    private(set) var chatRevision=0
    #if DEBUG
    var imageHistoryRoot=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    #else
    let imageHistoryRoot=home.appendingPathComponent("Library/Application Support/Glimmer/Images")
    #endif
    private(set) lazy var chatSession:URL = {
        #if DEBUG
        let parent=imageHistoryRoot.appendingPathComponent("Sessions")
        #else
        let parent=fm.temporaryDirectory.appendingPathComponent("local.mooebing.glimmer.images")
        #endif
        return parent.appendingPathComponent("\(getpid())-\(UUID().uuidString)",isDirectory:true)
    }()
    func imageStore(_ model:LocalModel)->ImageStore {
        ImageStore(root:imageHistoryRoot,session:chatSession,model:model)
    }
    func cleanChatSession() {
        if fm.fileExists(atPath:chatSession.path) {try? fm.removeItem(at:chatSession)}
    }
    private var restoringImageOptions=false
    private func saveImageOptions(){
        guard !restoringImageOptions,let model=selected,model.isImage else{return}
        var values:Object=["version":2,"size":imageSize]
        if model.isVideo {values["seconds"]=videoSeconds}
        else {values["steps"]=imageSteps;values["strength"]=imageStrength}
        preferences.set(values,forKey:"imageOptions."+model.usageID)
    }
    private func restoreImages(_ model:LocalModel) {
        let saved=preferences.dictionary(forKey:"imageOptions."+model.usageID)
        var steps=saved?["steps"] as? Int ?? 0
        let strength=saved?["strength"] as? Double ?? 0
        // Migrate only the old Qwen 2.1 Turbo preset. Later manual choices, including 20, must stick.
        let pipeline=model.imagePipeline ?? ImageCatalog.mfluxKind(model.name)
        let turbo=pipeline=="qwen21-turbo" || (pipeline=="QwenImage21Pipeline" && model.name.lowercased().contains("turbo"))
        let migrate=turbo && saved?["version"]==nil && steps==20
        if migrate {steps=model.defaultImageSteps}
        restoringImageOptions=true
        if let options=ImageOptions(model,preferences:preferences) {
            imageSize=options.defaultSize
            videoSeconds=options.seconds
        }
        imageSteps=(!model.isH3Image && (1...80).contains(steps)) ? steps:model.defaultImageSteps
        imageStrength=(0.1...1).contains(strength) ? strength:0.7
        restoringImageOptions=false
        if migrate {saveImageOptions()}
        residualImages=turns.isEmpty && imageStore(model).hasResidualFiles
    }
    func clearChat() {
        guard !generating else{return}
        if let model=selected,model.isImage {
            do {try imageStore(model).clear(workerRunning:process?.isRunning==true)}
            catch {showNotice(model.isVideo ? "视频记录未能清空 请检查文件权限":"图片记录未能清空 请检查文件权限");return}
        }
        if let id=displayedChatID {
            histories[id]=nil
            drafts[id]=nil
            imageDrafts[id]=nil
        }
        chatRevision+=1
        residualImages=false
        reply=nil
        draft=""
        turns=[]
        imageInputs=[]
    }
    @Published var generating = false
    @Published var context = 32.0
    var contextTokens:Int {Int(context*1024)}
    var managedContext:Bool {
        borrowed || controlledService != nil || (actualContext.map{$0 != contextTokens} ??
            (selected?.backend == .mlx || selected?.backend == .basalt || selected?.backend == .compatible))
    }
    @Published var models=[LocalModel]() {
        didSet {
            pickerIndex.prepare(models)
            if listeningPort != nil {refreshRouting()}
        }
    }
    private let pickerIndex=ModelPickerIndex()
    func modelList(_ query:String)->[ModelListItem] {
        pickerIndex.matches(query,selectedID:selected?.id)
    }
    @Published var selected:LocalModel?
    @Published var browsing=false
    @Published var choosingContext=false
    // An unchanged catalog should only invalidate the controls that depend on the scan.
    final class ScanProgress:ObservableObject {
        @Published fileprivate(set) var active=false
    }
    let scanProgress=ScanProgress()
    private(set) var scanning:Bool {
        get {scanProgress.active}
        set {if newValue != scanning {scanProgress.active=newValue}}
    }
    private var scanID=UUID()
    private var scanTask:Task<Void,Never>?
    var canRefreshModels:Bool {
        phase == .ready ? !waking && pending==nil : phase == .off && !generating
    }
    private func cancelScan(){
        guard scanning else{return}
        scanTask?.cancel();scanTask=nil
        scanID=UUID();scanning=false
    }
    private lazy var library=ModelLibrary(preferences)
    var hasCatalog:Bool {library.hasCatalog}
    static let catalogVersion=ModelLibrary.version
    func restoreSelection(preferred:String?=nil){
        guard let saved=library.restore(preferred:preferred) else{return}
        models=saved.models
        apply(saved.selected)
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
    private func oneClient(_ entries:[OpenCodeEndpoint])->OpenCodeEndpoint? {
        OpenCodeEndpoint.one(entries,catalog:models)
    }
    private func portFor(_ model:LocalModel?,entries:[OpenCodeEndpoint]?=nil)->Int {
        if let listeningPort {return listeningPort}
        if let unifiedPort {return unifiedPort}
        if unifiedAccess {return oneClient(entries ?? clientEntries())?.port ?? enginePort ?? 11434}
        guard let model else{return enginePort ?? 11434}
        let client=OpenCodeEndpoint.match(entries ?? clientEntries(),model,catalog:models)
        if client?.port==model.servicePort,model.servicePort != nil {return enginePort ?? 11434}
        return client?.port ?? managedPort(model) ?? 11434
    }
    private func servicePort(_ model:LocalModel)->Int {
        if let saved=model.servicePort,OpenCodeEndpoint.valid(saved){return saved}
        return model.backend == .studio ? 1234:11434
    }
    var probes:ServiceCatalog {
        ServiceCatalog(session:session,listeningPort:listeningPort,home:portHome,env:portEnvironment,routes:apiRoutes)
    }
    private enum Target {
        case service(Int,context:Int?=nil,instance:String?=nil,studio:Object?=nil)
        case local(LocalModel,URL?=nil,StrataProfile?=nil,ImageRuntime?=nil)
    }
    private var checking:Task<Void,Never>?

    private func connectRunning(_ choices:[ServiceCatalog.RunningAPI],only:String?=nil) {
        guard phase == .off,!generating,!Task.isCancelled else{return}
        let matches=choices.filter{only==nil || $0.model.id==only}
        var catalog=models
        for candidate in matches where candidate.model.backend == .compatible {
            let item=candidate.model
            if let i=catalog.firstIndex(where:{$0.id==item.id}) {catalog[i]=item}
            else {catalog.append(item)}
        }
        if models != catalog {models=catalog;library.save(models)}
        guard matches.count==1,let match=matches.first else{return}
        if selected != match.model {apply(match.model)}
        start(entries:nil,headers:nil,existing:match.service)
    }
    // Cached launches and picker clicks probe only recognized listeners, never the file system catalog.
    private func checkRunning(only model:LocalModel?=nil) {
        let requested=model.flatMap{$0.apiEngine ?? APIEngine(rawValue:$0.backend.rawValue)}
        let manual=model?.backend == .compatible && requested==nil ? model?.servicePort:nil
        let files=Set((model.map{[$0]} ?? models).map(\.backend))
        let pinned=Set(preferences.array(forKey:"apiPorts") as? [Int] ?? [])
        guard model==nil || manual != nil || requested.map(ServiceCatalog.observedEngines.contains)==true ||
              files.contains(.gguf) || files.contains(.mlx) || files.contains(.mistralrs) else{return}
        let previous=model?.id ?? selected?.id
        launchTask=Task {
            let engines=await Task.detached{LocalPorts.listeners().engines}.value
            guard !Task.isCancelled else{return}
            let ports=engines.compactMap { port,engine -> Int? in
                if ServiceCatalog.observedEngines.contains(engine) {
                    return (requested==nil || requested==engine) && (manual==nil || manual==port) ? port:nil
                }
                return !pinned.contains(port) && engine.fileBackend.map(files.contains)==true ? port:nil
            }
            guard !ports.isEmpty,ports.count<=12 else{return}
            let list=await probes.list(.compatible,ports,engines:engines)
            guard !Task.isCancelled else{return}
            let live=Catalog.serviceModels(.compatible,list.listing,previous:models,engines:engines)
            let matches=await fileMatches(models,live,rows:list.rows)
            guard !Task.isCancelled,selected?.id==previous else{return}
            let choices=ServiceCatalog.runningAPIs(models,listing:list.listing,engines:engines,matches:matches,parsed:live)
            connectRunning(choices,only:model?.id)
        }
    }
    private func verifiedService(_ existing:LocalModel,for model:LocalModel)async throws->Target {
        // Disk inventory can outlast a server restart. Recheck before even a one-token warmup.
        let engines=await Task.detached{LocalPorts.listeners().engines}.value
        try Task.checkCancellation()
        guard let port=existing.servicePort,let engine=existing.apiEngine,engines[port]==engine else{
            throw Issue("原模型服务已停止 请刷新列表")
        }
        let list=await probes.list(.compatible,[port],engines:engines)
        try Task.checkCancellation()
        let services=Catalog.serviceModels(.compatible,list.listing,previous:models,engines:engines)
        let matches=await fileMatches(models,services,rows:list.rows)
        let live=ServiceCatalog.runningAPIs(models,listing:list.listing,engines:engines,matches:matches,parsed:services)
        guard let active=live.first(where:{$0.model.id==model.id && $0.service.name==existing.name && $0.service.apiOwner==existing.apiOwner}) else{
            throw Issue("模型运行状态已变化 请刷新列表")
        }
        return .service(port,context:active.service.serviceContext,instance:engine.fileBackend==model.backend ? existing.name:nil)
    }

    private func resolveStrata(_ model:LocalModel)async throws->Target {
        // Re-read just this installation. Never launch from paths or arguments in the cache.
        let profile=await Task.detached { [portEnvironment,portHome] in
            StrataProfile.catalog(environment:portEnvironment,userHome:portHome,target:model.path,backend:model.backend)[model.path] ?? nil
        }.value
        try Task.checkCancellation()
        guard let profile,profile.name==model.name,profile.file==model.path else{
            throw Issue("\(model.backend.rawValue) 配置或配套文件已变更 请刷新模型列表",allowsFallback:false)
        }
        let found=await Task.detached{LocalPorts.listeners()}.value
        try Task.checkCancellation()
        let pinned=Set(preferences.array(forKey:"apiPorts") as? [Int] ?? [])
        let ports=found.engines.compactMap { key,engine in
            engine.rawValue == model.backend.rawValue && !pinned.contains(key) && (process==nil || key != upstream) ? key:nil
        }.sorted()
        guard ports.count<=12 else{throw Issue("\(model.backend.rawValue) 服务较多 请按端口接入本机",allowsFallback:false)}
        let result=await probes.list(.compatible,ports,engines:found.engines)
        let listing=result.listing
        try Task.checkCancellation()
        let live=Catalog.serviceModels(.compatible,listing,engines:found.engines)
        let matches=live.filter{$0.name==model.name}
        if !matches.isEmpty {
            guard matches.count==1,let port=matches[0].servicePort,
                  models.filter({$0.backend == model.backend && $0.name==model.name}).count<=1 else {
                throw Issue("多个同名 \(model.backend.rawValue) 模型 请选择对应端口",allowsFallback:false)
            }
            return .service(port,context:matches[0].maxContext)
        }
        if let port=profile.port,ports.contains(port),!live.contains(where:{$0.servicePort==port}),
           model.backend == .strata || !result.denied.contains(port) {
            throw Issue("无法确认 \(model.backend.rawValue) 服务 请检查访问权限",allowsFallback:false)
        }
        var fresh=Catalog.strataModel(profile)
        fresh.diskUsageID=model.diskUsageID
        return .local(fresh,nil,profile)
    }

    private func llamaProperties(_ port:Int,inferSSD:Bool=false,entries:[OpenCodeEndpoint]?=nil)async->(path:String?,context:Int?) {
        var key:String?
        if inferSSD {
            let engines=await Task.detached{LocalPorts.listeners().engines}.value
            guard engines[port] == .inferSSD else{return (nil,nil)}
            key=await probes.serviceKey(port,engines:engines,entries:entries)
        }
        let result=try? await response("/props",nil,at:"http://127.0.0.1:\(port)",timeout:1.5,key:key)
        let props=result?.0==200 ? result?.1:nil
        let settings=props?["default_generation_settings"] as? Object
        return (props?["model_path"] as? String,Catalog.tokenLimit([settings?["n_ctx"]]))
    }
    private nonisolated func fileMatches(_ files:[LocalModel],_ services:[LocalModel],rows:[Object],
                                         entries:[OpenCodeEndpoint]?=nil)async->[String:[LocalModel]] {
        let kinds=Set(files.map(\.backend))
        let candidates=services.filter{$0.apiEngine?.fileBackend.map(kinds.contains)==true}
        guard !candidates.isEmpty else{return [:]}
        let groups=Dictionary(grouping:rows,by:{$0["servicePort"] as? Int})
        let properties=await withTaskGroup(of:(Int,(path:String?,context:Int?)).self) { group in
            for service in candidates {
                // Global /props cannot identify an individual file behind a router.
                guard let p=service.servicePort,groups[p]?.count==1,let info=groups[p]?.first,info["alias_of"]==nil,
                      info["is_loaded"] as? Bool != false,info["is_ready"] as? Bool != false else{continue}
                if service.apiEngine?.fileBackend == .mlx || service.apiEngine == .mistralrs {
                    group.addTask {(p,(nil,nil))}
                }else {
                    group.addTask {(p,await self.llamaProperties(p,inferSSD:service.apiEngine == .inferSSD,entries:entries))}
                }
            }
            var found=[Int:(path:String?,context:Int?)]()
            for await (p,props) in group {found[p]=props}
            return found
        }
        return Catalog.fileServiceMatches(files,candidates,properties:properties)
    }
    // The listener can appear after the last scan. Verify its current file before starting a second worker.
    private func runningFile(_ model:LocalModel)async throws->Target? {
        let found=await Task.detached{LocalPorts.listeners()}.value
        try Task.checkCancellation()
        let pinned=Set(preferences.array(forKey:"apiPorts") as? [Int] ?? [])
        let ports=found.engines.compactMap { p,engine in
            engine.fileBackend==model.backend && !pinned.contains(p) && (process==nil || p != upstream) ? p:nil
        }.sorted()
        guard !ports.isEmpty else{return nil}
        guard ports.count<=12 else{throw Issue("本机服务较多 请按端口选择模型",allowsFallback:false)}
        let list=await probes.list(.compatible,ports,engines:found.engines)
        try Task.checkCancellation()
        let rows=Catalog.serviceModels(.compatible,list.listing,engines:found.engines)
        let files=models.filter{$0.backend==model.backend && $0.id != model.id}+[model]
        let matches=await fileMatches(files,rows,rows:list.rows)[model.id] ?? []
        try Task.checkCancellation()
        guard matches.count<=1 else{throw Issue("多个服务正在使用同一模型 请选择对应端口",allowsFallback:false)}
        guard let row=matches.first,let p=row.servicePort else{return nil}
        return .service(p,context:row.serviceContext,instance:row.name)
    }

    private var imageScript:URL {
        #if DEBUG
        if Bundle.main.bundleURL.pathExtension != "app" {return URL(fileURLWithPath:"Resources/ImageEngine.py").absoluteURL}
        #endif
        return Bundle.main.resourceURL!.appendingPathComponent("ImageEngine.py")
    }

    // A switch must not stop the current model just to discover the destination is missing.
    private func resolve(_ model:LocalModel,_ entries:[OpenCodeEndpoint]?=nil,headers:Catalog.SwitchHeaders?=nil)async throws->Target {
        let kind=model.backend
        if model.isImage {
            // A scan only reads package files. Import the selected pipeline before taking down a running model.
            let check=Task.detached { [portEnvironment,portHome,imageScript] in
                let deadline=DispatchTime.now()+30
                return ImageCatalog.inspect(URL(fileURLWithPath:model.path),env:portEnvironment,user:portHome,headers:headers) { python,type in
                    let output=LocalPorts.output(python.path,["-I","-B",imageScript.path,"--probe",type],
                        deadline:min(deadline,.now()+20),limit:65536,environment:ProcessInfo.processInfo.environment)
                    return output.split(separator:"\n").last=="GLIMMER_PIPELINE_OK"
                }
            }
            let candidate=await withTaskCancellationHandler {await check.value} onCancel:{check.cancel()}
            try Task.checkCancellation()
            guard let (fresh,runtime)=candidate,fresh.id==model.id,fresh.isVideo==model.isVideo,
                  model.videoSizes==nil || model.videoSizes==fresh.videoSizes,regularSize(imageScript) != nil else{
                throw Issue(model.isVideo ? "视频模型或运行环境不可用 请刷新模型列表":"图片模型或运行环境不可用 请刷新模型列表")
            }
            return .local(fresh,nil,nil,runtime)
        }
        if model.strataFamily {return try await resolveStrata(model)}
        if kind == .inferSSD {
            let (fresh,runtime)=try await Task.detached { [portEnvironment,portHome] in
                try InferSSD.resolve(model,portEnvironment,portHome,headers:headers)
            }.value
            if let existing=try await runningFile(fresh) {return existing}
            return .local(fresh,runtime)
        }
        if model.appleCLI {
            let (fresh,runtime)=try await Task.detached { [portEnvironment,portHome] in
                try AppleCLI.resolve(model,portEnvironment,portHome)
            }.value
            return .local(fresh,runtime)
        }
        if kind == .mlx || kind == .mistralrs {
            // A missing local snapshot must fail before probing every Python listener.
            let present=await Task.detached {
                guard model.path.hasPrefix("/"),!model.path.contains("\0") else{return false}
                let file=URL(fileURLWithPath:model.path,isDirectory:true).appendingPathComponent("config.json")
                return (regularSize(file) ?? 0)>0 && Catalog.localItem(file.resolvingSymlinksInPath())
            }.value
            try Task.checkCancellation()
            guard present else{throw Issue("模型配置缺失 请刷新列表")}
            if let existing=try await runningFile(model) {return existing}
        }
        if kind == .mistralrs {
            let (fresh,cli)=try await Task.detached { [portEnvironment,portHome] in
                guard let cli=AppleCLI.executable(.mistralrs,portEnvironment,portHome)
                else{throw Issue("未找到 mistral.rs 请检查本机引擎")}
                guard let fresh=Catalog.inspectedSnapshot(URL(fileURLWithPath:model.path),mistral:cli,headers:headers)?.mistral,
                      fresh.id==model.id,fresh.size==model.size
                else{throw Issue("Mistral 模型文件已变化 请刷新列表",allowsFallback:false)}
                let help=LocalPorts.output(cli.path,["serve","--help"],deadline:.now()+4,limit:262144,
                                           environment:AppleCLI.mistralEnvironment(ProcessInfo.processInfo.environment))
                let flags=Set(help.split(whereSeparator:{$0.isWhitespace || $0=="," || $0=="="}).map(String.init))
                guard flags.isSuperset(of:["--model-id","--format","--host","--port","--no-ui","--max-model-len","--max-seqs","--token-source"])
                else{throw Issue("请更新 mistral.rs 命令行引擎")}
                return (fresh,cli)
            }.value
            return .local(fresh,cli)
        }
        if kind == .mlx {
            let runtime=try await Task.detached { [mlxEnvironment,portEnvironment,portHome] in
                try MLXRuntime.resolve(model,preferredEnvironment:mlxEnvironment,
                                       environment:portEnvironment,userHome:portHome,headers:headers)
            }.value
            return .local(model,runtime)
        }
        if kind == .gguf {
            let fresh=try await Task.detached{try Catalog.checkedGGUF(model,headers:headers).map(Catalog.Projectors().paired)}.value
            guard let fresh else {throw Issue("GGUF 文件异常，请刷新模型列表。",allowsFallback:false)}
            if let existing=try await runningFile(fresh) {return existing}
            return .local(fresh,try engine(.gguf))
        }
        let disk=kind == .ollama
        let backend:Backend=disk ? .external:kind
        var studioItem:Object?
        func matches(_ ports:[Int])async throws->[LocalModel] {
            // Never borrow the public entry point or a process we are about to stop.
            let candidates=ports.filter { phase != .ready || ($0 != port && (process==nil || $0 != upstream)) }
            let list=await probes.list(backend,candidates)
            try Task.checkCancellation()
            let engines=model.apiEngine.map{engine in Dictionary(uniqueKeysWithValues:candidates.map{($0,engine)})} ?? [:]
            var live=Catalog.serviceModels(backend,list.listing,engines:engines).filter{
                $0.name==model.name && (model.size==0 || model.size==$0.size) &&
                    (model.apiOwner==nil || model.apiOwner==$0.apiOwner) &&
                    (model.manifestDigest==nil || model.manifestDigest==$0.manifestDigest)
            }
            if kind == .studio,let port=live.first?.servicePort {
                studioItem=list.rows.first{($0["servicePort"] as? Int)==port && ($0["key"] as? String)==model.name && ($0["type"] as? String)=="llm"}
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
            if kind == .compatible && !OpenCodeEndpoint.valid(model.servicePort ?? 0) {throw Issue("请刷新本机 API 列表。",allowsFallback:false)}
            let saved=servicePort(model)
            if let engine=model.apiEngine,kind == .compatible {
                let found=await Task.detached{LocalPorts.listeners()}.value
                try Task.checkCancellation()
                if found.engines[saved]==engine,let active=try await matches([saved]).first {return .service(saved,context:active.serviceContext)}
                if model.separateService != true {
                    let ports=Set((found.byKind[kind] ?? []).filter{$0 != saved && found.engines[$0]==engine})
                    let live=try await matches(Array(ports.sorted().prefix(12)))
                    if live.count==1,let port=live[0].servicePort {return .service(port,context:live[0].serviceContext)}
                    if live.count>1 {throw Issue("有多个同名服务 请刷新后按端口选择模型",allowsFallback:false)}
                }
                throw Issue("未找到原模型服务 请刷新模型列表")
            }
            if let active=try await matches([saved]).first {return .service(saved,context:active.serviceContext,studio:studioItem)}
            if kind == .compatible {throw Issue("未找到此模型，请检查本机 API 服务并刷新。")}
        }
        // Only read the local weights when starting a disk entry or considering fallback.
        let root=await Task.detached{model.verifiedRepository()}.value
        try Task.checkCancellation()
        if disk && model.manifestPath != nil && root==nil {
            throw Issue("模型清单或文件已变更，请刷新列表。",allowsFallback:false)
        }
        if model.separateService != true && (!disk || root != nil) {
            let found=await Task.detached{LocalPorts.listeners()}.value
            let ports=LocalPorts.candidates(backend,env:portEnvironment,entries:entries ?? clientEntries(),found:found.byKind)
                .filter{disk || $0 != servicePort(model)}
            let live=try await matches(ports)
            if live.count==1,let next=live.first?.servicePort {return .service(next,studio:studioItem)}
            if live.count>1 && !disk && root==nil {throw Issue("有多个同名服务，请刷新后按端口选择模型。",allowsFallback:false)}
        }
        if disk || root != nil {
            let runtime=try engine(.ollama)
            if disk {return .local(model,runtime)}
            if let root {return .local(LocalModel(backend:.ollama,name:model.name,path:root),runtime)}
        }
        throw Issue("未找到模型服务，请启动后刷新列表。")
    }
    @Published var borrowed=false
    private(set) var controlledService:LocalPorts.Control?
    private var exitWatch:DispatchSourceProcess?
    private var disconnectOnError=false
    @Published var actualContext:Int?
    @Published var folders=[String]()
    @Published private(set) var mlxEnvironment:String?
    var endpoint:String {"http://127.0.0.1:\(port)"}
    private let memoryEvents=DispatchSource.makeMemoryPressureSource(eventMask:[.normal,.warning,.critical],queue:.main)
    private let memoryMessage="系统可用内存不足 请先释放内存"
    private var memoryWarned=false
    private var memoryCheck:Task<Void,Never>?
    #if DEBUG
    var readMemory=MemoryCondition.current
    var memoryCheckDelay:Duration = .seconds(3)
    #else
    private let readMemory=MemoryCondition.current
    private let memoryCheckDelay:Duration = .seconds(3)
    #endif

    // Only resample during elevated pressure. Switching models does not start a new episode.
    func checkMemory(previousLow:Bool=false) {
        let state=readMemory()
        let active=phase == .starting || phase == .loading || (phase == .ready && (!sleeping || waking))
        if state == .normal {memoryWarned=false}
        if (!active || state == .normal),notice?.message==memoryMessage {notice=nil}
        if !active || state != .low {
            memoryCheck?.cancel()
            memoryCheck=nil
        }
        guard active,state != nil,state != .normal,!memoryWarned else{return}
        if state == .low,previousLow,notice==nil {
            memoryWarned=true
            showNotice(memoryMessage)
            return
        }
        guard memoryCheck==nil else{return}
        memoryCheck=Task { [weak self,memoryCheckDelay] in
            do {try await Task.sleep(for:memoryCheckDelay)} catch {return}
            guard let self,!Task.isCancelled else{return}
            self.memoryCheck=nil
            self.checkMemory(previousLow:state == .low)
        }
    }
    var base=Bundle.main.resourceURL!.appendingPathComponent("Engine")
    var changed:(()->Void)?
    private let worker=EngineProcess()
    var process:Process? {worker.process}
    private var upstreamKey:String?
    var work:Task<Void,Never>?
    var reply:Task<Void,Never>?
    var pending:(model:LocalModel,headers:Catalog.SwitchHeaders?)?
    var instance=""
    var loadedHere=false
    private var awaitingLoad=false
    var tag:String {selected?.name ?? ""}
    var ollama:Bool {selected?.backend == .ollama || selected?.backend == .external}
    var chatName:String {instance.isEmpty ? (selected?.backend == .mlx ? "default_model":tag) : instance}
    private var histories=[String:[[String:String]]]()
    private let serviceChats=ServiceChats()
    private var currentChatID:String?
    var displayedChatID:String? {
        guard let selected else{return nil}
        if selected.usesServiceChats,let currentChatID {return currentChatID}
        return selected.conversationID
    }
    private var drafts=[String:String]()
    private var imageDrafts=[String:[Data]]()
    var selectable:Bool { !generating && (phase == .ready || phase == .off) }
    let session:URLSession = {
        let cfg=URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary=[:];cfg.timeoutIntervalForRequest=EngineTimeout.control
        cfg.urlCache=nil
        return URLSession(configuration:cfg,delegate:LocalOnly(),delegateQueue:nil)
    }()
    func request(_ path:String,_ body:Object?=nil,at address:String?=nil) throws->URLRequest{
        var r=URLRequest(url:URL(string:(address ?? "http://127.0.0.1:\(upstream)")+path)!)
        if address==nil,let upstreamKey {r.setValue("Bearer "+upstreamKey,forHTTPHeaderField:"Authorization")}
        if let body{
            r.httpMethod="POST";r.setValue("application/json",forHTTPHeaderField:"Content-Type")
            r.httpBody=try JSONSerialization.data(withJSONObject:body,options:.withoutEscapingSlashes)
        }
        return r
    }
    func response(_ path:String,_ body:Object?,at address:String?,timeout:Double,key:String?=nil)async throws->(Int,Object){
        var r=try request(path,body,at:address);r.timeoutInterval=timeout
        if let key {r.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
        return try await localResponse(r,using:session)
    }
    func json(_ path:String,_ body:Object?=nil,at address:String?=nil,timeout:Double=EngineTimeout.control)async throws->Object{
        let (status,obj)=try await response(path,body,at:address,timeout:timeout)
        let issue=ChatStream.serviceError(obj)
        if status != 200 || issue != nil {
            throw Issue(issue?.message ?? "服务未响应，请检查模型状态。",allowsFallback:status==200 || status==500 || status==507)
        }
        return obj
    }
    func addService(_ port:Int)async->Bool {
        guard phase == .off,!scanning,OpenCodeEndpoint.valid(port),port != listeningPort else{return false}
        scanning=true
        let ticket=UUID()
        scanID=ticket
        defer {if ticket==scanID {scanning=false}}
        // A cached native service is not proof the port still belongs to it.
        let prior=models.filter{$0.servicePort==port && ($0.backend == .studio || $0.backend == .external)}
        if let kind=prior.first?.backend {
            let native=await probes.list(kind,[port],manual:true)
            guard ticket==scanID,phase == .off else{return false}
            if native.fallback.isEmpty {
                let live=Catalog.serviceModels(kind,native.listing)
                return live.count==prior.count && live.allSatisfy { model in
                    prior.contains{$0.backend==kind && $0.name==model.name && $0.size==model.size && $0.manifestDigest==model.manifestDigest}
                }
            }
        }
        let listing=await probes.list(.compatible,[port]).listing
        guard ticket==scanID,phase == .off else{return false}
        let found=Catalog.merge([],nil,nil,listing)
        guard !found.isEmpty else{return false}
        let saved=preferences.array(forKey:"apiPorts") as? [Int] ?? []
        preferences.set(Array(([port]+saved.filter{$0 != port}).prefix(12)),forKey:"apiPorts")
        let updated=models.filter{$0.servicePort != port}+found
        serviceChats.refresh(found)
        models=updated
        library.save(models)
        if let next=updated.first(where:{$0.id==selected?.id}) ?? found.first {apply(next)}
        return true
    }
    // Keep filesystem work, client configuration and catalog merging off the UI thread.
    nonisolated private func discover(_ paths:[String],folder:String?,previous:[LocalModel],appendOnly:Bool,excluding:Set<Int>)async
        -> (models:[LocalModel],entries:[OpenCodeEndpoint],hasFiles:Bool,missingStrata:Bool,aliases:[String:String],running:[ServiceCatalog.RunningAPI],studioRows:[Object],prepared:ModelLibrary.Snapshot?)? {
        let (base,env,user,preferred,saved,remembered)=await MainActor.run {
            (self.base,portEnvironment,portHome,mlxEnvironment,preferences.array(forKey:"apiPorts") as? [Int] ?? [],apiRoutes)
        }
        guard !Task.isCancelled else{return nil}
        async let disk=Catalog.inventory(folder.map{[$0]} ?? paths,defaults:folder==nil,environment:env,userHome:user,useIndex:user==home)
        let entries=appendOnly ? []:OpenCodeEndpoint.read(home:user,env:env)
        let routes=entries.compactMap{$0.originalAPI(remembered)}
        let found=folder==nil ? LocalPorts.listeners():LocalPorts()
        guard !Task.isCancelled else{return nil}
        func ports(_ kind:Backend)->[Int] {
            guard folder==nil else{return []}
            // An automatically discovered API port can now belong to another program.
            let cached=kind == .compatible ? saved:previous.filter{$0.backend==kind}.compactMap(\.servicePort)
            return LocalPorts.candidates(kind,env:env,entries:entries,found:found.byKind,cached:cached,routes:routes)
                .filter{!excluding.contains($0)}
        }
        let ollamaPorts=ports(.external),studioPorts=ports(.studio),apiPorts=ports(.compatible)
        async let lists=probes.scan(ollamaPorts,studioPorts,apiPorts,engines:found.engines,entries:entries)
        let inventory=await disk
        var files=inventory.models
        guard !Task.isCancelled else{return nil}
        if let folder,!appendOnly {
            let added=Set(files.map(\.id))
            files+=Catalog.excluding(folder,from:previous).filter{!added.contains($0.id)}
        }
        let types=Set(files.compactMap(\.mlxArchitecture))
        let engines=MLXRuntime.engines(for:types,preferredEnvironment:preferred,environment:env,userHome:user)
        for i in files.indices where files[i].backend == .mlx {
            guard let architecture=files[i].mlxArchitecture,let engine=engines[architecture] else{continue}
            if engine.lastPathComponent=="mlx_vlm.server" {
                files[i].engineLabel = .vlm
            } else {
                if files[i].engineLabel == .vlm {files[i].engineLabel=nil}
                files[i].capabilities?.removeAll{["视觉","音频","视频"].contains($0)}
            }
        }
        let ollama=EngineProcess.executable(.ollama,base:base,env:env,home:user)
        let gguf=EngineProcess.executable(.gguf,base:base,env:env,home:user)
        let (ollamaList,studioList,apiList)=await lists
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
        let matches=await fileMatches(updated,updated,rows:apiList["models"] as? [Object] ?? [],entries:entries)
        var aliases=[String:String]()
        for (id,services) in matches where services.count==1 &&
            (services[0].apiEngine == .inferSSD || services[0].apiEngine == .mistralrs) {aliases[services[0].id]=id}
        let visible=aliases.isEmpty ? updated:updated.filter{aliases[$0.id]==nil}
        // Only a matched Ollama manifest can follow a disk ↔ service change. Equal
        // titles, byte sizes or a pinned second server do not prove identity.
        let linked=Dictionary(grouping:visible.filter {
            ($0.backend == .external || $0.backend == .ollama) && $0.manifestDigest != nil && $0.separateService != true
        },by:\.conversationID)
        for old in previous where old.manifestDigest != nil && old.separateService != true {
            if let items=linked[old.conversationID],items.count==1,items[0].backend != old.backend {
                aliases[old.id]=items[0].id
            }
        }
        let running=ServiceCatalog.runningAPIs(visible,listing:apiList,engines:found.engines,matches:matches)
        // Encode changed full inventories on the discovery executor, before committing on MainActor.
        let prepared=appendOnly || visible==previous ? nil:ModelLibrary.Snapshot(visible)
        return (visible,entries,!files.isEmpty,inventory.missingStrata,aliases,running,studioList["models"] as? [Object] ?? [],prepared)
    }
    func scan(folder:String?=nil,observeRunning:Bool=true){
        guard !scanning,folder==nil ? canRefreshModels:selectable else{return}
        let live=phase == .ready,appendOnly=live && folder != nil
        // Do not rediscover the public relay or a private worker as a second model.
        var excluded=Set<Int>()
        if live {
            excluded.insert(port)
            if process != nil {excluded.insert(upstream)}
        }
        cancelLaunchTask()
        scanning=true
        let ticket=UUID()
        scanID=ticket
        let paths=folders,previous=models,initial=selected?.id,session=sessionID
        scanTask=Task{
            defer {if scanID==ticket {scanning=false;scanTask=nil}}
            guard let result=await discover(paths,folder:folder,previous:previous,appendOnly:appendOnly,excluding:excluded),
                  scanID==ticket,paths==folders,sessionID==session else{return}
            if appendOnly {
                // Keep the live model and its service identity, even if the folder also contains its weights.
                guard phase == .ready,selected?.id==initial else{return}
                let known=Set(models.map(\.id)),linked=Set(models.compactMap(\.diskUsageID))
                let additions=result.models.filter{!known.contains($0.id) && (linked.isEmpty || !linked.contains($0.usageID))}
                if !additions.isEmpty {
                    models+=additions
                    library.save(models)
                }else if result.models.isEmpty {
                    showNotice(result.missingStrata ? "请检查 Strata 运行环境和模型配套文件":"此目录没有可直接启动的模型")
                }
                return
            }
            var updated=result.models
            if live {
                guard phase == .ready,let current=selected,current.id==initial else{return}
                if let i=updated.firstIndex(where:{current.sameEndpoint(as:$0) || $0.id==current.id}) {
                    let fresh=await serviceDetails(updated[i],refresh:true)
                    let resident=await confirmedServiceRevision(current,fresh,studioRows:result.studioRows)
                    guard scanID==ticket,sessionID==session,phase == .ready,selected==current,paths==folders else{return}
                    updated[i]=current.refreshingDisplay(from:fresh,confirmedRevision:resident != nil)
                    if updated[i] != current {
                        if updated[i].maxContext != current.maxContext {restoreContext(updated[i])}
                        if let resident {
                            // A replacement loaded by another client must not be unloaded by Glimmer.
                            loadedHere=false
                            borrowed=true
                            readySince=nil
                            actualContext=Catalog.tokenLimit([resident["context_length"]])
                            scheduleIdle()
                        }else if !sleeping,current.backend == .compatible,
                           updated[i].serviceContext != current.serviceContext || updated[i].manifestDigest != current.manifestDigest || updated[i].size != current.size {
                            actualContext=updated[i].serviceContext
                        }
                        switchConversation(to:updated[i])
                        selected=updated[i]
                        library.remember(updated[i])
                    }
                }else {
                    // Discovery can link a disk model to its service, or miss a temporarily
                    // unavailable file. Keep the running identity until the session ends.
                    updated.removeAll{$0.id==result.aliases[current.id] || $0.diskUsageID==current.usageID || current.diskUsageID==$0.usageID}
                    let position=models.firstIndex{$0.id==current.id} ?? 0
                    updated.insert(current,at:min(position,updated.count))
                }
                let changedList=models != updated
                if changedList {serviceChats.refresh(updated);models=updated}
                if changedList || !hasCatalog {library.save(models,prepared:result.prepared,fullScan:true)}
                return
            }
            var chosen=library.selectionIndex(in:updated,aliases:result.aliases,selected:selected)
            // A click during /api/show may select a disk entry now represented by a service.
            while folder==nil,let index=chosen {
                let before=selected?.id
                updated[index]=await serviceDetails(updated[index],refresh:true)
                guard scanID==ticket else{return}
                if selected?.id==before {break}
                chosen=library.selectionIndex(in:updated,aliases:result.aliases,selected:selected)
            }
            guard phase == .off,paths==folders else{return}
            if let saved=preferences.string(forKey:"autoConnectModel"),let replacement=result.aliases[saved],
               previous.contains(where:{$0.id==saved}) {
                preferences.set(replacement,forKey:"autoConnectModel")
            }
            let changedList=models != updated
            if changedList {serviceChats.refresh(updated);models=updated}
            if changedList || !hasCatalog {library.save(models,prepared:result.prepared,fullScan:folder==nil)}
            let picked=selected?.id != initial
            let next=chosen.map{updated[$0]}
            if selected != next {apply(next,entries:result.entries)}
            else {
                let target=portFor(next,entries:result.entries)
                if port != target {port=target}
                refreshRouting()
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
            if observeRunning && folder==nil {connectRunning(result.running,only:picked ? selected?.id:nil)}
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
    @discardableResult func manageFolder(_ remove:String?=nil)->Bool {
        guard !scanning,selectable else{return false}
        if let remove {
            guard phase == .off,folders.contains(remove) else{return false}
            folders.removeAll{$0==remove}
            models=Catalog.excluding(remove,from:models,keeping:folders)
            let next=models.first{$0.id==selected?.id} ?? models.first
            if selected != next {apply(next)}
            library.save(models)
        }else{
            let panel=NSOpenPanel();panel.canChooseDirectories=true;panel.canChooseFiles=false
            panel.prompt="添加目录"
            guard panel.runModal() == .OK,!scanning,selectable,let url=panel.url else{return false}
            if url.path=="/" || url.path==home.path {showNotice("请选择具体的模型目录。");return false}
            if !folders.contains(url.path){folders.append(url.path)}
            scan(folder:url.path)
        }
        preferences.set(folders,forKey:"folders")
        return true
    }
    private func confirmedServiceRevision(_ current:LocalModel,_ fresh:LocalModel,studioRows:[Object])async->Object? {
        guard current.sameEndpoint(as:fresh),process==nil,!sleeping,upstream==fresh.servicePort else{return nil}
        // An installed Studio variant does not necessarily own the running instance.
        if current.backend == .studio {
            guard !instance.isEmpty,fresh.replacesWeights(digest:current.manifestDigest,bytes:current.size) else{return nil}
            let rows=studioRows.filter{($0["servicePort"] as? Int)==upstream && ($0["key"] as? String)==current.name}
            guard rows.count==1,let list=rows[0]["loaded_instances"] as? [Object] else{return nil}
            let matches=list.filter{($0["id"] as? String)==instance}
            guard matches.count==1 else{return nil}
            return matches[0]["config"] as? Object ?? [:]
        }
        // /api/tags describes installed weights. Only /api/ps confirms which revision is in use.
        guard current.backend == .external,let digest=fresh.manifestDigest,digest != current.manifestDigest,
              digest.wholeMatch(of:#/[a-f0-9]{64}/#) != nil,
              let ps=try? await json("/api/ps",timeout:1.5),let rows=ps["models"] as? [Object] else{return nil}
        let match=rows.filter{($0["name"] as? String)==fresh.name || ($0["model"] as? String)==fresh.name}
        guard match.count==1,!Catalog.isRemote(match[0]),let value=match[0]["digest"] as? String,
              value.lowercased().replacingOccurrences(of:#"^sha256:"# ,with:"",options:.regularExpression)==digest else{return nil}
        return match[0]
    }
    private func serviceDetails(_ model:LocalModel,refresh:Bool=false)async->LocalModel {
        guard model.backend == .external,refresh || model.maxContext==nil || model.capabilities==nil,
              let show=try? await json("/api/show",["model":model.name],at:"http://127.0.0.1:\(servicePort(model))",timeout:1.5) else{return model}
        var result=model
        result.readMetadata(show,refreshingService:refresh)
        result.maxContext=Catalog.contextLimit(show["model_info"] as? Object) ?? model.maxContext
        return result
    }
    private func restoreContext(_ model:LocalModel){
        context=model.preferredContext(preferences)
    }
    private func updateDetails(_ model:LocalModel){
        guard selected?.id==model.id,selected != model else{return}
        let limitChanged=selected?.maxContext != model.maxContext
        selected=model
        if let i=models.firstIndex(where:{$0.id==model.id}) {models[i]=model;library.save(models)}
        else {refreshRouting()}
        library.remember(model)
        if limitChanged {restoreContext(model)}
    }
    private func switchConversation(to next:LocalModel?) {
        let previousChat=displayedChatID,nextChat=next.map{serviceChats.observe($0) ?? $0.conversationID}
        guard previousChat != nextChat else{return}
        currentChatID=next?.usesServiceChats==true ? nextChat:nil
        if let previousChat {
            if !turns.isEmpty {histories[previousChat]=turns}
            if !draft.isEmpty {drafts[previousChat]=draft}
            if !imageInputs.isEmpty {imageDrafts[previousChat]=imageInputs}
        }
        imageInputs=nextChat.flatMap{imageDrafts.removeValue(forKey:$0)} ?? []
        draft=nextChat.flatMap{drafts.removeValue(forKey:$0)} ?? ""
        turns=nextChat.flatMap{histories.removeValue(forKey:$0)} ?? []
    }
    func apply(_ next:LocalModel?,entries:[OpenCodeEndpoint]?=nil,onDemand:Bool=false){
        let switching=selected?.id != next?.id
        let sizesChanged=selected?.videoSizes != next?.videoSizes
        if switching {
            notice=nil
            choosingContext=false
            if !routingEnabled || !unifiedAccess || next==nil {closeShares()}
            if !unifiedAccess {
                let allowed=next.map{preferences.bool(forKey:"share."+$0.id)} ?? false
                shareEnabled=allowed && (!onDemand || shareEnabled)
            }
        }
        switchConversation(to:next)
        selected=next;error="";actualContext=nil;borrowed=false;instance=""
        port=portFor(next,entries:entries)
        library.remember(next)
        if let next{
            restoreContext(next)
            if next.isImage,switching || sizesChanged {restoreImages(next)}
        }
        refreshRouting()
        changed?()
    }
    func select(_ model:LocalModel){
        guard selectable else{return}
        cancelLaunchTask()
        if phase == .off || selected?.id==model.id {rememberConnection(model)}
        checking?.cancel();checking=nil
        if phase == .off && !scanning {checkRunning(only:model)}
        guard model.id != selected?.id else{return}
        if phase == .ready {
            error=""
            func servingRequest()->Bool {
                guard (routingEnabled || unifiedAccess || selected?.isImage==true) && (servingAPI || waking) else{return false}
                showNotice("请求处理中 请稍后切换模型")
                return true
            }
            guard !servingRequest() else{return}
            cancelScan()
            checking=Task {
                // A cancelled preflight may already have a replacement.
                defer {if !Task.isCancelled {checking=nil}}
                do {
                    let headers=switchHeaders(model)
                    _=try await resolve(model,headers:headers)
                    guard !Task.isCancelled,phase == .ready,!generating,!servingRequest() else{return}
                    pending=(model,headers)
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
    // Waking replaces only the engine. Both public listeners stay bound to their original ports.
    private func activate(_ target:Target,model:LocalModel,client:OpenCodeEndpoint?)async throws {
        switch target {
        case .service(let next,let actual,let alias,let studio):
            upstream=next
            if let alias {instance=alias}
            else if model.backend != .ollama && !model.strataFamily && model.servicePort != next {
                var updated=model
                updated.servicePort=next
                updateDetails(updated)
            }
            if !waking {
                phase = .loading
                let preferred=client?.port ?? enginePort ?? 11434
                let legacy=preferred==upstream ? (enginePort ?? 11434):preferred
                port=try listeningPort ?? freePort(unifiedPort ?? legacy,locked:unifiedPort != nil,excluding:upstream)
            }
            if model.backend == .studio {try await loadStudio(studio)}
            else if model.backend == .compatible || model.strataFamily || alias != nil {
                borrowed=true
                actualContext=actual
                let owners=await Task.detached{LocalPorts.listeners()}.value
                let expected=model.apiEngine ?? APIEngine(rawValue:model.backend.rawValue)
                if let expected,(ServiceCatalog.observedEngines.contains(expected) || expected.fileBackend != nil),owners.engines[next] != expected {
                    throw Issue("本机引擎已变化 请刷新模型列表",allowsFallback:false)
                }
                if alias != nil,owners.engines[next]?.fileBackend != model.backend {throw Issue("原模型服务已停止 请刷新列表")}
                upstreamKey=await probes.serviceKey(next,engines:owners.engines)
                try Task.checkCancellation()
                try await warmup()
                try Task.checkCancellation()
                var control=LocalPorts.Control.capture(next,owners)
                if control?.engine == .mistralrs {
                    // Only a file match and an explicit model-level status API allow
                    // unloading. Older or manually pinned services stay disconnect-only.
                    if model.backend != .mistralrs || alias==nil {control=nil}
                    else if (try? await mistralState(chatName)) != "loaded" {control=nil}
                    try Task.checkCancellation()
                }
                controlledService=control
                borrowed=controlledService==nil
                if let pid=controlledService?.pid ?? owners.fileWorker(next) {
                    let session=sessionID
                    let watch=DispatchSource.makeProcessSource(identifier:pid,eventMask:.exit,queue:.main)
                    watch.setEventHandler { [weak self] in
                        guard let self,self.sessionID==session,self.phase != .stopping else{return}
                        self.stop(releaseControl:false)
                    }
                    exitWatch=watch
                    watch.resume()
                }
            }else {try await loadOllama(external:true)}
        case .local(let local,let runtime,let profile,let image):
            if local.backend == .gguf || local.backend == .inferSSD || local.backend == .mistralrs || local.strataFamily || local.appleCLI || local.isImage {updateDetails(local)}
            if !waking {
                let preferred=unifiedPort ?? client?.port ?? managedPort(model) ?? 11434
                port=try listeningPort ?? freePort(preferred,locked:unifiedPort != nil || client?.dedicated==false)
            }
            upstream=local.isImage ? 0:try freePort(0,excluding:port)
            try launch(local,runtime:runtime,profile:profile,image:image)
            try await waitForService()
            try Task.checkCancellation()
            if local.isImage {return}
            if ollama {try await loadOllama(external:false)}
            else{
                if !waking {phase = .loading}
                try await warmup()
                if local.backend == .gguf {
                    let effective=await llamaProperties(upstream).context
                    try Task.checkCancellation()
                    actualContext=effective
                }
            }
        }
    }

    func start(entries:[OpenCodeEndpoint]?=nil,headers:Catalog.SwitchHeaders?=nil){
        start(entries:entries,headers:headers,existing:nil)
    }
    private func start(entries:[OpenCodeEndpoint]?,headers:Catalog.SwitchHeaders?,existing:LocalModel?,onDemand:Bool=false){
        guard phase == .off,!generating,let model=selected else{return}
        cancelLaunchTask()
        if !autoConnecting && existing==nil && !onDemand {rememberConnection(model)}
        cancelScan()
        choosingContext=false
        if existing==nil {browsing=false}
        sessionID=UUID()
        failedStartup=nil
        phase = .starting;error=""
        work=Task{ [self] in
            do{
                guard phase == .starting else{return}
                if let unifiedPort,unifiedPort != listeningPort {_=try freePort(unifiedPort,locked:true)}
                let entries=entries ?? clientEntries()
                let unique=models.filter{$0.name==model.name}.count==1 && model.separateService != true
                let original=unique ? OpenCodeEndpoint.match(entries,model,catalog:models):nil
                // Recheck files, engines and listeners after shutdown, including moved services.
                let target:Target
                if let existing {
                    // Observation must not fall back to launching a local engine if the process disappears.
                    target=try await verifiedService(existing,for:model)
                }else {target=try await resolve(model,entries,headers:headers)}
                try Task.checkCancellation()
                guard phase == .starting else{return}
                try await activate(target,model:model,client:unifiedAccess ? oneClient(entries):original)
                try Task.checkCancellation()
                guard phase != .stopping else{return}
                // A request on an already bound port must not rewrite another client's provider.
                let client=onDemand ? nil:(unifiedAccess ? oneClient(entries):original)
                do {
                    if routingEnabled {
                        if listeningPort==nil {refreshRouting()}
                        guard listeningPort==port else{throw Issue("本地端口不可用")}
                    }else {port=try bindLocalAPI(model:model,client:client)}
                }catch {throw Issue("本地端口 \(port) 不可用 请释放后重试",allowsFallback:false)}
                if unifiedAccess && unifiedPort != port {pin(port)}
                if !unifiedAccess {preferences.set(port,forKey:"enginePort")}
                if notice?.message != memoryMessage {notice=nil}
                if let client,!client.sync(to:port) {error="模型已启动，OpenCode 地址未同步。"}
                else if !unifiedAccess,let client,client.port != port,
                        controlledService != nil || (model.backend == .compatible && model.apiEngine==nil &&
                            !(preferences.array(forKey:"apiPorts") as? [Int] ?? []).contains(upstream)),
                        client.port==upstream || client.originalAPI(apiRoutes)?.upstream==upstream {
                    var routes=apiRoutes.filter{$0.provider != client.providerID}
                    routes.append(OpenCodeRoute(provider:client.providerID,name:model.name,owner:model.apiOwner ?? "",
                                                upstream:upstream,proxy:port,engine:controlledService?.engine))
                    preferences.set(try? JSONEncoder().encode(routes.suffix(12)),forKey:"openCodeRoutes")
                }
                phase = .ready
                refreshRouting()
            }catch{
                if Task.isCancelled || phase == .stopping{return}
                if onDemand,(error as? Issue)?.allowsFallback != false {failedStartup=sessionID}
                let hint=model.backend == .mlx ? "MLX 加载失败，请检查模型文件和内存。" : "启动失败，请检查模型文件和本机服务。"
                self.error=(error as? Issue)?.message ?? hint
                stop(onDemand:onDemand)
            }
        }
    }
    private func engine(_ kind:Backend)throws->URL {
        if let url=EngineProcess.executable(kind,base:base,env:portEnvironment,home:portHome) {return url}
        throw Issue("本机引擎已不可用 请刷新模型列表")
    }
    private func launch(_ model:LocalModel,runtime:URL?,profile:StrataProfile?,image:ImageRuntime?)throws {
        upstreamKey=try worker.launch(model,runtime:runtime,profile:profile,image:image,port:port,upstream:upstream,
            contextTokens:contextTokens,splashDataDir:portEnvironment["SPLASH_DATA_DIR"],imageScript:imageScript,
            workRoot:model.isImage ? imageStore(model).workRoot:nil) { [weak self] requested,usesProfile in
            guard let self else{return}
            if model.isImage {
                let store=self.imageStore(model)
                do {try store.cleanWork()}
                catch {self.showNotice("图片临时文件未能清理 请检查文件权限")}
                self.residualImages=self.turns.isEmpty && store.hasResidualFiles
            }
            self.loadedHere=false
            if requested {return}
            if self.phase == .stopping {return}
            if self.error.isEmpty {
                self.error=usesProfile ? "引擎已退出 请检查组件和可用内存":"引擎已退出，请检查模型格式和可用内存。"
            }
            if self.waking {self.wakeTask?.cancel();return}
            if self.phase == .loading || self.phase == .starting {self.failedStartup=self.sessionID}
            // An unexpected engine exit must let the relay finish the waiting request
            // with an HTTP error. Only an explicit stop should disconnect the client.
            self.stop(onDemand:true)
        }
    }
    private func warmup()async throws{
        let result=try await json("/v1/chat/completions",["model":chatName,"messages":[["role":"user","content":"Hi"]],"max_tokens":1,"stream":false])
        guard (result["choices"] as? [Object])?.isEmpty==false,!ReplyUsage.failed(result) else {
            throw Issue("模型未能通过聊天测试 请检查引擎")
        }
    }
    // Only merge declarations from an already validated, ready engine row.
    private func updateReasoning(_ row:Object,for model:LocalModel) {
        guard var current=selected,current.id==model.id,let levels=Catalog.reasoningLevels(row) else{return}
        current.reasoningLevels=levels
        current.defaultReasoningLevel=Catalog.defaultReasoningLevel(row,levels:levels)
        if levels.isEmpty {current.capabilities?.removeAll{$0=="思考"}}
        updateDetails(current)
    }
    func waitForService()async throws{
        var header=Data()
        let portDeadline=ContinuousClock.now + .seconds(30)
        for attempt in 0..<((selected?.backend == .inferSSD || selected?.backend == .mistralrs) ? 1050:500){
            let earlyImageProbe=selected?.isImage==true && attempt<4
            try await Task.sleep(for:.milliseconds(earlyImageProbe ? 100:400))
            guard process?.isRunning==true else{throw Issue("引擎未能启动，请检查模型格式和可用内存。")}
            if selected?.isImage==true {
                // Only send the private key once this child has bound its own loopback socket.
                if upstream==0 {
                    guard let pipe=process?.standardOutput as? Pipe,ContinuousClock.now<portDeadline else{
                        throw Issue("未收到有效的引擎端口")
                    }
                    let reader=pipe.fileHandleForReading
                    var fd=pollfd(fd:reader.fileDescriptor,events:Int16(POLLIN),revents:0)
                    let ready=poll(&fd,1,0)
                    if ready==0 || (ready<0 && errno==EINTR) {continue}
                    guard ready>0 else{throw Issue("未收到有效的引擎端口")}
                    let length="GLIMMER_PORT=00000\n".utf8.count
                    guard let bytes=try reader.read(upToCount:length-header.count),!bytes.isEmpty else{
                        throw Issue("未收到有效的引擎端口")
                    }
                    header.append(bytes)
                    if header.count<length {continue}
                    let line=String(decoding:header,as:UTF8.self)
                    guard let value=Int(line.dropLast().suffix(5)),OpenCodeEndpoint.valid(value),value != port,
                          line==String(format:"GLIMMER_PORT=%05d\n",value) else{throw Issue("未收到有效的引擎端口")}
                    upstream=value
                }
                if let listing=try? await json("/v1/models",timeout:2),
                   (listing["data"] as? [Object])?.first?["id"] as? String == tag {return}
                continue
            }
            // Recent MLX-LM scans the entire HF cache on /v1/models, which can also fail on a fresh Mac.
            if let model=selected,model.backend == .mlx {
                let health=try? await json("/health",timeout:2)
                if process?.executableURL?.lastPathComponent=="mlx_vlm.server" {
                    if let failures=health?["preload_failures"] as? Object,!failures.isEmpty {
                        throw Issue("多模态模型加载失败 请检查模型配套文件")
                    }
                    guard let health,health["model_ready"] as? Bool != false,
                          health["preload_in_progress"] as? Bool != true,
                          let id=health["loaded_model"] as? String,!id.isEmpty else{continue}
                    guard id==model.path || (id.hasPrefix("/") && URL(fileURLWithPath:id).resolvingSymlinksInPath()==URL(fileURLWithPath:model.path).resolvingSymlinksInPath())
                        else{throw Issue("引擎返回的模型不符 请刷新列表",allowsFallback:false)}
                    instance=id
                    actualContext=Catalog.tokenLimit([health["effective_context_limit"]])
                    return
                }
                if health?["status"] as? String == "ok" {return}
            }
            if let model=selected,model.backend == .mistralrs {
                guard let listing=try? await json("/v1/models",timeout:2),
                      let rows=listing["data"] as? [Object],!rows.isEmpty else{continue}
                let models=Catalog.mistralRows(rows)
                guard models.count==1,let row=models.first,let name=row["id"] as? String,
                      [model.path,model.name,URL(fileURLWithPath:model.path).lastPathComponent,"default"].contains(name),
                      Catalog.supportsChat(row) else{throw Issue("引擎返回的模型不符 请刷新列表",allowsFallback:false)}
                let activity=ServiceCatalog.activity(row)
                if activity == .unloaded {throw Issue("引擎未加载所选模型")}
                if activity == .pending {continue}
                if activity == .invalid {throw Issue("未确认引擎模型状态")}
                updateReasoning(row,for:model)
                actualContext=Catalog.tokenLimit([row["context_length"],row["max_model_len"]])
                instance=name
                return
            }
            if let model=selected,model.appleCLI {
                let basalt=model.backend == .basalt
                let endpoint=basalt ? "/v1/models/current":"/v1/models"
                guard let (code,listing)=try? await response(endpoint,nil,at:nil,timeout:2) else{continue}
                if code==401 || code==403 {throw Issue("引擎身份验证失败 请检查运行组件",allowsFallback:false)}
                guard code==200 else{continue}
                let expected=AppleCLI.identifier(model)
                // Basalt can stay online in stub mode. Only accept the loaded model,
                // not another entry in its global Hugging Face cache.
                let row=basalt ? listing:(listing["data"] as? [Object])?.first{$0["id"] as? String==expected}
                guard let row,row["owned_by"] as? String==model.backend.rawValue.lowercased(),
                      let id=row["id"] as? String,!id.isEmpty,
                      !basalt || row["display_name"] as? String==expected else{throw Issue("引擎返回的模型不符 请刷新列表",allowsFallback:false)}
                if ["failed","error","stub"].contains(Catalog.status(row) ?? "") {throw Issue("引擎加载失败 请检查模型文件")}
                let activity=ServiceCatalog.activity(row)
                if activity == .invalid {throw Issue("未确认引擎模型状态")}
                if activity == .pending || activity == .unloaded || (basalt && row["is_ready"] as? Bool != true) {continue}
                updateReasoning(row,for:model)
                actualContext=Catalog.tokenLimit([row["effective_context"]]) ?? Catalog.contextLimit(row)
                instance=id
                return
            }
            guard let model=selected,model.strataFamily || model.backend == .inferSSD else{
                if let response=try? await json(ollama ? "/api/version":"/v1/models",timeout:2) {
                    if !ollama,let model=selected,let rows=response["data"] as? [Object],
                       let row=rows.first(where:{$0["id"] as? String==chatName}) {
                        updateReasoning(row,for:model)
                    }
                    return
                }
                continue
            }
            guard let (code,listing)=try? await response("/v1/models",nil,at:nil,timeout:2) else{continue}
            if code==401 || code==403 {throw Issue("引擎身份验证失败 请检查运行组件",allowsFallback:false)}
            guard code==200,let rows=listing["data"] as? [Object],!rows.isEmpty else{continue}
            let expected=model.backend == .inferSSD ? URL(fileURLWithPath:model.path).lastPathComponent:tag
            guard let row=rows.first(where:{$0["id"] as? String==expected && $0["alias_of"] as? String==nil})
                else{throw Issue("引擎返回的模型不符 请刷新列表",allowsFallback:false)}
            let activity=ServiceCatalog.activity(row)
            if activity == .pending {continue}
            if activity == .invalid {throw Issue("引擎加载失败 请检查模型配套文件")}
            // A lazy launcher loads the advertised model on the warmup request.
            updateReasoning(row,for:model)
            if model.backend == .inferSSD {instance=expected}
            actualContext=Catalog.tokenLimit([row["context_length"],(row["meta"] as? Object)?["n_ctx"]]) ??
                min(contextTokens,model.maxContext ?? contextTokens)
            return
        }
        throw URLError(.timedOut)
    }
    func running()async throws->Object?{
        let ps=try await json("/api/ps")
        guard let models=ps["models"] as? [Object] else{throw Issue("未能确认已加载的模型，请检查 Ollama 服务。")}
        let rows=models.filter{($0["name"] as? String)==tag || ($0["model"] as? String)==tag}
        let actual=(rows.first?["digest"] as? String)?.lowercased().replacingOccurrences(of:#"^sha256:"# ,with:"",options:.regularExpression)
        if rows.count>1 || (actual?.isEmpty==false && selected?.manifestDigest != nil && actual != selected?.manifestDigest) {
            loadedHere=false
            throw Issue("Ollama 驻留模型与所选版本不符 请刷新列表",allowsFallback:false)
        }
        return rows.first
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
        if !waking {phase = .loading}
        let info=try await json("/api/show",["model":tag])
        if Catalog.isRemote(info) {throw Issue("仅可启动本地模型",allowsFallback:false)}
        if !Catalog.ollamaCompletion(info,listing:false) {throw Issue("该模型不支持文字对话",allowsFallback:false)}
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
        guard phase == .loading || (phase == .ready && waking) else{return}
        guard let live=try await running() else{throw Issue("模型未驻留，请检查可用内存。")}
        actualContext=live["context_length"] as? Int
    }
    private func loadStudio(_ listing:Object?)async throws{
        if !waking {phase = .loading}
        guard let item=listing,item["key"] as? String==tag else{throw Issue("模型已变更，请刷新列表。",allowsFallback:false)}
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
    // A preconnected client can block an update but must not keep model weights resident.
    private func scheduleIdle() {
        idleTimer.cancel()
        guard idleEnabled,phase == .ready,!sleeping,!borrowed,process != nil || loadedHere else{return}
        var interval=Duration.seconds(idleMinutes*60)
        #if DEBUG
        if let testIdleDelay {interval=testIdleDelay}
        #endif
        idleTimer.start(interval:interval,servers:[localAPI,sharing.server,oneSharing.server],
                        busy:{ [weak self] in self?.generating==true || self?.checking != nil }) { [weak self] in
            self?.parkEngine()
        }
    }

    private func parkEngine() {
        guard idleEnabled,phase == .ready,!sleeping,!borrowed else{return}
        let previousStart=readySince
        sleeping=true
        readySince=nil
        changed?()
        idleRelease=Task {
            let released=await releaseEngine()
            idleRelease=nil
            if !released && phase == .ready {
                sleeping=false
                readySince=previousStart
                scheduleIdle()
                changed?()
            }
        }
    }

    private func switchHeaders(_ model:LocalModel)->Catalog.SwitchHeaders? {
        model.backend == .gguf || model.backend == .inferSSD || model.backend == .mistralrs || model.backend == .mlx || model.isImage ? Catalog.SwitchHeaders():nil
    }

    // Each relay serializes model changes. Authenticated One requests may
    // change the engine, but only a loopback request may change the access mode.
    private func routeRequest(_ requested:LocalModel,mayWake:Bool,one:Bool?=nil,share:UUID?=nil)async throws->EngineRoute? {
        let id=requested.id
        func valid()->Bool {
            routingEnabled && !Task.isCancelled && (share==nil || (shareEnabled && share==currentShare.id))
        }
        guard valid() else{return nil}
        let switching=selected?.id != id
        let ownsStart=mayWake && one==true && (switching || phase == .off)
        if !switching,selected?.matchesSource(of:requested) != true {return nil}
        let change=one != nil && one != unifiedAccess
        if switching || change {
            guard mayWake else{return nil}
            let previous=selected?.id,session=sessionID,mode=unifiedAccess
            // A manual launch or auto-connect can be ahead of the first API client.
            // Only continue from that same session, never from a failed or stopped load.
            if phase == .starting || phase == .loading {
                await work?.value
                guard phase == .ready else{return nil}
            }else if let wakeTask {
                guard await wakeTask.value else{return nil}
            }
            let state=phase
            func canSwitch()->Bool {
                // The requesting relay serializes model changes. Never interrupt the other relay.
                valid() && (share==nil || (one==true && mode && share==oneSharing.id)) &&
                    selectable && !waking && unifiedAccess==mode &&
                    phase==state && selected?.id==previous && sessionID==session && pending==nil &&
                    !(share==nil ? currentShare.server:localAPI).blocksSwitch(one:one==true && mode)
            }
            // A queued request may outlive a scan. Never silently substitute a different source.
            guard canSwitch(),let target=switching ? models.first(where:{$0.id==id}):selected,
                  target.matchesSource(of:requested),target.usageID==requested.usageID else{return nil}
            if state == .ready {cancelScan()}
            let headers=switchHeaders(target)
            if switching || state == .off || sleeping {
                // Resolve before changing the public ID or releasing the old engine.
                do {_=try await resolve(target,headers:headers)}
                catch {
                    guard one==true,(error as? Issue)?.allowsFallback != false,canSwitch(),models.contains(target) else{return nil}
                    throw EngineStartFailure()
                }
                guard canSwitch(),!switching || models.contains(target) else{return nil}
            }
            if change,let one {
                changeMode(one,automatic:true)
                if !one && !switching {shareEnabled=shareEnabled && preferences.bool(forKey:"share."+id)}
            }
            if !switching {
                refreshRouting()
                changed?()
                if state == .off {start(entries:nil,headers:headers,existing:nil,onDemand:true)}
            }else if state == .ready {
                pending=(target,headers)
                // Disconnect a pre-existing external instance without killing it.
                stop(releaseControl:false,onDemand:true)
                await withTaskCancellationHandler {
                    await stoppingTask?.value
                } onCancel: { [weak self] in
                    // Finish releasing the old engine, but revoke this client's pending launch.
                    Task { @MainActor in
                        guard let self,self.sessionID==session,self.phase == .stopping,
                              self.pending?.model.id==id else{return}
                        self.pending=nil
                    }
                }
            }else {
                apply(target,onDemand:true)
                start(entries:nil,headers:headers,existing:nil,onDemand:true)
            }
        }else if phase == .off {
            guard mayWake,!generating else{return nil}
            start(entries:nil,headers:nil,existing:nil,onDemand:true)
        }
        // A switch already handed off to stop() can start an independent work task.
        // Drain that load before giving the engine to the next client.
        guard selected?.id==id else{return nil}
        let session=sessionID
        if phase == .starting || phase == .loading {
            guard mayWake else{return nil}
            await work?.value
        }
        if ownsStart,failedStartup==session {
            // Do not launch the replacement until the failed worker is fully released.
            await stoppingTask?.value
            guard valid(),failedStartup==session,sessionID==session,phase == .off,!generating,
                  selected?.matchesSource(of:requested)==true else{return nil}
            throw EngineStartFailure()
        }
        guard valid(),sessionID==session,phase == .ready,selected?.id==id else{return nil}
        if sleeping {
            guard mayWake else{return nil}
            let ownsWake=wakeTask==nil
            if !(await beginWake().value) {
                guard ownsWake,one==true,valid(),failedStartup==session,sessionID==session,phase == .ready,sleeping,!generating,
                      selected?.matchesSource(of:requested)==true else{return nil}
                throw EngineStartFailure()
            }
        }
        guard valid(),sessionID==session,phase == .ready,!sleeping,selected?.id==id,upstream != listeningPort else{return nil}
        return currentEngineRoute
    }

    private var currentEngineRoute:EngineRoute {
        // Bind the policy to the engine that actually woke up, not the original listener.
        let session=sessionID,target=selected
        return EngineRoute(port:upstream,model:chatName,key:upstreamKey,
                    privateID:selected?.backend == .mistralrs || (selected?.backend == .mlx && chatName.hasPrefix("/")),
                    effort:target?.reasoningPolicy(preferences) ?? .init(),
                    acceptEffort:{ [weak self] level,sentAt in
                        guard let self,sessionID==session,let target else{return}
                        setReasoningEffort(level,for:target,sentAt:sentAt)
                    })
    }

    // A request already accepted by an old listener must never wake a newly selected model.
    private func engineProvider(share:UUID?=nil)->EngineProvider {
        let id=sessionID
        if routingEnabled,let share,let target=selected {
            return { [weak self] mayWake in
                try? await self?.routeRequest(target,mayWake:mayWake,share:share)
            }
        }
        return { [weak self] mayWake in
            guard let self,!Task.isCancelled,phase == .ready,sessionID==id,
                  share==nil || share==sharing.id || share==oneSharing.id else{return nil}
            if sleeping {
                guard mayWake,await beginWake().value else{return nil}
            }
            guard !Task.isCancelled,phase == .ready,sessionID==id,!sleeping,
                  share==nil || share==sharing.id || share==oneSharing.id else{return nil}
            return currentEngineRoute
        }
    }

    private func beginWake()->Task<Bool,Never> {
        if let wakeTask {return wakeTask}
        cancelScan()
        failedStartup=nil
        waking=true
        changed?()
        let task=Task { ()->Bool in
            defer {
                wakeTask=nil
                waking=false
                changed?()
            }
            await idleRelease?.value
            guard phase == .ready,!Task.isCancelled,let model=selected else{return false}
            if !sleeping {return true}
            error=""
            do {
                let target=try await resolve(model)
                try Task.checkCancellation()
                guard phase == .ready else{return false}
                instance=""
                actualContext=nil
                try await activate(target,model:model,client:nil)
                try Task.checkCancellation()
                guard phase == .ready else{return false}
                sleeping=false
                readySince=borrowed ? nil:.now
                scheduleIdle()
                return true
            }catch{
                if phase == .ready {
                    if self.error.isEmpty {self.error=(error as? Issue)?.message ?? "唤醒失败 请检查模型后重试"}
                    if await releaseEngine(),(error as? Issue)?.allowsFallback != false {failedStartup=sessionID}
                    borrowed=false
                }
                return false
            }
        }
        wakeTask=task
        return task
    }

    private func releaseEngine() async -> Bool {
        if process != nil {
            await worker.stop()
        }else if loadedHere {
            do {
                if ollama {_=try await json("/api/generate",["model":tag,"keep_alive":0],timeout:20)}
                else {_=try await json("/api/v1/models/unload",["instance_id":instance],timeout:20)}
            }catch{self.error="未确认卸载，请检查本机服务。";pending=nil;return false}
        }
        cleanupEngine()
        return true
    }

    private func cleanupEngine() {
        exitWatch?.cancel();exitWatch=nil;controlledService=nil
        upstreamKey=nil
        loadedHere=false
        do {try worker.cleanup()}
        catch {self.error="未能清理引擎临时配置"}
    }

    func stop(releaseControl:Bool=true,onDemand:Bool=false){
        cancelLaunchTask()
        if phase == .stopping {pending=nil;if !releaseControl {disconnectOnError=true};return}
        guard phase != .off else{return}
        checking?.cancel();checking=nil
        if releaseControl,phase == .ready,let control=controlledService {
            guard !generating,!servingAPI else {pending=nil;showNotice("模型正在使用 请稍后停止");return}
            error=""
            phase = .stopping
            disconnectOnError=false
            Task {
                do {try await stopControlled(control)}
                catch {
                    if !disconnectOnError,await Task.detached(operation:{control.current()}).value {
                        pending=nil
                        phase = .ready
                        self.error=(error as? Issue)?.message ?? "未确认引擎卸载模型"
                        return
                    }
                }
                finish()
            }
            return
        }
        phase = .stopping
        if !routingEnabled {localAPI.stop()}
        else if !onDemand {
            localAPI.cancelRequests()
            currentShare.server.cancelRequests()
        }
        reply?.cancel()
        let opening=work,resuming=wakeTask,releasing=idleRelease,answering=reply
        // Keep an external load's reply so its new instance can be unloaded.
        if process != nil || !awaitingLoad {opening?.cancel();resuming?.cancel()}
        stoppingTask=Task {
            await opening?.value
            _=await resuming?.value
            await releasing?.value
            let owned=process != nil || loadedHere
            let released=await releaseEngine()
            if !released {failedStartup=nil}
            if released,owned,pending != nil {
                await MemoryCondition.waitForRelease(while:{self.pending != nil},read:readMemory)
            }
            // Let the old reply restore its draft or commit partial text before moving on.
            await answering?.value
            finish(onDemand:onDemand)
            stoppingTask=nil
        }
    }
    private func finish(onDemand:Bool=false){
        checking?.cancel();checking=nil
        if !routingEnabled {localAPI.stop()}
        cleanupEngine()
        sleeping=false;waking=false
        borrowed=false;actualContext=nil;instance=""
        let entries=clientEntries()
        if pending==nil && restoreOneOnStop {changeMode(true,automatic:true)}
        port=portFor(selected,entries:entries)
        phase = .off
        if let next=pending {
            pending=nil
            apply(next.model,entries:entries,onDemand:onDemand)
            start(entries:entries,headers:next.headers,existing:nil,onDemand:onDemand)
        }else {refreshRouting()}
    }
    // Interactive images use the same validated loopback route as other clients.
    // The relay wakes the engine and records a completed result exactly once.
    private func sendImage(_ model:LocalModel,input:String) {
        guard input.unicodeScalars.count<=4096 else{showNotice(model.isVideo ? "视频描述最长 4096 个字符":"图片描述最长 4096 个字符");return}
        guard !model.requiresImage || !imageInputs.isEmpty else{showNotice("请先添加参考图");return}
        if let warning=model.referenceWarning(imageInputs.count) {showNotice(warning);return}
        let original=draft,images=imageInputs,previous=turns
        let store=imageStore(model)
        let destination=unifiedAccess ? LANAccess.alias:model.name
        let size=imageSize,steps=imageSteps,strength=imageStrength,seconds=videoSeconds
        error="";draft="";imageInputs=[];generating=true
        reply=Task {
            var group:[String:String]?
            defer {generating=false;scheduleIdle()}
            do {
                try Task.checkCancellation()
                if !images.isEmpty {
                    group=try await Task.detached(priority:.userInitiated) {
                        guard images.reduce(0,{$0+$1.count})<=ImageStore.maxBatch,
                              images.allSatisfy({ImageStore.validInput($0)}) else{throw Issue("请检查参考图格式和大小")}
                        do {return try store.references(images)}
                        catch {throw Issue("参考图暂存失败 请检查磁盘空间")}
                    }.value
                }
                try Task.checkCancellation()
                var incoming=group.map{[$0]} ?? []
                incoming.append(["role":"user","content":input])
                incoming.append(["role":"assistant","content":""])
                turns=Array((previous+incoming).suffix(Self.chatLimit))
                var req=try request(model.isVideo ? ImageOptions.video:images.isEmpty ? ImageOptions.generate:ImageOptions.edit,at:endpoint)
                req.httpMethod="POST"
                req.setValue("application/json",forHTTPHeaderField:"Content-Type")
                req.httpBody=try await Task.detached(priority:.userInitiated) {
                    var body:Object=["model":destination,"prompt":input,"size":size]
                    body[model.isVideo ? "seconds":"steps"]=model.isVideo ? seconds:steps
                    if let first=images.first {
                        if images.count==1 {body["image"]=first.base64EncodedString()}
                        else {body["images"]=images.map{$0.base64EncodedString()}}
                        if model.canSetStrength {body["strength"]=strength}
                    }
                    return try JSONSerialization.data(withJSONObject:body,options:.withoutEscapingSlashes)
                }.value
                try Task.checkCancellation()
                // This request includes both the local relay queue and the generation.
                req.timeoutInterval=EngineTimeout.queue + (model.isVideo ? EngineTimeout.video:EngineTimeout.generation)
                let conversation=UUID()
                req.setValue(conversation.uuidString,forHTTPHeaderField:"X-Glimmer-Conversation")
                engineScheduler.trackConversation(conversation,reply:reply)
                defer {engineScheduler.trackConversation(conversation,reply:nil)}
                let (data,response)=try await session.data(for:req)
                try Task.checkCancellation()
                guard (response as? HTTPURLResponse)?.statusCode==200 else{
                    throw Issue("生成失败 请检查模型组件和可用内存")
                }
                let saved=try await store.saveResponse(data)
                if Task.isCancelled {store.discard(saved);throw CancellationError()}
                turns[turns.count-1]=saved
                for old in previous.prefix(max(0,previous.count+incoming.count-Self.chatLimit)) {store.discard(old)}
            } catch {
                if let group {store.discard(group)}
                turns=previous
                // A prompt and its references form one draft. Never mix them with a new one.
                if draft.isEmpty && imageInputs.isEmpty {
                    draft=original
                    imageInputs=images
                }
                if !Task.isCancelled {self.error=(error as? Issue)?.message ?? (model.isVideo ? "视频生成中断 请重试":"图片生成中断 请重试")}
            }
        }
    }
    func send(){
        let original=draft
        let input=original.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !input.isEmpty, phase == .ready, !generating, let model=selected else{return}
        guard localAPI.acceptsChat(model.id,one:unifiedAccess),
              currentShare.server.acceptsChat(model.id,one:unifiedAccess) else{
            showNotice("模型正在切换 请稍后重试")
            return
        }
        if model.isImage {sendImage(model,input:input);return}
        error="";draft="";generating=true
        let previous=turns
        let conversation=displayedChatID ?? model.conversationID
        let messages=Array(previous.suffix(Self.chatLimit-2))+[["role":"user","content":input]]
        turns=messages+[["role":"assistant","content":""]]
        reply=Task {
            var answer=""
            defer {
                if displayedChatID != conversation {
                    // The service changed weights while the old stream was open.
                    // Finish only the archived conversation, including its pending draft.
                    if answer.isEmpty {
                        histories[conversation]=previous.isEmpty ? nil:previous
                        if drafts[conversation]==nil {drafts[conversation]=original}
                    }else{
                        histories[conversation]=messages+[["role":"assistant","content":answer]]
                    }
                }else if answer.isEmpty {
                    turns=previous
                    if draft.isEmpty {draft=original}
                } else if turns.last?["content"] != answer {
                    turns[turns.count-1]["content"]=answer
                }
                generating=false
                scheduleIdle()
            }
            do {
                try Task.checkCancellation()
                if sleeping {
                    guard await beginWake().value else{return}
                    try Task.checkCancellation()
                }
                guard phase == .ready,displayedChatID==conversation else{return}
                let chat=ChatStream(model:chatName,messages:messages,ollama:ollama,
                                    keepAlive:borrowed ? nil:(process == nil ? 300 : -1),
                                    contextTokens:contextTokens,
                                    effort:currentEngineRoute.effort)
                let req=try request(ollama ? "/api/chat":"/v1/chat/completions")
                let result=await chat.read(req,using:session) {text in
                    guard self.displayedChatID==conversation else{return}
                    self.turns[self.turns.count-1]["content"]=text
                }
                answer=result.answer
                try Task.checkCancellation()
                if let counts=result.usage {usage.record(counts,model:model)}
                if let issue=result.issue {throw issue}
            } catch {
                if !Task.isCancelled,displayedChatID==conversation {
                    self.error=(error as? Issue)?.message ?? ChatStream.interrupted
                }
            }
        }
    }
}
