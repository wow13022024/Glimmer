import SwiftUI
import Combine

// Keep both hosting views mounted when AppKit briefly changes the key window.
struct LauncherSurface<Content:View>:View {
    let content:Content
    let glass:PanelGlass
    @Environment(\.appearsActive) private var active
    var body:some View {
        content.environment(glass).environment(\.appearsActive,active || glass.holdActiveAppearance)
    }
}

// A single key window keeps the title bar, shadow and field editor active in both panels.
@MainActor final class LauncherWindow:NSWindow {
    private static let mainSize=NSSize(width:390,height:367)
    private static let chatSize=NSSize(width:mainSize.width,height:350)
    private static let expandedHeight=mainSize.height+12+chatSize.height
    let mainPanel:NSView
    private(set) var chatPanel:NSView?
    private let mainGlass=PanelGlass(),chatGlass=PanelGlass()
    private var glassChanges:AnyCancellable?
    private var chatChanges:AnyCancellable?
    private var backingChanges:AnyCancellable?
    private var screenChanges:AnyCancellable?
    private var iconFocus:AnyCancellable?
    private var iconChange:(start:TimeInterval,canHide:Bool)?

    fileprivate func endIconChange() {
        guard let change=iconChange else{return}
        iconFocus=nil
        iconChange=nil
        canHide=change.canHide
        mainGlass.holdActiveAppearance=false
        chatGlass.holdActiveAppearance=false
    }

    func applyActivationPolicy(_ policy:NSApplication.ActivationPolicy)->Bool {
        endIconChange()
        guard NSApp.isActive,isKeyWindow,!isMiniaturized,isVisible else{return NSApp.setActivationPolicy(policy)}
        let start=ProcessInfo.processInfo.systemUptime
        iconChange=(start,canHide)
        canHide=false
        mainGlass.holdActiveAppearance=true
        chatGlass.holdActiveAppearance=true
        let center=NotificationCenter.default
        iconFocus=center.publisher(for:NSWindow.didResignKeyNotification,object:self)
            .merge(with:center.publisher(for:NSApplication.didResignActiveNotification,object:NSApp))
            .receive(on:DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self,iconChange?.start==start else{return}
                let elapsed=ProcessInfo.processInfo.systemUptime-start
                let inputs:[CGEventType]=[.leftMouseDown,.rightMouseDown,.otherMouseDown,.keyDown]
                guard elapsed<0.2,isVisible,isOnActiveSpace,!isMiniaturized,!NSApp.isHidden,
                      NSApp.keyWindow==nil || NSApp.keyWindow===self,
                      inputs.allSatisfy({CGEventSource.secondsSinceLastEventType(.combinedSessionState,eventType:$0)>=elapsed})
                else{endIconChange();return}
                guard !NSApp.isActive || !isKeyWindow else{return}
                iconFocus=nil
                if !NSApp.isActive {NSApp.activate()}
                if !isKeyWindow {makeKey()}
            }
        guard NSApp.setActivationPolicy(policy) else{endIconChange();return false}
        // Cancel a pending activation yield without reordering the window.
        if NSApp.isActive {NSApp.activate()}
        // Expiry only releases protection. Never bring the window forward on a timer.
        DispatchQueue.main.asyncAfter(deadline:.now()+0.2) { [weak self] in
            guard self?.iconChange?.start==start else{return}
            self?.endIconChange()
        }
        return true
    }

    // A screen may still intersect the conversation but no longer contain the launcher.
    static func recoveryTopLeft(_ frame:NSRect,in areas:[NSRect])->NSPoint? {
        let panel=NSRect(x:frame.minX,y:frame.maxY-mainSize.height,width:frame.width,height:mainSize.height)
        guard let target=areas.first(where:{!$0.isEmpty}),
              areas.allSatisfy({panel.intersection($0).isEmpty}) else{return nil}
        return NSPoint(x:target.minX+max(0,floor((target.width-panel.width)/2)),
                       y:target.maxY-max(0,floor((target.height-panel.height)/2)))
    }

    func recoverIfOffscreen() {
        guard isVisible,!isMiniaturized,
              let point=Self.recoveryTopLeft(frame,in:NSScreen.screens.map(\.visibleFrame)) else{return}
        setFrameTopLeftPoint(point)
    }

    private func updateGlass() {
        guard #available(macOS 26,*) else{return}
        // A chat extending below the screen must not change the main panel.
        let screens=NSScreen.screens.map(\.frame)
        mainGlass.update(convertToScreen(mainPanel.convert(mainPanel.bounds,to:nil)),screens:screens)
        if let chatPanel {
            chatGlass.update(convertToScreen(chatPanel.convert(chatPanel.bounds,to:nil)),screens:screens)
        }
    }

    override func sendEvent(_ event:NSEvent) {
        // A held Escape must not dismiss the page that the first key press revealed.
        if event.type == .keyDown,event.isARepeat,event.charactersIgnoringModifiers=="\u{1b}" {return}
        super.sendEvent(event)
    }

    private static func panel<Content:View>(_ content:Content,size:NSSize)->NSView {
        let container=NSView(frame:NSRect(origin:.zero,size:size))
        container.wantsLayer=true
        container.layer?.cornerCurve = .continuous
        container.layer?.cornerRadius=18
        container.layer?.masksToBounds=true
        let host=NSHostingView(rootView:content)
        host.sizingOptions=[]
        host.frame=container.bounds
        host.autoresizingMask=[.width,.height]
        container.addSubview(host)
        return container
    }

    init(model:Model) {
        mainPanel=Self.panel(LauncherSurface(content:Panel(m:model),glass:mainGlass),size:Self.mainSize)
        super.init(contentRect:NSRect(origin:.zero,size:Self.mainSize),
                   styleMask:[.titled,.closable,.miniaturizable,.fullSizeContentView],backing:.buffered,defer:false)
        isOpaque=false;backgroundColor = .clear;hasShadow=true
        appearance=NSAppearance(named:.darkAqua);title="Glimmer";titleVisibility = .hidden;titlebarAppearsTransparent=true
        contentMinSize=Self.mainSize
        contentMaxSize=NSSize(width:Self.mainSize.width,height:Self.expandedHeight)
        isReleasedWhenClosed=false
        mainPanel.autoresizingMask=[.minYMargin]
        contentView?.addSubview(mainPanel)
        glassChanges=NotificationCenter.default.publisher(for:NSWindow.didMoveNotification,object:self)
            .merge(with:NotificationCenter.default.publisher(for:NSWindow.didChangeScreenNotification,object:self))
            .sink { [weak self] _ in self?.updateGlass() }
        updateGlass()
        // Never constrain normal dragging, including when the chat extends below the display.
        screenChanges=NotificationCenter.default.publisher(for:NSApplication.didChangeScreenParametersNotification)
            .merge(with:NotificationCenter.default.publisher(for:NSWindow.didDeminiaturizeNotification,object:self),
                   NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.didWakeNotification))
            .receive(on:DispatchQueue.main)
            .sink { [weak self] _ in
                self?.recoverIfOffscreen()
                self?.updateGlass()
            }
        // The frame can remain identical when crossing from a Retina display
        // to a 1x monitor. Refresh both panel edges and their shared shadow.
        backingChanges=NotificationCenter.default.publisher(for:NSWindow.didChangeBackingPropertiesNotification,object:self)
            .map { [weak self] _ in self?.backingScaleFactor }
            .prepend(backingScaleFactor)
            .removeDuplicates().dropFirst()
            .sink { [weak self] _ in
                guard let self else{return}
                self.mainPanel.needsDisplay=true
                self.chatPanel?.needsDisplay=true
                self.invalidateShadow()
            }
        chatChanges=model.$chat.removeDuplicates().receive(on:DispatchQueue.main).sink { [weak self] open in
            guard let self,model.chat==open,open != (chatPanel != nil) else{return}
            if let chatPanel {
                if let view=firstResponder as? NSView,view.isDescendant(of:chatPanel) {makeFirstResponder(nil)}
                chatPanel.removeFromSuperview()
                self.chatPanel=nil
            }
            // Anchor the upper panel even if the conversation extends off screen.
            let height=open ? Self.expandedHeight : Self.mainSize.height
            setFrame(NSRect(x:frame.minX,y:frame.maxY-height,width:frame.width,height:height),display:false)
            if open {
                let chat=Self.panel(LauncherSurface(content:ChatPanel(m:model),glass:chatGlass),size:Self.chatSize)
                contentView?.addSubview(chat)
                chatPanel=chat
            }
            contentView?.layoutSubtreeIfNeeded()
            updateGlass()
            invalidateShadow()
            displayIfNeeded()
        }
    }
}

@MainActor final class Delegate:NSObject,NSApplicationDelegate {
    let m=Model()
    #if !DEBUG
    private lazy var updates=AppUpdates(model:m)
    #endif
    var window:LauncherWindow!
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
        let source=m.$selected.combineLatest(m.$models)
            .map {selected,models in selected.flatMap {$0.readsOpenCode(in:models) ? $0.name:nil}}
            .removeDuplicates()
        usageUpdates=source.combineLatest(m.$page,visible)
            .map {name,page,shown in UsageSchedule(name:name,visible:shown && page == .usage)}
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
        m.enableRouting()
        window=LauncherWindow(model:m)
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
        // Populate the menu item before exposing it, then switch the Dock policy.
        if let status,showIcon {
            let image=m.displayPhase == .ready ? MenuBarIcon.running : MenuBarIcon.idle
            if status.button?.image !== image {status.button?.image=image}
            if !status.isVisible {status.isVisible=true}
        }
        let policy:NSApplication.ActivationPolicy = m.hideDockIcon ? .accessory:.regular
        if NSApp.activationPolicy() != policy {
            guard window.applyActivationPolicy(policy) else {
                m.setHideDockIcon(NSApp.activationPolicy() == .accessory)
                m.showNotice("无法切换程序坞图标")
                return
            }
        }
        if let status {
            if !showIcon && status.isVisible {status.isVisible=false}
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
        for item in modelItems where item.title != title || item.toolTip != tip || item.isEnabled != m.canToggleModel {
            item.title=title
            item.toolTip=tip
            item.isEnabled=m.canToggleModel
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
        guard m.canToggleModel else{return}
        guard m.phase == .off else{m.stop();return}
        if m.selected == nil {
            m.page=nil;m.choosingContext=false;m.browsing=true
        } else {m.start()}
        show()
    }
    @objc func show(){
        NSApp.activate(ignoringOtherApps:true)
        window.makeKeyAndOrderFront(nil)
        window.recoverIfOffscreen()
    }
    func applicationShouldHandleReopen(_ sender:NSApplication,hasVisibleWindows flag:Bool)->Bool{show();return true}
    func applicationWillTerminate(_ notification:Notification) {m.cleanChatSession()}
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply{
        window?.endIconChange()
        m.disableRouting()
        if m.phase != .off {quitting=true;m.pending=nil;m.stop(releaseControl:false);return .terminateLater}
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
