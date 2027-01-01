import SwiftUI
import AppKit

// Keep the hit target fixed. Stretch the visual only, with the far end anchored.
private struct GlimmerSwitch: View {
    let label:String
    @Binding var isOn: Bool
    var dimWhenDisabled = true
    @Environment(\.isEnabled) private var enabled
    @State private var translation: CGFloat?

    private let width: CGFloat = 40
    private let thumb: CGFloat = 18
    private let inset: CGFloat = 2
    private var travel: CGFloat { width - thumb - 2 * inset }

    private func position(_ delta: CGFloat) -> CGFloat {
        (isOn ? travel : 0) + delta
    }

    private func track(_ event: PressTracking.Event) {
        guard enabled else { translation = nil; return }
        switch event {
        case .press: break
        case .drag(let dx):
            translation = dx
        case .release(let dx):
            let x = position(dx)
            translation = nil
            guard x != travel / 2 else { return }
            let target = x > travel / 2
            if target != isOn { isOn = target }
        case .tap:
            translation = nil
            isOn.toggle()
        case .cancel:
            translation = nil
        }
    }

    var body: some View {
        let x = position(translation ?? 0)
        let clamped = min(travel, max(0, x))
        let progress = clamped / travel
        let over = x - clamped
        let pull = over / (abs(over) + 20)
        let spring = Animation.spring(response: 0.28, dampingFraction: 0.78)
        ZStack(alignment: .leading) {
            Capsule(style: .continuous).fill(Color(red: 105/255, green: 105/255, blue: 110/255))
            Capsule(style: .continuous).fill(Color(red: 52/255, green: 199/255, blue: 89/255))
                .opacity(progress)
            Capsule(style: .continuous).fill(.white)
                .frame(width: thumb, height: thumb)
                .shadow(color: .black.opacity(0.18), radius: 1.5, y: 1)
                .offset(x: inset + clamped)
        }
        .frame(width: width, height: thumb + 2 * inset)
        .scaleEffect(x: 1 + abs(pull) * 0.09, y: 1 - abs(pull) * 0.06)
        .offset(x: pull * width * 0.045)
        .animation(translation == nil ? spring : nil, value: x)
        .frame(width: 54, height: 32)
        .contentShape(Rectangle())
        .opacity(enabled || !dimWhenDisabled ? 1 : 0.52)
        .overlay { PressTracking(handle: track).allowsHitTesting(enabled) }
        .onChange(of: enabled) { _,_ in translation = nil }
        .focusable(true, interactions: .activate)
        .onKeyPress(keys: [.space, .return], phases: .down) { _ in
            guard enabled else { return .ignored }
            isOn.toggle()
            return .handled
        }
        .accessibilityRepresentation {
            Toggle(label, isOn: $isOn).toggleStyle(.switch)
        }
    }
}

// Keep the dimming layer inside the owning panel, including when chat is expanded.
struct PanelConfirmation:View {
    let title:String
    var warning:String?=nil
    let detail:String
    let action:String
    let identifier:String
    let panel:(LauncherWindow)->NSView?
    let cancel:()->Void
    let confirm:()->Void
    @State private var monitor:Any?

    var body:some View {
        ZStack {
            Button(action:cancel) {Color.black.opacity(0.28)}
                .buttonStyle(QuietButton()).accessibilityHidden(true)
            card
        }
        .ignoresSafeArea()
        .onAppear {
            guard monitor==nil else{return}
            monitor=NSEvent.addLocalMonitorForEvents(matching:[.scrollWheel,.keyDown]) { event in
                guard let window=(event.window ?? NSApp.keyWindow ?? NSApp.windows.first(where:{$0 is LauncherWindow && $0.isVisible})) as? LauncherWindow,
                      let view=panel(window) else{return event}
                if event.type == .keyDown {
                    guard event.keyCode==53 else{return event}
                    if !event.isARepeat {cancel()}
                    return nil
                }
                let point=event.window == nil ? window.convertPoint(fromScreen:event.locationInWindow) : event.locationInWindow
                guard event.scrollingDeltaY != 0,view.bounds.contains(view.convert(point,from:nil)) else{return event}
                cancel()
                return nil
            }
        }
        .onDisappear {
            if let monitor {NSEvent.removeMonitor(monitor)}
            monitor=nil
        }
        .onReceive(NotificationCenter.default.publisher(for:NSWindow.didResignKeyNotification)) { note in
            if note.object is LauncherWindow {cancel()}
        }
    }

    private var card:some View {
        VStack(spacing:6) {
            Text(title).centeredText(.glimmer(14,600))
            if let warning {Text(warning).centeredBody()}
            Text(detail).centeredBody().foregroundStyle(.secondary)
            HStack(spacing:10) {
                Button(action:cancel) {
                    Text("取消").centeredBody(600).frame(maxWidth:.infinity,minHeight:34)
                        .haloSurface(HaloShape.control)
                }.keyboardShortcut(.cancelAction)
                Button(role:.destructive,action:confirm) {
                    Text(action).centeredBody(600).foregroundStyle(.black)
                        .frame(maxWidth:.infinity,minHeight:34)
                        .background(destructiveTint.opacity(0.88),in:HaloShape.control)
                        .haloSurface(HaloShape.control,tint:destructiveTint)
                }
            }.buttonStyle(QuietButton()).padding(.top,10)
        }.frame(width:224).padding(18)
        .background {
            HaloShape.panel.fill(Color(white:0.18).opacity(0.94))
                .haloSurface(HaloShape.panel)
                .shadow(color:.black.opacity(0.24),radius:16,y:6)
        }
        .contentShape(HaloShape.panel)
        .accessibilityElement(children:.contain)
        .accessibilityIdentifier(identifier)
        .accessibilityAddTraits(.isModal)
    }
}

struct SettingsPanel: View {
    @ObservedObject var m:Model
    private let rowHeight:CGFloat = 56
    private let rowGap:CGFloat = 10
    @State private var choosingIdle=false
    @State private var confirmingReset=false

    private func back() {
        if confirmingReset {confirmingReset=false}
        else if choosingIdle {choosingIdle=false}
        else {m.page = .navigation}
    }

    var body:some View {
        VStack(spacing:!choosingIdle ? 14:16) {
            HStack {
                HStack(spacing:8) {
                    Text("设置").centeredText(.modelTitle)
                    if choosingIdle {
                        Image(systemName:"chevron.right").font(.system(size:14,weight:.semibold))
                            .foregroundStyle(.secondary).accessibilityHidden(true)
                        Text("智能休眠").centeredText(.modelTitle)
                    }
                }.lineLimit(1).accessibilityElement(children:.combine)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button(action:back) {
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                        .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton(dimWhenDisabled:false)).keyboardShortcut(.cancelAction)
                    .accessibilityLabel(!choosingIdle ? "返回功能":"返回设置")
            }.disabled(confirmingReset)
            ScrollView {
                VStack(spacing:rowGap) {
                    row("power","开机自启","登录系统后打开 Glimmer",
                        Binding(get:{m.launchAtLogin},set:m.setLaunchAtLogin))
                        .disabled(m.loginBusy).scrollEntry()
                    row("plug-zap","自动连接","打开软件时启动上次选择的模型",
                        Binding(get:{m.autoConnect},set:m.setAutoConnect))
                        .scrollEntry()
                    row("link",LANAccess.alias,"切换模型时保持统一的模型 ID",
                        Binding(get:{m.unifiedAccess},set:m.setUnifiedAccess))
                        .scrollEntry()
                    row("eye-off","隐藏菜单栏图标","关闭窗口后可从程序坞重新打开",
                        Binding(get:{m.hideMenuBarIcon},set:m.setHideMenuBarIcon))
                        .scrollEntry()
                    row("dock","隐藏程序坞图标","关闭窗口后可从菜单栏重新打开",
                        Binding(get:{m.hideDockIcon},set:m.setHideDockIcon))
                        .scrollEntry()
                    row("moon","智能休眠","空闲 \(m.idleMinutes) 分钟后释放内存",
                        Binding(get:{m.idleEnabled},set:m.setIdleEnabled),open:{choosingIdle=true})
                        .scrollEntry()
                    resetRow.scrollEntry()
                    actionRow("doc.on.doc","Agent-Helper","复制模型接入与分组指令","复制"){m.copyAgentInfo()}
                        .scrollEntry()
                    row("arrow.down.circle","自动检查更新","发现新版本时提醒我",
                        Binding(get:{m.autoCheckUpdates},set:m.setAutoCheckUpdates),checkNow:{m.checkUpdates?()})
                        .scrollEntry()
                }.scrollEntries().disabled(confirmingReset)
                .onGeometryChange(for:CGFloat?.self) { $0.bounds(of:.scrollView)?.minY } action:{ _ in
                    if confirmingReset {confirmingReset=false}
                }
            }.scrollBounceBehavior(.basedOnSize)
            .frame(height:4*rowHeight+3*rowGap)
            // Keep the list mounted so returning restores its exact scroll position.
            .opacity(!choosingIdle ? 1:0).disabled(choosingIdle)
            .allowsHitTesting(!choosingIdle).accessibilityHidden(choosingIdle)
            .overlay(alignment:.top) {
                if choosingIdle {idleOptions}
            }
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .accessibilityHidden(confirmingReset)
        .overlay {
            if confirmingReset {
                PanelConfirmation(title:"重置所有模型的用量统计？",detail:"此操作无法撤销",
                                  action:"重置",identifier:"usageResetConfirmation",
                                  panel:{$0.mainPanel},cancel:{confirmingReset=false}) {
                    guard confirmingReset,m.page == .settings else{return}
                    confirmingReset=false
                    m.usage.reset()
                    m.showNotice("统计数据已重置")
                }
            }
        }
        .onExitCommand(perform:back)
    }

    // Both leading actions share a center relative to the switch, regardless of symbol width.
    private func accessory<Content:View>(_ content:Content)->some View {
        content.frame(width:26,height:26).padding(.trailing,5)
    }

    private var idleOptions:some View {
        VStack(spacing:0) {
            ForEach(Model.idleChoices,id:\.self) { minutes in
                let active=m.idleMinutes==minutes
                if minutes != Model.idleChoices.first {Divider()}
                Button {
                    m.setIdleMinutes(minutes)
                    choosingIdle=false
                } label:{
                    HStack {
                        spacedText("\(minutes) 分钟").centeredText(.glimmer(14,500),lift:0.5)
                        Spacer()
                        if active {
                            Image(systemName:"checkmark").font(.system(size:14,weight:.semibold))
                                .frame(width:38).accessibilityHidden(true)
                        }
                    }.foregroundStyle(active ? accent:Color.primary)
                        .frame(height:50).contentShape(Rectangle())
                }.buttonStyle(QuietButton()).accessibilityAddTraits(active ? .isSelected:[])
            }
        }.padding(.horizontal,16).haloSurface(HaloShape.row)
    }

    private func label(_ icon:String,_ title:String,_ detail:String)->some View {
        HStack(spacing:12) {
            Group {
                if ["arrow.down.circle","arrow.counterclockwise","moon","link","externaldrive","doc.on.doc"].contains(icon) {
                    Image(systemName:icon).font(.system(size:19,weight:.medium))
                }else{lucideIcon(icon,size:20)}
            }.foregroundStyle(accent)
                .frame(width:38,height:38).background(accent.opacity(0.11),in:HaloShape.control)
            let labels = VStack(alignment:.leading,spacing:2) {
                Text(title).centeredText(.glimmer(15,600))
                spacedText(detail).centeredText(.glimmer(12),lift:0.5).foregroundStyle(.secondary)
            }
            labels.lineLimit(1).truncationMode(.tail)
            .frame(minWidth:0,maxWidth:.infinity,alignment:.leading)
            #if DEBUG
            // Measure the full copy independently of the visible text's truncation.
            .background {
                labels.fixedSize().hidden().onGeometryChange(for:Bool.self) { proxy in
                    guard let column=proxy.bounds(of:.named("settingColumn")),column.width>0 else{return true}
                    return proxy.size.width<=column.width
                } action:{ fits in
                    assert(fits,"设置文案超宽，请精简名称或描述：\(title)")
                }
            }
            .coordinateSpace(name:"settingColumn")
            #endif
            .padding(.trailing,12)
        }.frame(height:rowHeight).scrollEntryContent().contentShape(Rectangle())
    }

    private var resetRow:some View {
        actionRow("arrow.counterclockwise","重置统计数据","清除所有模型的用量记录","重置"){confirmingReset=true}
    }

    private func actionRow(_ icon:String,_ title:String,_ detail:String,_ value:String,_ action:@escaping ()->Void)->some View {
        Button(action:action) {
            HStack(spacing:0) {
                label(icon,title,detail)
                Text(value).centeredBody(600).foregroundStyle(accent).frame(width:54)
            }.padding(.leading,16).padding(.trailing,8).contentShape(Rectangle())
                .haloSurface(HaloShape.row)
        }.buttonStyle(QuietButton(dimWhenDisabled:false))
        .accessibilityLabel(Text(title)).accessibilityValue(Text(value)).accessibilityHint(Text(detail))
    }

    private func row(_ icon:String,_ title:String,_ detail:String,_ value:Binding<Bool>,
                     open:(()->Void)?=nil,checkNow:(()->Void)?=nil)->some View {
        HStack(spacing:0) {
            Button(action:open ?? {value.wrappedValue.toggle()}) {
                HStack(spacing:0) {
                    label(icon,title,detail)
                    if open != nil {
                        accessory(Image(systemName:"chevron.right").font(.system(size:10,weight:.semibold))
                            .foregroundStyle(.secondary).accessibilityHidden(true))
                    }
                }
            }.buttonStyle(QuietButton(dimWhenDisabled:false)).accessibilityHidden(open==nil)
                .accessibilityLabel(title+"详情")
            if let checkNow {
                accessory(RefreshButton(title:"立即检查更新",refresh:checkNow)
                    .font(.system(size:14,weight:.medium)).foregroundStyle(accent))
            }
            GlimmerSwitch(label:title,isOn:value,dimWhenDisabled:false).accessibilityHint(detail)
        }
        .padding(.leading,16).padding(.trailing,8).haloSurface(HaloShape.row)
    }
}

struct SharingPanel: View {
    @ObservedObject var m:Model
    var body:some View {
        VStack(alignment:.leading,spacing:16) {
            HStack {
                Text("网络共享").centeredText(.modelTitle)
                Spacer()
                Button {m.page=nil} label:{
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                        .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            ShareControls(m:m,one:m.unifiedAccess).id(m.unifiedAccess)
        }
        .padding(.horizontal,23).padding(.top,6)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
        .onExitCommand {m.page=nil}
    }
}

private struct ShareControls:View {
    @ObservedObject var m:Model
    let one:Bool
    private var share:Model.ShareSession {one ? m.oneSharing:m.sharing}
    @State private var copied:String?
    @State private var feedback:Task<Void,Never>?
    @State private var copyingKey=false
    @State private var confirmReset=false
    @State private var didReset=false

    var body:some View {
        VStack(spacing:0) {
            HStack(spacing:10) {
                Image(systemName:"globe").font(.system(size:16))
                    .foregroundStyle(share.access != nil ? accent:.secondary)
                Text("启用共享").centeredBody(500)
                Spacer(minLength:0)
                GlimmerSwitch(label:"启用共享",isOn:Binding(get:{m.shareEnabled},set:{m.setSharing($0,one:one)}))
                    .id(one ? LANAccess.alias:m.selected?.id).disabled(!one && m.selected == nil)
                    .accessibilityHint(one ? "控制 Glimmer One 的局域网共享":"仅共享选中的模型")
                Divider().frame(height:16)
                Button {confirmReset=true} label:{
                    Text(share.resetting ? "重置中":didReset ? "已重置":"重置密钥")
                        .centeredBody(500).foregroundStyle(accent)
                        .frame(width:56,height:32).contentShape(Rectangle())
                }.buttonStyle(QuietButton(dimWhenDisabled:false)).disabled(share.resetting)
                .alert(one ? "重置 Glimmer One 密钥？":"重置访问密钥？",isPresented:$confirmReset) {
                    Button("取消",role:.cancel) {}
                    Button("重置密钥",role:.destructive) {m.resetShareKey(one:one)}
                } message:{
                    Text(one ? "旧密钥将立即失效，Glimmer One 的网络连接会断开。":"旧密钥将立即失效，共享中的对话会断开。")
                }
            }.padding(.horizontal,16).frame(height:60).haloSurface(HaloShape.row)
            .padding(.bottom,16)

            VStack(spacing:0) {
                row("本机 API",m.localAPIURL)
                Divider()
                TimelineView(.periodic(from:.now,by:5)) { _ in
                    row("网络 API",m.shareURL(one:one),placeholder:"未连接局域网")
                }
                Divider()
                row("模型 ID",one ? LANAccess.alias:m.sharedModelID,modelID:!one,placeholder:"未选择模型")
                Divider()
                row("访问密钥",CopyLabel.mask,secret:true)
            }
            .padding(.horizontal,16).haloSurface(HaloShape.row)
            spacedText(share.needsAuthorization ? "点击访问密钥恢复共享":m.shareStatus(share))
                .centeredText(.glimmer(12),lift:0.5).foregroundStyle(.secondary).lineLimit(1)
                .frame(maxWidth:.infinity,maxHeight:.infinity)
                .allowsHitTesting(false)
        }
        .onDisappear {feedback?.cancel()}
        .onChange(of:share.id) {_,_ in copied=nil}
        .onChange(of:share.keyRevision) {_,_ in showFeedback(reset:true)}
        .task(id:copyingKey) {
            guard copyingKey else{return}
            defer {copyingKey=false}
            guard let key=await m.shareKeyForCopy(one:one),!Task.isCancelled else{return}
            copy(key,"访问密钥")
        }
    }

    private func showFeedback(_ field:String?=nil,reset:Bool=false) {
        feedback?.cancel()
        copied=field
        didReset=reset
        feedback=Task { @MainActor in
            try? await Task.sleep(for:.milliseconds(1500))
            if !Task.isCancelled {copied=nil;didReset=false}
        }
    }

    private func copy(_ text:String,_ title:String) {
        NSPasteboard.general.clearContents()
        if NSPasteboard.general.setString(text,forType:.string) {showFeedback(title)}
    }

    private func row(_ title:String,_ value:String?,secret:Bool=false,modelID:Bool=false,placeholder:String="—")->some View {
        ConnectionField(title:title,value:value,placeholder:placeholder,copied:copied==title,modelID:modelID) {
            guard let value,!copyingKey else{return}
            if secret {copyingKey=true}
            else {copy(value,title)}
        }.disabled(secret && share.resetting)
    }
}

private struct ConnectionField: View {
    let title:String
    let value:String?
    let placeholder:String
    let copied:Bool
    var modelID=false
    let copy:()->Void

    var body:some View {
        Button(action:copy) {
            HStack(spacing: 7) {
                spacedText(title).font(.glimmer(13,500)).fixedSize()
                CopyLabel(text:value ?? placeholder,copied:value != nil && copied,modelID:modelID && value != nil)
                    .lineLimit(1)
                    .truncationMode(.middle).minimumScaleFactor(0.88)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .transaction { $0.animation = nil }
            }
            .foregroundStyle(.primary)
            .frame(height:42).contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(dimWhenDisabled: false)).disabled(value == nil)
        .accessibilityLabel("复制" + title).help("复制" + title)
    }
}
