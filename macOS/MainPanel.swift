import SwiftUI

let accent = Color(red:1,green:0.73,blue:0.35)
let destructiveTint = Color(red:1,green:135.0/255,blue:120.0/255)

extension Model {
    var idleStatus:String? {
        guard displayPhase == .ready else{return nil}
        if waking {return "正在唤醒"}
        return sleeping ? "休眠中":nil
    }
}

// The model title and fitting badges do not change with each streamed token.
struct ModelHeader:View,Equatable {
    @Environment(\.displayScale) private var displayScale
    let m:Model
    let selected:LocalModel?
    let selectable:Bool

    static func ==(lhs:Self,rhs:Self)->Bool {
        lhs.m === rhs.m && lhs.selected==rhs.selected && lhs.selectable==rhs.selectable
    }

    var body:some View {
        GeometryReader { proxy in
            let labels=selected?.badges ?? ["点击刷新查找本机模型"]
            let title=selected?.displayTitle(labels) ?? "选择本机模型"
            let badges=ModelBadges(labels:labels.map{$0.uppercased()},width:proxy.size.width,scale:displayScale)
            VStack(alignment:.leading,spacing:13) {
                HStack {
                    Button{m.browsing=true}label:{
                        ModelName(title)
                            .centeredText(.modelTitle)
                            .foregroundStyle(Color.primary)
                            .lineLimit(1).truncationMode(.middle)
                            .frame(maxWidth:.infinity,alignment:.leading)
                            .contentShape(Rectangle())
                    }.buttonStyle(QuietButton(dimWhenDisabled:false)).disabled(!selectable)
                    .accessibilityLabel(title).accessibilityHint("打开本机模型列表")
                    RefreshIcon(m:m,progress:m.scanProgress)
                }.frame(height:26)
                badges
            }
        }.frame(height:26+13+24)
    }
}

struct Panel:View {
    fileprivate static let icon:NSImage = NSImage(contentsOf:Bundle.main.resourceURL!.appendingPathComponent("icon_128x128.png")) ?? NSApp.applicationIconImage
    @ObservedObject var m:Model
    @State private var copyEvent: (port: Int, id: UUID)?
    @State private var windowVisible=false
    private var choosing:Bool {m.browsing || m.choosingContext || m.page != nil}
    private var homeVisible:Bool {windowVisible && !choosing}
    private var navigating:Bool {m.page == .navigation}
    private var canOpenChat:Bool {
        m.phase == .ready || (m.selected?.isImage==true && m.hasChatContent)
    }
    private var actionTint:Color? {
        // A fast hand-off can finish before the loading label's debounce expires.
        let switching=m.pending != nil || (m.displayPhase != .off && (m.phase == .starting || m.phase == .loading))
        switch switching ? .loading:m.displayPhase {
        case .ready, .stopping:
            return m.borrowed ? nil : destructiveTint
        case .starting, .loading: return Color(red:1,green:165.0/255,blue:97.0/255)
        case .off: return accent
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
    private var wordmark:some View {
        Text("GLIMMER").tracking(0.6).centeredText(.modelTitle).frame(height:27)
    }
    private func pageButton(_ page:Model.Page,_ icon:String,_ title:String)->some View {
        Button {m.page=page} label:{
            lucideIcon(icon,size:15).foregroundStyle(.secondary)
                .frame(width:26,height:26).haloSurface(HaloShape.compact)
        }.buttonStyle(QuietButton()).accessibilityLabel(title).help(title)
    }
    private var header:some View {
        HStack(spacing:10){
            Button {m.page=navigating ? nil:.navigation} label:{
                Image(nsImage:Self.icon).resizable().frame(width:46,height:46).clipShape(HaloShape.control)
            }.buttonStyle(QuietButton())
            .accessibilityLabel(navigating ? "返回主界面":"选择界面")
            .help(navigating ? "返回主界面":"功能")
            VStack(alignment:.leading,spacing:3){
                wordmark
                Text("智能助手启动器").tracking(3.8).centeredText(.glimmer(11,500)).foregroundStyle(.secondary)
            }
            Spacer()
            if navigating {
                pageButton(.about,"book-open","关于软件")
                pageButton(.settings,"settings","设置")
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
                    ModelStatusLight(phase:m.displayPhase,resting:m.idleStatus != nil,
                                     active:homeVisible && m.processingRequest)
                    Text(m.idleStatus ?? m.displayPhase.rawValue).centeredText(.glimmer(12,500))
                        .accessibilityValue(m.processingRequest ? "正在处理请求":"")
                }.padding(.horizontal,11).frame(height:26).haloSurface(HaloShape.compact)
            }
        }
    }
    private var navigation:some View {
        ScrollView {
            VStack(spacing:14){
                PageCard(title:"网络共享",subtitle:"API 地址与访问密钥",artwork:"Share"){m.page = .sharing}
                    .frame(height:114).scrollEntry()
                PageCard(title:"用量统计",subtitle:"调用次数与 Token 用量",artwork:"Usage"){m.page = .usage}
                    .frame(height:114).scrollEntry()
            }.scrollEntries()
        }.scrollBounceBehavior(.basedOnSize)
        .onExitCommand {m.page=nil}
    }
    private var about:some View {
        let tea=m.page == .tea
        // The Escape shortcut can outlive a change between these two pages.
        let back={m.page = m.page == .tea ? .about:.navigation}
        return VStack(spacing:0) {
            HStack {
                Text(tea ? "请我喝茶":"关于软件").centeredText(.modelTitle)
                Spacer()
                Button(action:back) {
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                        .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction)
                    .accessibilityLabel(tea ? "返回关于软件":"返回功能")
            }
            Group {
                if tea {teaCode} else {aboutContent}
            }.frame(maxWidth:.infinity,maxHeight:.infinity)
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .onExitCommand(perform:back)
    }
    @ViewBuilder private var teaCode:some View {
        if let image=NSImage(named:"Tea.png"),image.isValid {
            VStack(spacing:14) {
                Image(nsImage:image).renderingMode(.original).resizable().interpolation(.high).scaledToFit()
                    .frame(width:208,height:208).padding(8).background(.white,in:HaloShape.row)
                    .accessibilityLabel("请我喝茶赞赏码").accessibilityHint("请使用另一台设备扫码")
                spacedText("扫码支持 感谢你的心意").centeredText(.glimmer(12),lift:0.5)
                    .foregroundStyle(.secondary).lineLimit(1).frame(height:18)
            }
        } else {
            Text("暂时无法显示赞赏码").centeredBody().foregroundStyle(.secondary)
        }
    }
    private static let feedbackAddress="mooebing@gmail.com"
    static func feedbackURL(version:String)->URL? {
        var mail=URLComponents()
        mail.scheme="mailto"
        mail.path=feedbackAddress
        let release=version.isEmpty ? "开发版":"v"+version
        mail.queryItems=[URLQueryItem(name:"subject",value:"【Glimmer】意见反馈 · macOS · "+release)]
        return mail.url
    }
    private func aboutButton(_ title:String,icon:String,iconSize:CGFloat=16,action:@escaping ()->Void)->some View {
        Button(action:action) {
            HStack(spacing:6) {
                lucideIcon(icon,size:iconSize).frame(width:16,height:16)
                Text(title).centeredBody(600).lineLimit(1)
            }.frame(maxWidth:.infinity).frame(height:44)
                .contentShape(HaloShape.control).haloSurface(HaloShape.control)
        }.buttonStyle(QuietButton())
    }
    private var aboutContent:some View {
        let version=Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? ""
        let project="github.com/wow13022024/Glimmer"
        let url="https://"+project
        func openProject() {
            guard let target=URL(string:url),NSWorkspace.shared.open(target) else {
                m.showNotice("无法打开项目地址")
                return
            }
        }
        return VStack(spacing:0) {
            Image(nsImage:Self.icon).resizable().frame(width:64,height:64)
                .clipShape(HaloShape.row).accessibilityHidden(true)
            wordmark.padding(.top,9)
            spacedText(version.isEmpty ? "开发版":"版本 "+version).centeredText(.glimmer(12),lift:0.5)
                .foregroundStyle(.secondary).frame(height:18).padding(.top,2)
            Button(action:openProject) {
                HStack(spacing:8) {
                    Text("项目地址").centeredBody(500).fixedSize()
                    spacedText(project).centeredText(.glimmer(12),lift:0.5)
                        .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        .frame(maxWidth:.infinity,alignment:.trailing)
                    lucideIcon("arrow-up-right",size:13)
                        .foregroundStyle(.secondary).frame(width:16,height:16)
                }.padding(.horizontal,16).frame(height:50)
                    .contentShape(Rectangle()).haloSurface(HaloShape.row)
            }.buttonStyle(QuietButton()).help(url).padding(.top,22)
            HStack(spacing:10) {
                aboutButton("项目地址",icon:"external-link",action:openProject).help(url)
                aboutButton("意见反馈",icon:"mail") {
                    guard let url=Self.feedbackURL(version:version),NSWorkspace.shared.open(url) else {
                        m.showNotice("请发邮件至 "+Self.feedbackAddress)
                        return
                    }
                }.help(Self.feedbackAddress)
                aboutButton("请我喝茶",icon:"coffee",iconSize:14) {m.page = .tea}
            }.padding(.top,10)
        }
    }
    private var modelButton:some View {
        let unavailable=m.selected == nil || (m.phase == .off && m.generating)
        // Keep the animated surface alive when changing the action cancels a held press.
        return ZStack {
            HaloShape.control.fill(actionTint?.opacity(0.88) ?? .clear)
                .haloSurface(HaloShape.control,tint:actionTint ?? Color.gray.opacity(0.3))
                .animation(.easeInOut(duration:0.28),value:actionTint)
            Button {
                guard m.canToggleModel else{return}
                if m.phase == .off { m.start() } else {m.stop()}
            } label:{
                HStack {
                    Group {
                        if m.displayPhase == .loading || m.displayPhase == .stopping {
                            if homeVisible {ModelProgressRing()} else {Color.clear}
                        }
                        else if m.displayPhase == .off {lucideIcon("play")}
                        else {lucideIcon("square",size:14)}
                    }.frame(width:16,height:16)
                    Text(actionTitle).centeredBody(600)
                    if m.idleStatus == nil,let start=m.readySince {
                        ModelRuntime(start:start,visible:homeVisible)
                    }
                }.frame(maxWidth:.infinity).frame(height:44).contentShape(HaloShape.control)
            }.buttonStyle(QuietButton(dimWhenDisabled:false))
            .id(m.selected?.id).id(m.displayPhase).id(m.borrowed)
            .accessibilityHint(m.displayPhase == .loading ? "点击取消加载" : "")
        }.frame(height:44)
        .animation(.easeInOut(duration:0.28)) { label in
            label.foregroundStyle(actionTint == nil ? Color.white : Color.black)
        }
        .disabled(unavailable || !m.canToggleModel)
        .opacity(unavailable && m.phase == .off ? 0.52:1)
        .help(m.displayPhase == .loading ? "点击取消加载" : "")
    }
    private var home:some View{
        VStack(spacing:18){
            VStack(alignment:.leading,spacing:13){
                ModelHeader(m:m,selected:m.selected,selectable:m.selectable).equatable()
                Divider()
                HStack {
                    Label {Text("上下文").centeredBody()} icon:{Image(systemName:"text.alignleft")}.foregroundStyle(.secondary)
                    Spacer()
                    if m.selected?.isImage == true {
                        Button {m.choosingContext=true} label:{
                            spacedText(m.imageSize.replacingOccurrences(of:"x",with:" × "))
                                .centeredBody(500).lineLimit(1)
                                .frame(width:116,height:26).haloSurface(HaloShape.compact)
                                .contentShape(Rectangle())
                        }.buttonStyle(QuietButton(dimWhenDisabled:false))
                            .disabled(!m.selectable)
                            .accessibilityLabel(m.selected?.isVideo==true ? "选择尺寸和时长":m.selected?.isH3Image==true ? "选择尺寸":"选择尺寸和步数")
                            .accessibilityValue(m.selected?.isVideo==true ? "\(m.imageSize) \(m.videoSeconds) 秒":m.imageSize)
                    } else if m.actualContext == nil && (m.selected?.backend == .mlx || m.selected?.backend == .basalt || m.selected?.backend == .compatible || m.controlledService != nil) {
                        Group {
                            if let max=m.selected?.maxContext {contextValue(Double(max)/1024,prefix:"引擎管理 · 最高 ")}
                            else {Text("引擎管理")}
                        }.centeredBody().foregroundStyle(.secondary)
                    } else if m.borrowed || m.controlledService != nil || (m.actualContext != nil && m.actualContext != m.contextTokens) {
                        Group {
                            if let actual=m.actualContext {contextValue(Double(actual)/1024)}
                            else {Text("已有服务")}
                        }.centeredBody().frame(minWidth:80)
                    } else {
                        ContextButton(value:m.selected == nil ? nil:m.context){m.choosingContext=true}.disabled(m.phase != .off || !m.selectable || m.selected == nil)
                    }
                }.font(.contextText).frame(height:26).id(m.selected?.id)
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
                modelButton
                Button{m.chat.toggle()}label:{
                    Label {Text(m.chat ? "收起":"对话").centeredBody()} icon:{
                        lucideIcon(m.chat ? "chevron-up":"message-square").offset(y:m.chat ? -0.5:-1)
                    }.frame(width:78,height:44).contentShape(Rectangle()).haloSurface(HaloShape.control)
                }.buttonStyle(QuietButton(dimWhenDisabled:false)).disabled(!canOpenChat && !m.chat).acceptChatClick()
                Button {m.page = .navigation} label:{
                    Label {Text("功能").centeredBody()} icon:{
                        lucideIcon("layout-grid").offset(y:-0.5)
                    }.frame(width:78,height:44).contentShape(Rectangle()).haloSurface(HaloShape.control)
                }.buttonStyle(QuietButton()).help("功能")
            }
        }
    }
    var body:some View{
        let covered=choosing && !navigating
        VStack(spacing:18){
            // Share one button between home and navigation. Reset its tracking
            // only when a full-page overlay hides or reveals the header.
            header.id(covered)
            home
                .opacity(navigating ? 0:1).allowsHitTesting(!navigating).accessibilityHidden(navigating)
                .overlay {if navigating {navigation}}
        }.padding(.horizontal,23).padding(.bottom,23).padding(.top,5).frame(width:390)
        .opacity(covered ? 0:1).allowsHitTesting(!covered).accessibilityHidden(covered)
        .overlay {
            if m.page == .about || m.page == .tea {about}
            else if m.page == .settings {SettingsPanel(m:m)}
            else if m.page == .usage {UsagePanel(book:m.usage,selected:m.selected,models:m.models,notify:m.showNotice){m.page=nil}}
            else if m.page == .sharing {SharingPanel(m:m)}
            else if !navigating,m.browsing {ModelBrowser(m:m,progress:m.scanProgress)}
            else if !navigating,m.choosingContext,let model=m.selected {
                if model.isImage {ImageContextBrowser(m:m)}
                else {
                    ContextBrowser(value:m.context,model:model,choose:{n in
                        guard m.phase == .off,model==m.selected,model.contexts.contains(n) else{return}
                        m.context=n
                        m.preferences.set(n,forKey:model.contextKey)
                        m.choosingContext=false
                    },close:{m.choosingContext=false})
                }
            }
        }
        .overlay(alignment:.top) {
            // Align with the 46 pt icon row, independent of the page.
            NoticeBanner(m:m).frame(height:46).padding(.top,5)
        }
        .background(WindowSurface(uniform:m.choosingContext))
        // The main view stays mounted behind other pages and when ordered out.
        // Keyboard focus alone must not stop updates in a visible launcher.
        .onAppear {
            windowVisible=NSApp.windows.contains {$0 is LauncherWindow && $0.occlusionState.contains(.visible)}
        }
        .onReceive(NotificationCenter.default.publisher(for:NSWindow.didChangeOcclusionStateNotification)) { note in
            if let window=note.object as? LauncherWindow {windowVisible=window.occlusionState.contains(.visible)}
        }
        .onChange(of:m.selectable) {_,selectable in
            // Chat and API activity can start while the user has a picker open.
            if !selectable {
                m.browsing=false
                m.choosingContext=false
            }
        }
        .scrollIndicators(.never)
        .font(.glimmer(13))
        .tracking(dataTracking)
    }
}

struct ChatPanel:View {
    @ObservedObject var m:Model
    @State private var writing=false
    @State private var followingReply=true
    @State private var scrollOrigin:CGFloat?
    @State private var confirmingClear:LocalModel?
    @State private var playingVideo:URL?
    private var canWrite:Bool {m.chat && m.phase == .ready && confirmingClear==nil}
    private var creating:Bool {m.selected?.isImage==true}
    private var attachments:Bool {m.selected?.canEditImage==true}

    private func headerIcon(_ name:String)->some View {
        Image(systemName:name).font(.system(size:11,weight:.semibold))
            .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
    }

    private func submit(){
        guard canWrite,!m.generating else{return}
        if creating,m.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {
            m.showNotice(m.selected?.isVideo==true ? "请输入视频描述":"请输入图片描述")
            return
        }
        m.send()
        writing=true
    }

    private var prompt:String {
        guard canWrite else{return "模型就绪后可输入"}
        if !creating {return "输入消息"}
        if m.selected?.isVideo==true {return m.imageInputs.isEmpty ? "输入视频描述":"输入画面变化要求"}
        if !m.imageInputs.isEmpty {return "输入修改要求"}
        return m.selected?.requiresImage==true ? "请先添加参考图":"输入图片描述"
    }

    var body:some View {
        VStack(spacing:14) {
            HStack(spacing:10) {
                Text("本地对话").centeredText(.glimmer(17,600))
                Spacer()
                Button {
                    if creating {confirmingClear=m.selected}
                    else {m.clearChat();writing=canWrite}
                } label:{
                    headerIcon("trash")
                }.disabled(m.generating || !m.hasChatContent).buttonStyle(QuietButton())
                    .accessibilityLabel("清空对话")
                    .id(m.selected?.conversationID).id(m.generating)
                    // A window-modal dialog dims the transparent gap between both panels.
                    .popover(item:$confirmingClear,arrowEdge:.bottom) {model in
                        VStack(spacing:10) {
                            Text(model.isVideo ? "清空此模型的对话和视频？":"清空此模型的对话和图片？").font(.glimmer(14,600))
                            if !model.isVideo,fm.fileExists(atPath:m.imageStore(model).legacyDirectory.path) {
                                Text("同时删除此模型的旧版图片记录")
                            }
                            Text("导入的原图和另存副本会保留").foregroundStyle(.secondary)
                            HStack(spacing:10) {
                                Button("取消"){confirmingClear=nil}.keyboardShortcut(.cancelAction)
                                Button("清空",role:.destructive) {
                                    confirmingClear=nil
                                    guard m.chat,model.conversationID==m.selected?.conversationID,!m.generating else{return}
                                    m.clearChat()
                                }.foregroundStyle(.red)
                            }.buttonStyle(.bordered).controlSize(.large).padding(.top,4)
                        }.padding(18).font(.glimmer(13))
                    }
                Button {m.chat=false} label:{
                    headerIcon("xmark")
                }.buttonStyle(QuietButton()).acceptChatClick().accessibilityLabel("收起对话")
            }.frame(height:26)
            ScrollViewReader{reader in
                ScrollView{
                    VStack(alignment:.leading,spacing:10){
                        ForEach(m.turns.indices,id:\.self){i in
                            let turn=m.turns[i]
                            if creating,let references=turn["references"] {
                                HStack(alignment:.top,spacing:8) {
                                    ChatImageGroup(urls:ImageStore.sources(references)).id(references)
                                    ChatAvatar(mine:true)
                                }.frame(maxWidth:.infinity,alignment:.trailing).scrollEntry()
                            } else if creating,let path=turn["image"] {
                                HStack(alignment:.top,spacing:8) {
                                    ChatAvatar(mine:false)
                                    ChatImageResult(m:m,url:URL(fileURLWithPath:path),writing:$writing,playing:$playingVideo)
                                        .id(path)
                                }.frame(maxWidth:.infinity,alignment:.leading).scrollEntry()
                            } else {
                                ChatBubble(text:turn["content"] ?? "",mine:turn["role"] == "user")
                                    .equatable().scrollEntry()
                            }
                        }
                        Color.clear.frame(height:1).id("end")
                            .onGeometryChange(for:Bool.self){proxy in
                                guard let viewport=proxy.bounds(of:.scrollView) else{return true}
                                return viewport.maxY >= proxy.size.height-1
                            } action:{followingReply=$0}
                    }.scrollEntries(origin:$scrollOrigin)
                }.overlay {
                    if m.turns.isEmpty {
                        Text("本次会话保留最近 \(Model.chatLimit) 条消息")
                            .foregroundStyle(.secondary).allowsHitTesting(false)
                    }
                }
                .onAppear{reader.scrollTo("end",anchor:.bottom)}
                .onChange(of:m.selected?.conversationID){_,_ in
                    confirmingClear=nil
                    playingVideo=nil
                    followingReply=true
                    scrollOrigin=nil
                    reader.scrollTo("end",anchor:.bottom)
                }
                .onChange(of:m.turns){old,new in
                    if let url=playingVideo,!new.contains(where:{$0["image"]==url.path}) {playingVideo=nil}
                    // Sending at the history limit replaces old messages without growing the list.
                    // A completed image also has empty text, but should not pull a reader back down.
                    let sent=new.last?["content"]=="" && new.last?["image"]==nil
                    if followingReply || new.count>old.count || sent {
                        if scrollOrigin != nil {scrollOrigin=nil}
                        reader.scrollTo("end",anchor:.bottom)
                    }
                }
            }
            HStack(spacing:0){
                if attachments {
                    // A press on the old attachment must not remove the next model's draft image.
                    ImageAttachmentButton(m:m,writing:$writing)
                        .id(m.selected?.conversationID).id(m.generating)
                }
                SpacedField(query:$m.draft,prompt:prompt,focus:$writing,pasteImage:attachments ? {ChatAttachment.paste($0,to:m)}:nil) {submit()}
                    .id(attachments).frame(height:19) // Keep the editor at its typing height even with a placeholder.
                    .offset(y:-0.5)
                    .padding(.leading,attachments ? 0:12).frame(maxWidth:.infinity,minHeight:40)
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
                .id(m.selected?.conversationID).id(m.generating)
                .accessibilityLabel(m.generating ? "停止生成":"发送")
            }.id(m.chatRevision).haloSurface(HaloShape.control).disabled(!canWrite)
            .task(id:canWrite){
                guard canWrite else{writing=false;return}
                await Task.yield()
                guard !Task.isCancelled,!m.browsing else{return}
                writing=true
            }
        }
        .padding(.horizontal,23).padding(.top,18).padding(.bottom,23)
        .background(WindowSurface(uniform:false))
        .ignoresSafeArea()
        .scrollIndicators(.never)
        .font(.glimmer(13)).tracking(dataTracking)
        .onReceive(NotificationCenter.default.publisher(for:NSWindow.didChangeOcclusionStateNotification)) { event in
            if playingVideo != nil,let window=event.object as? LauncherWindow,!window.occlusionState.contains(.visible) {
                playingVideo=nil
            }
        }
        .dropDestination(for:URL.self){urls,_ in
            guard canWrite,attachments,!m.generating,!urls.isEmpty else{return false}
            ChatAttachment.attach(urls,to:m)
            writing=true
            return true
        }
        .onExitCommand {
            if confirmingClear != nil {confirmingClear=nil}
            else if m.page==nil && !m.browsing && !m.choosingContext {m.chat=false}
        }
    }

    private struct ChatAvatar:View {
        let mine:Bool
        private static let userIcon=NSImage(named:"UserAvatar.svg").map {Image(nsImage:$0)}
            ?? Image(systemName:"person.crop.square.fill")
        var body:some View {
            let shape=RoundedRectangle(cornerRadius:8,style:.continuous)
            return (mine ? Self.userIcon : Image(nsImage:Panel.icon))
                .resizable().frame(width:32,height:32)
                .clipShape(shape).overlay(shape.strokeBorder(.white.opacity(0.16),lineWidth:0.5))
                .padding(.top,2).accessibilityHidden(true)
        }
    }

    private struct ChatBubble:View,Equatable {
        let text:String
        let mine:Bool
        var body:some View {
            let content=text.isEmpty ? "正在生成…":text
            let tint=mine ? Color(red:0.39,green:0.58,blue:1) : accent
            HStack(alignment:.top,spacing:8){
                if !mine {ChatAvatar(mine:false)}
                ChatText(text:content,mine:mine)
                    .fixedSize()
                    .accessibilityLabel(mine ? "我":"Glimmer").accessibilityValue(content)
                    .padding(.horizontal,11).padding(.vertical,9).frame(minHeight:36)
                    .background(tint.opacity(mine ? 0.20:0.12),in:HaloShape.control)
                    .haloSurface(HaloShape.control,tint:tint.opacity(0.10))
                if mine {ChatAvatar(mine:true)}
            }
            .padding(mine ? .leading:.trailing,22)
            .frame(maxWidth:.infinity,alignment:mine ? .trailing:.leading)
        }
    }
}

private struct NoticeBanner:View {
    @ObservedObject var m:Model
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @State private var hovering=false
    private var surface:some View {
        let shape=HaloShape.control
        let tint=Color(red:82/255,green:80/255,blue:84/255)
        return shape.fill(tint.opacity(opaque ? 1:0.56))
            .overlay(shape.fill(LinearGradient(stops:[
                .init(color:.white.opacity(0.13),location:0),
                .init(color:.clear,location:0.35),
                .init(color:.black.opacity(0.05),location:0.82),
                .init(color:.white.opacity(0.05),location:1)
            ],startPoint:.top,endPoint:.bottom)))
            .haloSurface(shape)
            .shadow(color:.black.opacity(0.22),radius:8,y:3)
    }

    var body:some View {
        ZStack {
            if let item=m.notice {
                Button {m.notice=nil} label:{
                    spacedText(item.text).centeredBody(500).lineLimit(1).fixedSize()
                        .foregroundStyle(.white).padding(.horizontal,16).frame(height:34)
                        .background {surface.allowsHitTesting(false)}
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

// Keep the same circle across state changes so tint and request pulses can
// finish independently, including when a request is stopped mid-pulse.
private struct ModelStatusLight:View {
    let phase:Phase
    let resting:Bool
    let active:Bool
    @State private var dim=false
    private var color:Color {
        if phase == .off {return .gray}
        return phase == .ready && !resting ? .green:.orange
    }
    var body:some View {
        Circle().fill(color)
            .animation(.easeInOut(duration:0.3),value:color)
            .opacity(dim ? 0.35:1)
            .frame(width:7,height:7).accessibilityHidden(true)
            .task(id:active) {
                guard active else {
                    withAnimation(.easeOut(duration:0.2)) {dim=false}
                    return
                }
                while !Task.isCancelled {
                    withAnimation(.easeInOut(duration:0.6)) {dim.toggle()}
                    do {try await Task.sleep(for:.milliseconds(600))} catch {return}
                }
            }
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
    let visible:Bool
    @State private var seconds:Int64=0

    static func label(_ seconds:Int64)->String {
        String(format:"%02lld:%02lld:%02lld",seconds/3600,seconds/60%60,seconds%60)
    }

    var body:some View {
        Text(Self.label(seconds)).monospacedDigit().tracking(dataTracking).centeredText(.glimmer(12,500))
            .frame(minWidth:56)
            .opacity(0.76).lineLimit(1)
            .accessibilityLabel("已运行 "+Self.label(seconds))
            .task(id:visible ? start:nil){
                guard visible else{return}
                while !Task.isCancelled {
                    seconds=start.duration(to:.now).components.seconds
                    do {try await Task.sleep(until:start + .seconds(seconds+1),clock:.continuous)}
                    catch {return}
                }
            }
    }
}
