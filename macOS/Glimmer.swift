import AppKit
import Combine
import Metal
import ServiceManagement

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
            // A direct switch passes through .off while the old engine hands over.
            if phase == .off && pending==nil {readySince=nil}
            if phase == .ready && oldValue != .ready {readySince=borrowed ? nil:(readySince ?? .now)}
            if phase != .starting && phase != .loading {autoConnecting=false}
            updateDisplayPhase()
            if phase == .ready {
                let share=currentShare
                share.restoring = shareEnabled && (oldValue == .loading || oldValue == .starting)
                startSharingIfNeeded(share)
                scheduleIdle()
            }
            else {
                idleTimer?.cancel()
                closeShares()
            }
            changed?()
        }
    }
    // The service always uses phase. Only the labels coalesce short-lived states.
    @Published private(set) var displayPhase = Phase.off
    private var phaseLabel: Task<Void, Never>?
    private func updateDisplayPhase() {
        if phase == .off && pending != nil {return}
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
    @Published private(set) var localInUse=false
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
        let devices=share.activity.count(includingHost:phase == .ready && (generating || localInUse))
        if devices>0 {return "当前连接 \(devices) 台设备"}
        guard shareEnabled else{return "开启后可供局域网设备访问"}
        guard share.access != nil else {
            if phase == .starting || phase == .loading {return "正在启动模型"}
            guard phase == .ready else{return "等待模型启动"}
            if share.needsAuthorization {return "等待授权"}
            return share.error.isEmpty ? "正在开启共享":"共享已暂停"
        }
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
    @Published private(set) var unifiedPort:Int?
    @Published private(set) var sleeping=false
    @Published private(set) var waking=false
    private var idleTimer:Task<Void,Never>?
    private var idleRelease:Task<Void,Never>?
    private var wakeTask:Task<Bool,Never>?
    private var engineExit:CheckedContinuation<Void,Never>?
    private var sessionID=UUID()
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
        phase != .off || !draft.isEmpty || !drafts.isEmpty || !turns.isEmpty || !histories.isEmpty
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
        guard enabled != unifiedAccess else{return}
        closeShare(currentShare)
        // A mode change switches the public identity, never the user's LAN opt-in.
        unifiedAccess=enabled
        saveSharing()
        preferences.set(enabled,forKey:"glimmerOneEnabled")
        pin(enabled ? (phase == .ready || phase == .loading ? port:previousOnePort):nil)
        localAPI.setUnifiedAccess(enabled)
        startSharingIfNeeded(currentShare)
        if phase == .off {port=portFor(selected)}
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

    private func shareProblem(_ share:ShareSession,_ message:String) {
        let old=share.error
        if old != message {share.error=message}
        if !message.isEmpty {showNotice(message)}
        else if !old.isEmpty && notice?.message==old {notice=nil}
    }

    // Stopping a model closes both sockets but preserves each opt-in.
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
        guard share===currentShare,phase == .ready,shareEnabled,share.access == nil,!chatName.isEmpty else{return}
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
                guard id==share.id,share===currentShare,phase == .ready,shareEnabled,!share.resetting else{return}
                share.requested=false
                share.needsAuthorization = verifier == nil
                guard let verifier,let model=selected else{return}
                preferences.set(true,forKey:share.keyFlag)
                let name=share.one ? LANAccess.alias:model.name
                // Older Studio and MLX clients may still send the former public ID.
                let legacy = !share.one && (model.backend == .studio || (model.backend == .mlx && !borrowed))
                let other=share.one ? sharing:oneSharing
                let saved=preferences.integer(forKey:share.portKey)
                let reserved=preferences.integer(forKey:other.portKey)
                let skip=reserved != 0 ? reserved:host.suggestedPort(one:other.one,excluding:saved)
                let active=try share.server.start(host:host,backendPort:upstream,model:name,verifier:verifier,
                    upstreamModel:chatName,legacyID:legacy ? chatName:nil,preferredPort:saved,excluding:skip,one:share.one,
                    upstreamKey:upstreamKey,engine:engineProvider(share:id),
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
                if share.requested || share.needsAuthorization {share.needsAuthorization=false;startSharingIfNeeded(share)}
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
    @Published var generating = false
    @Published var context = 32.0
    var contextTokens:Int {Int(context*1024)}
    @Published var models=[LocalModel]() {
        didSet {prepareModelList()}
    }
    private var listings:[ModelListItem]?
    private var listPreparation:Task<Void,Never>?
    private func prepareModelList() {
        listPreparation?.cancel()
        let previous=listings ?? []
        listings=nil
        // Warming is optional. Never present a stale snapshot while a refresh is completing.
        listPreparation=Task.detached(priority:.utility) { [weak self,models] in
            var rows=[ModelListItem]()
            for (i,model) in models.enumerated() {
                if Task.isCancelled {return}
                if i<previous.count,previous[i].model==model {rows.append(previous[i])}
                else {rows.append(ModelListItem(model))}
            }
            await self?.acceptModelList(rows)
        }
    }
    private func acceptModelList(_ rows:[ModelListItem]) {
        guard !Task.isCancelled else{return}
        listings=rows
        listPreparation=nil
    }
    func modelList(_ query:String)->[ModelListItem] {
        if listings==nil {
            listPreparation?.cancel()
            listPreparation=nil
            listings=models.map(ModelListItem.init)
        }
        return ModelListItem.results(listings ?? [],query:query,selectedID:selected?.id)
    }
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
    private func oneClient(_ entries:[OpenCodeEndpoint])->OpenCodeEndpoint? {
        let matches=entries.filter{$0.models==[LANAccess.alias]}
        return matches.count==1 ? matches[0]:nil
    }
    private func portFor(_ model:LocalModel?,entries:[OpenCodeEndpoint]?=nil)->Int {
        if let unifiedPort {return unifiedPort}
        if unifiedAccess {return oneClient(entries ?? clientEntries())?.port ?? enginePort ?? 11434}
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
        case service(Int,context:Int?=nil,instance:String?=nil,studio:Object?=nil)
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
    private func resolve(_ model:LocalModel,_ entries:[OpenCodeEndpoint]?=nil,headers:Catalog.SwitchHeaders?=nil)async throws->Target {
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
                                       environment:portEnvironment,userHome:portHome,headers:headers)
            }.value
            return .local(model,runtime)
        }
        if kind == .gguf {
            let fresh=await Task.detached{Catalog.inspectedGGUF(model,headers:headers)}.value
            guard let fresh else {throw Issue("GGUF 文件异常，请刷新模型列表。")}
            if let existing=try await runningFile(fresh) {return existing}
            return .local(fresh,try engine(.gguf))
        }
        let disk=kind == .ollama
        let backend:Backend=disk ? .external:kind
        var studioItem:Object?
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
            if let active=try await matches([saved]).first {return .service(saved,context:active.serviceContext,studio:studioItem)}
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
            let ports=LocalPorts.candidates(backend,env:portEnvironment,entries:entries ?? clientEntries(),found:found.byKind)
                .filter{disk || $0 != servicePort(model)}
            let live=try await matches(ports)
            if live.count==1,let next=live.first?.servicePort {return .service(next,studio:studioItem)}
            if live.count>1 && !disk && root==nil {throw Issue("有多个同名服务，请刷新后按端口选择模型。")}
        }
        if disk || root != nil {
            let runtime=try engine(.ollama)
            if disk {return .local(model,runtime)}
            if let root {return .local(LocalModel(backend:.ollama,name:model.name,path:root),runtime)}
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
    var pending:(model:LocalModel,headers:Catalog.SwitchHeaders?)?
    var instance=""
    var loadedHere=false
    private var awaitingLoad=false
    var tag:String {selected?.name ?? ""}
    var ollama:Bool {selected?.backend == .ollama || selected?.backend == .external}
    var chatName:String {instance.isEmpty ? (selected?.backend == .mlx ? "default_model":tag) : instance}
    private var histories=[String:[[String:String]]]()
    private var drafts=[String:String]()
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
        let saved=preferences.object(forKey:model.contextKey) as? Double ?? preferences.double(forKey:"ctx."+model.id)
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
            closeShares()
            if !unifiedAccess {shareEnabled=next.map{preferences.bool(forKey:"share."+$0.id)} ?? false}
        }
        let previousChat=selected?.conversationID,nextChat=next?.conversationID
        if previousChat != nextChat {
            if let previousChat {
                if !turns.isEmpty {histories[previousChat]=turns}
                if !draft.isEmpty {drafts[previousChat]=draft}
            }
            draft=nextChat.flatMap{drafts.removeValue(forKey:$0)} ?? ""
            turns=nextChat.flatMap{histories.removeValue(forKey:$0)} ?? []
        }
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
            func servingRequest()->Bool {
                guard unifiedAccess && (servingAPI || waking) else{return false}
                showNotice("请求处理中 请稍后切换模型")
                return true
            }
            guard !servingRequest() else{return}
            checking=Task {
                do {
                    let headers=model.backend == .gguf || model.backend == .mlx ? Catalog.SwitchHeaders():nil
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
            else if model.backend != .ollama && model.backend != .strata && model.servicePort != next {
                var updated=model
                updated.servicePort=next
                updateDetails(updated)
            }
            if !waking {
                phase = .loading
                let preferred=client?.port ?? enginePort ?? 11434
                let legacy=preferred==upstream ? (enginePort ?? 11434):preferred
                port=try freePort(unifiedPort ?? legacy,locked:unifiedPort != nil,excluding:upstream)
            }
            if model.backend == .studio {try await loadStudio(studio)}
            else if model.backend == .compatible || model.backend == .strata || alias != nil {
                borrowed=true
                actualContext=actual
                try await warmup()
            }else {try await loadOllama(external:true)}
        case .local(let local,let runtime,let profile):
            if local.backend == .gguf || local.backend == .strata || local.appleCLI {updateDetails(local)}
            if !waking {
                let preferred=unifiedPort ?? client?.port ?? managedPort(model) ?? 11434
                port=try freePort(preferred,locked:unifiedPort != nil || (client.map{$0.models.count != 1} ?? false))
            }
            upstream=try freePort(11525,excluding:port)
            try launch(local,runtime:runtime,profile:profile)
            try await waitForService()
            try Task.checkCancellation()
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
        guard phase == .off,!generating,let model=selected else{return}
        cancelLaunchTask()
        if !autoConnecting {rememberConnection(model)}
        scanTask?.cancel();scanTask=nil
        scanID=UUID();scanning=false;browsing=false;choosingContext=false
        sessionID=UUID()
        phase = .starting;error=""
        work=Task{ [self] in
            do{
                guard phase == .starting else{return}
                if let unifiedPort {_=try freePort(unifiedPort,locked:true)}
                let entries=entries ?? clientEntries()
                let unique=models.filter{$0.name==model.name}.count==1 && model.separateService != true
                let original=unique ? OpenCodeEndpoint.match(entries,model):nil
                // Recheck files, engines and listeners after shutdown, including moved services.
                let target=try await resolve(model,entries,headers:headers)
                try Task.checkCancellation()
                guard phase == .starting else{return}
                try await activate(target,model:model,client:unifiedAccess ? oneClient(entries):original)
                try Task.checkCancellation()
                guard phase != .stopping else{return}
                let book=usage
                do {
                    try localAPI.startLocal(port:port,backendPort:upstream,name:model.name,model:chatName,ollama:ollama,
                                            upstreamKey:upstreamKey,unified:unifiedAccess,engine:engineProvider(),
                                            onDevices:{ [weak self] activity in
                        DispatchQueue.main.async {
                            guard let self,self.localInUse != activity.local,self.localAPI.activity==activity else{return}
                            self.localInUse=activity.local
                        }
                    }) { count in
                        Task { @MainActor in book.record(count,model:model) }
                    }
                }catch {throw Issue("本地端口 \(port) 不可用 请释放后重试")}
                if unifiedAccess && unifiedPort != port {pin(port)}
                if !unifiedAccess {preferences.set(port,forKey:"enginePort")}
                notice=nil
                let client=unifiedAccess ? oneClient(entries):original
                if let client,!client.sync(to:port) {error="模型已启动，OpenCode 地址未同步。"}
                else if !unifiedAccess,let client,client.port != port,model.backend == .compatible,model.apiEngine==nil,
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
            p.executableURL=runtime
            p.arguments=["serve"]
            env.merge(["OLLAMA_MODELS":model.path,"OLLAMA_HOST":"127.0.0.1:\(upstream)","OLLAMA_NO_CLOUD":"1","OLLAMA_NOPRUNE":"1","OLLAMA_CONTEXT_LENGTH":"\(contextTokens)","OLLAMA_KEEP_ALIVE":"-1","OLLAMA_MAX_LOADED_MODELS":"1","OLLAMA_NUM_PARALLEL":"1"]){_,v in v}
        case .gguf:
            p.executableURL=runtime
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
            self.process=nil
            self.loadedHere=false
            if let exit=self.engineExit {
                self.engineExit=nil
                exit.resume()
                return
            }
            if self.phase == .stopping {return}
            if self.error.isEmpty {
                self.error=self.strataDirectory != nil ? "Strata 已退出 请检查组件和可用内存":"引擎已退出，请检查模型格式和可用内存。"
            }
            if self.waking {self.wakeTask?.cancel();return}
            self.stop()
        }}
        try p.run();process=p
        let pid=p.processIdentifier
        if model.appleCLI,pid>1,getpgid(pid)==pid {engineGroup=pid}
    }
    private func warmup()async throws{
        let result=try await json("/v1/chat/completions",["model":chatName,"messages":[["role":"user","content":"Hi"]],"max_tokens":1,"stream":false])
        guard (result["choices"] as? [Object])?.isEmpty==false,!ReplyUsage.failed(result) else {
            throw Issue("模型未能通过聊天测试 请检查引擎")
        }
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
        if !waking {phase = .loading}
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
        guard phase == .loading || (phase == .ready && waking) else{return}
        guard let live=try await running() else{throw Issue("模型未驻留，请检查可用内存。")}
        actualContext=live["context_length"] as? Int
    }
    private func loadStudio(_ listing:Object?)async throws{
        if !waking {phase = .loading}
        guard let item=listing,item["key"] as? String==tag else{throw Issue("模型已变更，请刷新列表。")}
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
    // Use the end of a generation as the idle baseline. Listing models and health probes
    // do not reset the timer. Never sleep while a request is active or waiting in either relay.
    private func scheduleIdle() {
        idleTimer?.cancel()
        idleTimer=nil
        guard idleEnabled,phase == .ready,!sleeping,!borrowed,process != nil || loadedHere else{return}
        var interval=Duration.seconds(idleMinutes*60)
        #if DEBUG
        if let testIdleDelay {interval=testIdleDelay}
        #endif
        let since=ContinuousClock.now
        idleTimer=Task { [weak self] in
            var delay=interval
            while !Task.isCancelled {
                do {try await Task.sleep(for:delay)} catch {return}
                guard let self,!Task.isCancelled,phase == .ready,!sleeping,!borrowed else{return}
                if generating || servingAPI {
                    delay=min(.seconds(1),interval)
                    continue
                }
                let last=max(since,localAPI.lastActivity ?? since,sharing.server.lastActivity ?? since,oneSharing.server.lastActivity ?? since)
                delay=ContinuousClock.now.duration(to:last+interval)
                if delay > .zero {continue}
                let previousStart=readySince
                sleeping=true
                readySince=nil
                changed?()
                idleRelease=Task {
                    let released=await self.releaseEngine()
                    self.idleRelease=nil
                    if !released && self.phase == .ready {
                        self.sleeping=false
                        self.readySince=previousStart
                        self.scheduleIdle()
                        self.changed?()
                    }
                }
                return
            }
        }
    }

    // A request already accepted by an old listener must never wake a newly selected model.
    private func engineProvider(share:UUID?=nil)->EngineProvider {
        let id=sessionID
        return { [weak self] mayWake in
            guard let self,!Task.isCancelled,phase == .ready,sessionID==id,
                  share==nil || share==sharing.id || share==oneSharing.id else{return nil}
            if sleeping {
                guard mayWake,await beginWake().value else{return nil}
            }
            guard !Task.isCancelled,phase == .ready,sessionID==id,!sleeping,
                  share==nil || share==sharing.id || share==oneSharing.id else{return nil}
            return EngineRoute(port:upstream,model:chatName,key:upstreamKey)
        }
    }

    private func beginWake()->Task<Bool,Never> {
        if let wakeTask {return wakeTask}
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
                    _=await releaseEngine()
                    borrowed=false
                }
                return false
            }
        }
        wakeTask=task
        return task
    }

    // Release only a child we launched or a model instance we loaded. A borrowed service
    // belongs to its original application. Relay and conversation lifetime are separate.
    private func releaseEngine() async -> Bool {
        if let p=process {
            await withCheckedContinuation { continuation in
                engineExit=continuation
                guard p.isRunning else{return} // terminationHandler is already queued on the main actor
                if let owner=strataOwner {try? owner.close();strataOwner=nil}
                else {p.terminate()}
                Task { [weak self] in
                    try? await Task.sleep(for:.seconds(5))
                    guard self?.process === p,p.isRunning,p.processIdentifier>0 else{return}
                    kill(p.processIdentifier,SIGKILL)
                }
            }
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
        try? strataOwner?.close()
        strataOwner=nil;upstreamKey=nil
        if let dir=strataDirectory {
            do {try fm.removeItem(at:dir)}
            catch {self.error="未能清理 Strata 临时配置"}
            strataDirectory=nil
        }
        loadedHere=false
    }

    func stop(){
        cancelLaunchTask()
        if phase == .stopping {pending=nil;return}
        guard phase != .off else{return}
        checking?.cancel();checking=nil
        phase = .stopping;localAPI.stop();reply?.cancel()
        let opening=work,resuming=wakeTask,releasing=idleRelease,answering=reply
        // Keep an external load's reply so its new instance can be unloaded.
        if process != nil || !awaitingLoad {opening?.cancel();resuming?.cancel()}
        Task {
            await opening?.value
            _=await resuming?.value
            await releasing?.value
            _=await releaseEngine()
            // Let the old reply restore its draft or commit partial text before moving on.
            await answering?.value
            finish()
        }
    }
    private func finish(){
        checking?.cancel();checking=nil
        localAPI.stop()
        cleanupEngine()
        sleeping=false;waking=false
        borrowed=false;actualContext=nil;instance=""
        let entries=clientEntries()
        port=portFor(selected,entries:entries)
        phase = .off
        if let next=pending {
            pending=nil
            apply(next.model,entries:entries)
            start(entries:entries,headers:next.headers)
        }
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
                guard phase == .ready else{return}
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
