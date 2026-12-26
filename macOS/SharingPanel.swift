import SwiftUI
import AppKit

// Keep the hit target fixed. Stretch the visual only, with the far end anchored.
private struct GlimmerSwitch: View {
    let label:String
    @Binding var isOn: Bool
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
        .opacity(enabled ? 1 : 0.52)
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

struct SettingsPanel: View {
    @ObservedObject var m:Model
    private let rowHeight:CGFloat = 56
    private let rowGap:CGFloat = 10
    private enum Detail:String {case idle="智能休眠",unified="统一接入"}
    @State private var detail:Detail?

    private func back() {
        if detail != nil {detail=nil}
        else {m.page = .navigation}
    }

    var body:some View {
        VStack(spacing:detail == nil ? 14:16) {
            HStack {
                Text(detail?.rawValue ?? "设置").centeredText(.modelTitle)
                Spacer()
                if detail == nil {
                    RefreshButton(title:"检查更新"){m.checkUpdates?()}
                        .font(.system(size:14,weight:.medium)).foregroundStyle(.primary.opacity(0.75))
                }
                Button(action:back) {
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                        .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction)
                    .accessibilityLabel(detail == nil ? "返回功能":"返回设置")
            }
            ScrollView {
                VStack(spacing:rowGap) {
                    row("power","开机自启","登录系统后打开 Glimmer",
                        Binding(get:{m.launchAtLogin},set:m.setLaunchAtLogin))
                        .disabled(m.loginBusy).scrollEntry()
                    row("plug-zap","自动连接","打开软件时启动上次选择的模型",
                        Binding(get:{m.autoConnect},set:m.setAutoConnect))
                        .scrollEntry()
                    row("eye-off","隐藏菜单栏图标","关闭窗口后可从程序坞重新打开",
                        Binding(get:{m.hideMenuBarIcon},set:m.setHideMenuBarIcon))
                        .scrollEntry()
                    row("dock","隐藏程序坞图标","关闭窗口后可从菜单栏重新打开",
                        Binding(get:{m.hideDockIcon},set:m.setHideDockIcon))
                        .scrollEntry()
                    row("arrow.clockwise","自动检查更新","发现新版本时提醒我",
                        Binding(get:{m.autoCheckUpdates},set:m.setAutoCheckUpdates))
                        .scrollEntry()
                    row("moon",Detail.idle.rawValue,"空闲 \(m.idleMinutes) 分钟后释放内存",
                        Binding(get:{m.idleEnabled},set:m.setIdleEnabled)) {detail = .idle}
                        .scrollEntry()
                    row("link",Detail.unified.rawValue,"切换模型时沿用本机地址和别名",
                        Binding(get:{m.unifiedAccess},set:m.setUnifiedAccess)) {detail = .unified}
                        .scrollEntry()
                }.coordinateSpace(name:"entryList")
            }.scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight:m.chat ? .infinity : 4*rowHeight+3*rowGap)
            // Keep the list mounted so returning restores its exact scroll position.
            .opacity(detail == nil ? 1:0).disabled(detail != nil)
            .allowsHitTesting(detail == nil).accessibilityHidden(detail != nil)
            .overlay(alignment:.top) {
                if detail == .idle {idleOptions}
                else if detail == .unified {UnifiedDetails(m:m)}
            }
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .onExitCommand(perform:back)
    }

    private var disclosure:some View {
        Image(systemName:"chevron.right").font(.system(size:10,weight:.semibold))
            .foregroundStyle(.secondary).frame(width:16,height:16).accessibilityHidden(true)
    }

    private var idleOptions:some View {
        VStack(spacing:0) {
            ForEach(Model.idleChoices,id:\.self) { minutes in
                let active=m.idleMinutes==minutes
                if minutes != Model.idleChoices.first {Divider()}
                Button {
                    m.setIdleMinutes(minutes)
                    detail=nil
                } label:{
                    HStack {
                        spacedText("\(minutes) 分钟").centeredText(.glimmer(14,500),lift:0.5)
                        Spacer()
                        if active {
                            Image(systemName:"checkmark").font(.system(size:14,weight:.semibold))
                                .accessibilityHidden(true)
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
                if ["arrow.clockwise","moon","link"].contains(icon) {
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
        }.frame(height:rowHeight).contentShape(Rectangle())
    }

    private func row(_ icon:String,_ title:String,_ detail:String,_ value:Binding<Bool>,open:(()->Void)?=nil)->some View {
        HStack(spacing:0) {
            Button(action:open ?? {value.wrappedValue.toggle()}) {
                HStack(spacing:0) {
                    label(icon,title,detail)
                    if open != nil {disclosure.padding(.trailing,5)}
                }
            }.buttonStyle(QuietButton()).accessibilityHidden(open==nil)
                .accessibilityLabel(title+"详情")
            GlimmerSwitch(label:title,isOn:value).accessibilityHint(detail)
        }
        .padding(.leading,16).padding(.trailing,8).haloSurface(HaloShape.row)
    }
}

private struct UnifiedDetails: View {
    @ObservedObject var m:Model
    @State private var copied:(text:String,id:UUID)?

    var body:some View {
        VStack(spacing:16) {
            HStack(spacing:10) {
                Image(systemName:"link").font(.system(size:16))
                    .foregroundStyle(m.unifiedAccess ? accent:.secondary)
                Text("启用接入").centeredBody(500)
                Spacer(minLength:0)
                GlimmerSwitch(label:"启用接入",isOn:Binding(get:{m.unifiedAccess},set:m.setUnifiedAccess))
            }
            .padding(.horizontal,16).frame(height:60).haloSurface(HaloShape.row)
            VStack(spacing:0) {
                row("本机 API",m.unifiedPort.map{"http://127.0.0.1:\($0)/v1"})
                Divider()
                row("模型 ID","Glimmer Current")
            }
            .padding(.horizontal,16).haloSurface(HaloShape.row)
        }
        .onChange(of:m.unifiedAccess) { _,_ in copied=nil }
        .task(id:copied?.id) {
            guard copied != nil else{return}
            do {try await Task.sleep(for:.milliseconds(1500))} catch {return}
            copied=nil
        }
    }

    private func row(_ title:String,_ value:String?)->some View {
        ConnectionField(title:title,value:m.unifiedAccess ? value:nil,
                        placeholder:m.unifiedAccess ? "启动模型后可复制":"—",copied:copied?.text==value,height:75) {
            guard m.unifiedAccess,let value else{return}
            NSPasteboard.general.clearContents()
            if NSPasteboard.general.setString(value,forType:.string) {copied=(value,UUID())}
        }
    }
}

struct SharingPanel: View {
    @ObservedObject var m: Model
    @State private var copied: String?
    @State private var feedback: Task<Void, Never>?
    @State private var copyingKey = false
    @State private var confirmReset = false
    @State private var didReset = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("网络共享").centeredText(.modelTitle)
                Spacer()
                Button { m.page = nil } label: {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary).frame(width: 26, height: 26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            HStack(spacing: 10) {
                Image(systemName: "globe").font(.system(size: 16))
                    .foregroundStyle(m.access != nil ? accent : .secondary)
                Text("启用共享").centeredBody(500)
                Spacer(minLength: 0)
                GlimmerSwitch(label:"启用共享",isOn: Binding(get: { m.shareEnabled }, set: m.setSharing))
                    .id(m.selected?.id).disabled(m.selected == nil)
                Divider().frame(height: 16)
                Button { confirmReset = true } label: {
                    Text(m.resettingKey ? "重置中" : didReset ? "已重置" : "重置密钥")
                        .centeredBody(500)
                        .foregroundStyle(accent).frame(width: 56, height: 32).contentShape(Rectangle())
                }
                .buttonStyle(QuietButton()).disabled(m.resettingKey)
                .alert("重置访问密钥？", isPresented: $confirmReset) {
                    Button("取消", role: .cancel) {}
                    Button("重置密钥", role: .destructive) { m.resetShareKey() }
                } message: {
                    Text("旧密钥将立即失效，共享中的对话会断开。其他设备需要更新密钥。")
                }
            }
            .padding(.horizontal, 16).frame(height: 60)
            .haloSurface(HaloShape.row)

            VStack(spacing: 0) {
                row("API 地址", m.access?.url)
                Divider()
                row("模型 ID", m.access?.model, modelID:true, placeholder: m.showSharedModelLoading ? "加载中" : "—")
                Divider()
                if m.needsShareAuthorization {
                    Button(action:m.authorizeSharing) {
                        HStack {
                            Text("访问密钥").centeredBody(500)
                            Spacer()
                            Text("授权恢复共享").centeredBody(500).foregroundStyle(accent)
                        }.frame(height:50).contentShape(Rectangle())
                    }.buttonStyle(QuietButton()).disabled(m.resettingKey)
                } else {
                    row("访问密钥", m.access == nil ? nil : CopyLabel.mask, secret: true)
                }
            }
            .padding(.horizontal, 16)
            .haloSurface(HaloShape.row)
            .overlay(alignment:.bottom) {
                // Use the existing space below the card without changing the panel's size.
                spacedText(m.shareStatus).centeredText(.glimmer(12),lift:0.5)
                    .foregroundStyle(.secondary).lineLimit(1)
                    .frame(maxWidth:.infinity).frame(height:50).offset(y:50)
                    .allowsHitTesting(false)
            }
        }
        .padding(.horizontal, 23).padding(.top, 6).padding(.bottom, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onExitCommand { m.page = nil }
        .onDisappear { feedback?.cancel() }
        .onChange(of: m.access != nil) { _,_ in copied = nil }
        .onChange(of: m.keyRevision) { _,_ in showFeedback(reset: true) }
    }

    private func showFeedback(_ field: String? = nil, reset: Bool = false) {
        feedback?.cancel()
        copied = field
        didReset = reset
        feedback = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if !Task.isCancelled { copied = nil; didReset = false }
        }
    }

    private func copy(_ text:String,_ title:String) {
        NSPasteboard.general.clearContents()
        if NSPasteboard.general.setString(text, forType:.string) {showFeedback(title)}
    }

    private func row(_ title: String, _ value: String?, secret: Bool = false, modelID:Bool=false, placeholder: String = "—") -> some View {
        ConnectionField(title:title,value:value,placeholder:placeholder,copied:copied==title,modelID:modelID) {
            guard let value, m.access != nil, !m.resettingKey, !copyingKey else { return }
            if !secret {copy(value,title);return}
            copyingKey = true
            Task { @MainActor in
                defer { copyingKey = false }
                guard let key = await m.shareKeyForCopy(), m.page == .sharing else {return}
                copy(key,title)
            }
        }.disabled(m.resettingKey)
    }
}

private struct ConnectionField: View {
    let title:String
    let value:String?
    let placeholder:String
    let copied:Bool
    var modelID=false
    var height:CGFloat=50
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
            .frame(height:height).contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(dimWhenDisabled: false)).disabled(value == nil)
        .accessibilityLabel("复制" + title).help("复制" + title)
    }
}
