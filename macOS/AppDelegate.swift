import SwiftUI
import Combine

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
        host.sizingOptions=[.preferredContentSize,.intrinsicContentSize]
        window=NSWindow(contentViewController:host)
        window.styleMask=[.titled,.closable,.miniaturizable,.fullSizeContentView]
        window.isOpaque=false;window.backgroundColor = .clear;window.hasShadow=true
        window.appearance=NSAppearance(named:.darkAqua);window.title="Glimmer";window.titleVisibility = .hidden;window.titlebarAppearsTransparent=true
        window.isReleasedWhenClosed=false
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
            let wasKey=window.isKeyWindow
            let canHide=window.canHide
            window.canHide=false
            defer {window.canHide=canHide}
            guard NSApp.setActivationPolicy(policy) else {
                m.setHideDockIcon(NSApp.activationPolicy() == .accessory)
                m.showNotice("无法切换程序坞图标")
                return
            }
            if wasKey {show()}
        }
        if let status {
            if !showIcon && status.isVisible {status.isVisible=false}
            let image=m.displayPhase == .ready ? MenuBarIcon.running : MenuBarIcon.idle
            if status.button?.image !== image {status.button?.image=image}
            let tooltip="Glimmer"+(m.idleStatus.map{" · "+$0} ?? "")+(m.access == nil ? "":" · 网络共享中")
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
    @objc func toggle(){
        guard m.phase == .off else{m.stop();return}
        if m.selected == nil {
            m.page=nil;m.choosingContext=false;m.browsing=true
        } else {m.start()}
        show()
    }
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
app.setActivationPolicy(delegate.m.hideDockIcon ? .accessory:.regular)
app.run()
withExtendedLifetime(delegate){} }}
