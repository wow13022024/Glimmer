import SwiftUI
import Combine

@MainActor final class Delegate:NSObject,NSApplicationDelegate,NSWindowDelegate {
    let m=Model()
    #if !DEBUG
    private lazy var updates=AppUpdates(model:m)
    #endif
    var window:NSWindow!
    private(set) var chatWindow:NSWindow?
    private var chatChanges:AnyCancellable?
    private let chatSpaceHint="请上移主窗口以显示对话"
    var status:NSStatusItem!
    private var modelItems=[NSMenuItem]()
    private var sharingItems=[NSMenuItem]()

    private var usageUpdates:AnyCancellable?
    private var backgroundDrag:AnyCancellable?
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
        host.sizingOptions=[]
        window=NSWindow(contentViewController:host)
        window.styleMask=[.titled,.closable,.miniaturizable,.fullSizeContentView]
        window.isOpaque=false;window.backgroundColor = .clear;window.hasShadow=true
        window.appearance=NSAppearance(named:.darkAqua);window.title="Glimmer";window.titleVisibility = .hidden;window.titlebarAppearsTransparent=true
        let mainSize=NSSize(width:390,height:367)
        window.setContentSize(mainSize)
        window.contentMinSize=mainSize
        window.contentMaxSize=mainSize
        window.isReleasedWhenClosed=false
        window.delegate=self
        chatChanges=m.$chat.removeDuplicates().dropFirst().sink { [weak self] open in
            DispatchQueue.main.async {
                guard let self,self.m.chat==open else{return}
                self.syncChat(focus:open)
            }
        }
        backgroundDrag=m.$choosingContext.map { !$0 }.assign(to:\.isMovableByWindowBackground,on:window)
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
        // Restore the other entry point before hiding either icon.
        if showIcon && status?.isVisible == false {status.isVisible=true}
        let policy:NSApplication.ActivationPolicy = m.hideDockIcon ? .accessory:.regular
        if NSApp.activationPolicy() != policy {
            let active=NSApp.keyWindow
            let wasKey=NSApp.isActive && active != nil && (active===window || active===chatWindow)
            let canHide=window.canHide
            window.canHide=false
            defer {window.canHide=canHide}
            guard NSApp.setActivationPolicy(policy) else {
                m.setHideDockIcon(NSApp.activationPolicy() == .accessory)
                m.showNotice("无法切换程序坞图标")
                return
            }
            if wasKey && policy == .accessory {
                // AppKit resigns the key window asynchronously when the Dock icon disappears.
                let changedAt=ProcessInfo.processInfo.systemUptime
                DispatchQueue.main.asyncAfter(deadline:.now()+0.07) { [weak self] in
                    guard let self,!quitting,m.hideDockIcon,window.isVisible,window.isOnActiveSpace,
                          !window.isMiniaturized,!NSApp.isHidden,NSApp.keyWindow==nil else{return}
                    // Respect a click or keyboard switch to another app during the transition.
                    let elapsed=ProcessInfo.processInfo.systemUptime-changedAt
                    let input:[CGEventType]=[.leftMouseDown,.rightMouseDown,.otherMouseDown,.keyDown]
                    guard input.allSatisfy({CGEventSource.secondsSinceLastEventType(.combinedSessionState,eventType:$0)>=elapsed}) else{return}
                    NSApp.activate()
                    (active?.isVisible==true ? active:window)?.makeKeyAndOrderFront(nil)
                }
            } else if wasKey {active?.makeKeyAndOrderFront(nil)}
        }
        if let status {
            if !showIcon && status.isVisible {status.isVisible=false}
            let image=m.displayPhase == .ready ? MenuBarIcon.running : MenuBarIcon.idle
            if status.button?.image !== image {status.button?.image=image}
            let tooltip="Glimmer"+(m.idleStatus.map{" · "+$0} ?? "")
                + (m.access == nil ? "":" · 网络共享中")
                + (m.oneSharing.access == nil ? "":" · Glimmer One 共享中")
            if status.button?.toolTip != tooltip {status.button?.toolTip=tooltip}
        }
        let title:String
        switch m.displayPhase {
        case .off: title="启动模型"
        case .starting, .loading: title="正在加载"
        case .ready: title=m.borrowed ? "断开连接":"停止模型"
        case .stopping: title="正在停止"
        }
        let tip=m.displayPhase == .loading ? "取消加载" : nil
        for item in modelItems where item.title != title || item.toolTip != tip {
            item.title=title
            item.toolTip=tip
            item.isEnabled=m.displayPhase != .stopping
        }
        let checked:NSControl.StateValue=m.currentShare.access == nil ? .off : .on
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
    @objc func toggle(){
        guard m.phase == .off else{m.stop();return}
        if m.selected == nil {
            m.page=nil;m.choosingContext=false;m.browsing=true
        } else {m.start()}
        show()
    }
    @objc func show(){
        NSApp.activate(ignoringOtherApps:true)
        window.makeKeyAndOrderFront(nil)
        syncChat()
    }
    private func hideChat(){
        guard let child=chatWindow else{return}
        let wasKey=child.isKeyWindow
        if child.parent===window {window.removeChildWindow(child)}
        child.orderOut(nil)
        if wasKey && NSApp.isActive && window.isVisible {window.makeKey()}
    }
    private func syncChat(focus:Bool=false){
        if !m.chat {
            hideChat()
            chatWindow=nil
            if m.notice?.text==chatSpaceHint {m.notice=nil}
            return
        }
        guard window.isVisible,!window.isMiniaturized,let screen=window.screen else{return}
        let frame=window.frame
        let top=frame.minY-12
        let height=min(300,floor(top-screen.visibleFrame.minY))
        guard height>=160 else{
            hideChat()
            if focus {m.showNotice(chatSpaceHint)}
            return
        }
        if m.notice?.text==chatSpaceHint {m.notice=nil}
        let rect=NSRect(x:frame.minX,y:top-height,width:frame.width,height:height)
        if chatWindow==nil {
            let child=NSWindow(contentRect:rect,styleMask:[.titled,.fullSizeContentView],backing:.buffered,defer:false)
            child.title="本地对话";child.titleVisibility = .hidden;child.titlebarAppearsTransparent=true
            for button in [NSWindow.ButtonType.closeButton,.miniaturizeButton,.zoomButton] {
                child.standardWindowButton(button)?.isHidden=true
            }
            child.isReleasedWhenClosed=false;child.isMovable=false;child.isExcludedFromWindowsMenu=true
            child.isOpaque=false;child.backgroundColor = .clear;child.appearance=window.appearance
            child.animationBehavior = .none
            let host=NSHostingView(rootView:ChatPanel(m:m))
            host.sizingOptions=[]
            host.autoresizingMask=[.width,.height]
            child.contentView=host
            chatWindow=child
        }
        guard let child=chatWindow else{return}
        if child.frame != rect {child.setFrame(rect,display:true)}
        if child.parent !== window {window.addChildWindow(child,ordered:.above)}
        if focus {child.makeKeyAndOrderFront(nil)}
        else if !child.isVisible {child.orderFront(nil)}
    }
    func windowDidMove(_ notification:Notification){syncChat()}
    func windowDidResize(_ notification:Notification){syncChat()}
    func windowDidChangeScreen(_ notification:Notification){syncChat()}
    func applicationDidChangeScreenParameters(_ notification:Notification){if window != nil {syncChat()}}
    func windowWillClose(_ notification:Notification){hideChat()}
    func windowWillMiniaturize(_ notification:Notification){hideChat()}
    func windowDidDeminiaturize(_ notification:Notification){syncChat()}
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
app.setActivationPolicy(delegate.m.hideDockIcon ? .accessory:.regular)
app.run()
withExtendedLifetime(delegate){} }}
