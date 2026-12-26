import SwiftUI

let accent = Color(red:1,green:0.73,blue:0.35)

extension Model {
    var idleStatus:String? {
        guard displayPhase == .ready else{return nil}
        if waking {return "正在唤醒"}
        return sleeping ? "休眠中":nil
    }
}

struct Panel:View {
    @Environment(\.displayScale) private var displayScale
    fileprivate static let icon:NSImage = NSImage(contentsOf:Bundle.main.resourceURL!.appendingPathComponent("icon_128x128.png")) ?? NSApp.applicationIconImage
    @ObservedObject var m:Model
    @State private var copyEvent: (port: Int, id: UUID)?
    private var choosing:Bool {m.browsing || m.choosingContext || m.page != nil}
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
    private var wordmark:some View {
        Text("GLIMMER").tracking(0.6).centeredText(.modelTitle).frame(height:27)
    }
    private func pageButton(_ page:Model.Page,_ icon:String,_ title:String)->some View {
        Button {m.page=page} label:{
            lucideIcon(icon,size:15).foregroundStyle(.secondary)
                .frame(width:26,height:26).haloSurface(HaloShape.compact)
        }.buttonStyle(QuietButton()).accessibilityLabel(title).help(title)
    }
    private func header(navigating:Bool)->some View {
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
                    Circle().fill(m.displayPhase == .ready && m.idleStatus == nil ? Color.green : (m.displayPhase == .off ? .gray : .orange)).frame(width:7,height:7)
                    Text(m.idleStatus ?? m.displayPhase.rawValue).centeredText(.glimmer(12,500))
                }.padding(.horizontal,11).frame(height:26).haloSurface(HaloShape.compact)
            }
        }
    }
    private var navigation:some View {
        VStack(spacing:18){
            header(navigating:true)
            ScrollView {
                VStack(spacing:14){
                    PageCard(title:"网络共享",subtitle:"API 地址与访问密钥",artwork:"Share"){m.page = .sharing}
                        .frame(height:114).scrollEntry()
                    PageCard(title:"用量统计",subtitle:"调用次数与 Token 用量",artwork:"Usage"){m.page = .usage}
                        .frame(height:114).scrollEntry()
                }.coordinateSpace(name:"entryList")
            }.scrollBounceBehavior(.basedOnSize)
        }
        .padding(.horizontal,23).padding(.top,5).padding(.bottom,23)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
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
                        if m.displayPhase == .ready,m.idleStatus == nil,let start=m.readySince {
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
                Button{m.chat.toggle()}label:{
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
        }.padding(.horizontal,23).padding(.bottom,23).padding(.top,5).frame(width:390)
        .opacity(choosing ? 0:1).allowsHitTesting(!choosing).accessibilityHidden(choosing)
        .overlay {
            if m.page == .navigation {navigation}
            else if m.page == .about || m.page == .tea {about}
            else if m.page == .settings {SettingsPanel(m:m)}
            else if m.page == .usage {UsagePanel(book:m.usage,selected:m.selected,models:m.models,notify:m.showNotice){m.page=nil}}
            else if m.page == .sharing {SharingPanel(m:m)}
            else if m.browsing {ModelBrowser(m:m)}
            else if m.choosingContext,let model=m.selected {
                ContextBrowser(value:m.context,model:model,choose:{n in
                    guard m.phase == .off,model==m.selected,model.contexts.contains(n) else{return}
                    m.context=n
                    m.preferences.set(n,forKey:model.contextKey)
                    m.choosingContext=false
                },close:{m.choosingContext=false})
            }
        }
        .overlay(alignment:.top) {
            // Align with the 46 pt icon row, independent of the page.
            NoticeBanner(m:m).frame(height:46).padding(.top,5)
        }
        .background(WindowSurface(uniform:m.choosingContext))
        .scrollIndicators(.never)
        .font(.glimmer(13))
        .tracking(dataTracking)
    }
}

struct ChatPanel:View {
    @ObservedObject var m:Model
    @State private var writing=false
    @State private var followingReply=true
    private var canWrite:Bool {m.chat && m.phase == .ready}

    private func submit(){
        guard canWrite,!m.generating else{return}
        m.send()
        writing=true
    }

    var body:some View {
        GeometryReader { bounds in
            let compact=bounds.size.height<230
            VStack(spacing:compact ? 8:14) {
                HStack(spacing:14) {
                    Text("本地对话").centeredText(.glimmer(17,600))
                    Spacer()
                    Button("清空"){m.turns=[];writing=canWrite}
                        .disabled(m.generating || m.turns.isEmpty).buttonStyle(QuietButton()).foregroundStyle(.secondary)
                    Button {m.chat=false} label:{
                        Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                            .foregroundStyle(.secondary).frame(width:26,height:26).haloSurface(HaloShape.compact)
                    }.buttonStyle(QuietButton()).acceptChatClick().accessibilityLabel("收起对话")
                }.frame(height:26)
                ScrollViewReader{reader in
                    ScrollView{
                        VStack(alignment:.leading,spacing:10){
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
                    }.overlay {
                        if m.turns.isEmpty {
                            Text("对话仅保留在本次应用会话中").foregroundStyle(.secondary).allowsHitTesting(false)
                        }
                    }
                    .onAppear{reader.scrollTo("end",anchor:.bottom)}
                    .onChange(of:bounds.size.height){_,_ in
                        if followingReply {reader.scrollTo("end",anchor:.bottom)}
                    }
                    .onChange(of:m.selected?.conversationID){_,_ in
                        followingReply=true
                        reader.scrollTo("end",anchor:.bottom)
                    }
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
            .padding(.horizontal,23).padding(.top,compact ? 12:18).padding(.bottom,compact ? 12:23)
        }
        .background(WindowSurface(uniform:false))
        .ignoresSafeArea()
        .scrollIndicators(.never)
        .font(.glimmer(13)).tracking(dataTracking)
        .onExitCommand {m.chat=false}
    }

    private struct ChatBubble:View,Equatable {
        let text:String
        let mine:Bool
        private static let userIcon=NSImage(named:"UserAvatar.svg").map {Image(nsImage:$0)}
            ?? Image(systemName:"person.crop.square.fill")
        private var avatar:some View {
            let shape=RoundedRectangle(cornerRadius:8,style:.continuous)
            return (mine ? Self.userIcon : Image(nsImage:Panel.icon))
                .resizable().frame(width:32,height:32)
                .clipShape(shape).overlay(shape.strokeBorder(.white.opacity(0.16),lineWidth:0.5))
                .padding(.top,2).accessibilityHidden(true)
        }
        var body:some View {
            let content=text.isEmpty ? "正在生成…":text
            let tint=mine ? Color(red:0.39,green:0.58,blue:1) : accent
            HStack(alignment:.top,spacing:8){
                if !mine {avatar}
                ChatText(text:content,mine:mine)
                    .fixedSize()
                    .accessibilityLabel(mine ? "我":"Glimmer").accessibilityValue(content)
                    .padding(.horizontal,11).padding(.vertical,9).frame(minHeight:36)
                    .background(tint.opacity(mine ? 0.20:0.12),in:HaloShape.control)
                    .haloSurface(HaloShape.control,tint:tint.opacity(0.10))
                if mine {avatar}
            }
            .padding(mine ? .leading:.trailing,22)
            .frame(maxWidth:.infinity,alignment:mine ? .trailing:.leading)
        }
    }
}

// Measure the same glyphs we draw. Temporary attributes never add line breaks
// or change the text a user selects and copies.
struct ChatText:NSViewRepresentable {
    let text:String
    let mine:Bool
    private static let word=try! NSRegularExpression(pattern:#"[\p{Latin}\p{N}_@#~./\\+-][\p{Latin}\p{M}\p{N}_./:?#&%=+~@\\'-]+"#)
    private static let endings=NSCharacterSet(charactersIn:".:?#&=+@'-")
    // 390 pt minus the panel margins, avatar, gap, opposite inset and bubble padding.
    private static let maxWidth:CGFloat=390-46-32-8-22-22
    func makeNSView(context:Context)->NSTextView {
        let view=NSTextView(usingTextLayoutManager:false)
        view.isEditable=false
        view.isSelectable=true
        view.drawsBackground=false
        view.isVerticallyResizable=false
        view.isHorizontallyResizable=false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding=0
        view.textContainer?.widthTracksTextView=false
        view.textContainer?.containerSize=NSSize(width:Self.maxWidth,height:.greatestFiniteMagnitude)
        return view
    }
    func updateNSView(_ view:NSTextView,context:Context){
        guard let container=view.textContainer,let layout=view.layoutManager else{return}
        let paragraph=NSMutableParagraphStyle()
        paragraph.alignment = .justified
        paragraph.lineSpacing=1
        let message=NSMutableAttributedString(string:text,attributes:[
            .font:NSFont.glimmer(13),.foregroundColor:NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle:paragraph
        ])
        // Preserve Chinese punctuation rules where no word needs splitting.
        let splitting=paragraph.mutableCopy() as! NSMutableParagraphStyle
        splitting.lineBreakMode = .byCharWrapping
        let string=text as NSString
        string.enumerateSubstrings(in:NSRange(location:0,length:string.length),options:[.byParagraphs,.substringNotRequired]) {_,range,_,_ in
            if Self.word.firstMatch(in:text,range:range) != nil {
                message.addAttribute(.paragraphStyle,value:splitting,range:range)
            }
        }
        SpacedField.Field.space(message)
        // Streaming replaces the whole attributed string, which clears AppKit's selection.
        let selection=view.selectedRange()
        let keepSelection=selection.length>0 && text.utf16.starts(with:view.string.utf16)
        view.textStorage?.setAttributedString(message)
        if keepSelection {view.setSelectedRange(selection)}
        layout.ensureLayout(for:container)
        let range=NSRange(location:0,length:string.length)
        layout.removeTemporaryAttribute(.foregroundColor,forCharacterRange:range)
        let tint=mine ? NSColor(srgbRed:0.655,green:0.851,blue:1,alpha:1)
                      : NSColor(srgbRed:1,green:0.82,blue:0.54,alpha:1)
        Self.word.enumerateMatches(in:text,range:range){match,_,_ in
            guard var token=match?.range else{return}
            while token.length>1,Self.endings.characterIsMember(string.character(at:NSMaxRange(token)-1)) {token.length-=1}
            guard token.length>1 else{return}
            let glyphs=layout.glyphRange(forCharacterRange:token,actualCharacterRange:nil)
            guard glyphs.length>1 else{return}
            var line=NSRange()
            _=layout.lineFragmentRect(forGlyphAt:glyphs.location,effectiveRange:&line)
            if NSMaxRange(glyphs)>NSMaxRange(line) {
                layout.addTemporaryAttribute(.foregroundColor,value:tint,forCharacterRange:token)
            }
        }
        view.invalidateIntrinsicContentSize()
    }
    func sizeThatFits(_ proposal:ProposedViewSize,nsView view:NSTextView,context:Context)->CGSize? {
        guard let container=view.textContainer,let layout=view.layoutManager else{return nil}
        let used=layout.usedRect(for:container)
        return CGSize(width:min(Self.maxWidth,ceil(used.maxX)),height:ceil(used.maxY))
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
