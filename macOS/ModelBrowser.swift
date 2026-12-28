import SwiftUI
import Metal

struct RefreshIcon:View {
    @ObservedObject var m:Model
    @ObservedObject var progress:Model.ScanProgress
    var body:some View {
        RefreshButton(title:m.phase == .off ? "刷新本机模型":"停止模型后可刷新全部目录",
                      busy:{m.scanning || m.phase != .off},dimWhenDisabled:m.displayPhase != .off || m.generating) {m.scan()}
            .font(.system(size:16,weight:.medium)).foregroundStyle(accent)
            .disabled(m.phase != .off || m.generating || progress.active)
    }
}

struct ModelFeatureLine:View {
    let value:String
    let hoverSince:Date?
    private static let font=NSFont.glimmer(11)

    // Reserve the dots before breaking a cluster. Never leave a separator beside them.
    static func fit(_ value:String,width:CGFloat)->(prefix:String,travel:CGFloat) {
        let text=NSMutableAttributedString(string:value,attributes:[.font:font])
        applyTextTracking(text)
        let travel=ceil(text.size().width)-width
        guard travel>0 else{return (value,0)}
        guard width>12 else{return ("",travel)}
        let count=CTTypesetterSuggestClusterBreak(CTTypesetterCreateWithAttributedString(text),0,width-12)
        var prefix=value.prefix(upTo:String.Index(utf16Offset:count,in:value))
        while let last=prefix.last,last.isWhitespace || "·-_.:/\\–—".contains(last) {prefix=prefix.dropLast()}
        return (String(prefix),travel)
    }

    static func offset(travel:CGFloat,elapsed:TimeInterval)->CGFloat {
        guard travel>0 else{return 0}
        let pause=0.65,leg=travel/30+pause
        let phase=max(0,elapsed).truncatingRemainder(dividingBy:2*leg)
        return -min(travel,30*max(0,min(phase-pause,2*leg-phase)))
    }

    var body:some View {
        let text=spacedText(value)
        text.hidden().frame(maxWidth:.infinity,alignment:.leading)
            .overlay {
                GeometryReader { bounds in
                    let fit=Self.fit(value,width:bounds.size.width)
                    if fit.travel==0 {
                        text.fixedSize()
                    }else{
                        ZStack(alignment:.leading) {
                            HStack(spacing:2) {
                                spacedText(fit.prefix).fixedSize()
                                FeatureDots(diameter:1.5).offset(y:1)
                            }.opacity(hoverSince==nil ? 1:0)
                            if let start=hoverSince {
                                TimelineView(.animation(minimumInterval:1/60)) { clock in
                                    text.fixedSize()
                                        .offset(x:Self.offset(travel:fit.travel,elapsed:clock.date.timeIntervalSince(start)))
                                }
                                .blendMode(.plusLighter)
                                .transition(.opacity)
                            }
                        }
                        // Crossfade without dimming the letters shared by both lines.
                        .compositingGroup()
                        .animation(.easeInOut(duration:0.24),value:hoverSince != nil)
                    }
                }.clipped()
            }
            .centeredText(Font(Self.font)).lineLimit(1).foregroundStyle(.secondary)
            .accessibilityElement(children:.ignore).accessibilityLabel(value)
    }
}

private struct ModelRow:View {
    let item:ModelListItem
    let current:Bool
    let choose:()->Void
    @State private var hoverSince:Date?
    var body:some View {
        Button(action:choose) {
            HStack(spacing:12){
                Image(systemName:"cube").font(.system(size:17,weight:.medium))
                    .foregroundStyle(current ? accent : .secondary)
                    .frame(width:34,height:34).background(.white.opacity(0.055),in:HaloShape.compact)
                VStack(alignment:.leading,spacing:1){
                    ModelName(item.title).centeredText(.pickerOption)
                    ModelFeatureLine(value:item.features,hoverSince:hoverSince)
                    ModelFeatureLine(value:item.inputs,hoverSince:nil)
                }.lineLimit(1)
                Spacer(minLength:2)
                if current {Image(systemName:"checkmark.circle.fill").font(.system(size:17)).foregroundStyle(accent)}
            }.padding(.horizontal,12).frame(height:62)
            .haloSurface(HaloShape.row,tint:current ? accent.opacity(0.15) : nil)
            .contentShape(Rectangle())
        }.buttonStyle(QuietButton())
            .onHover {hoverSince=$0 ? .now:nil}
            .onDisappear {hoverSince=nil}
            .accessibilityValue(current ? "已选择" : "")
    }

}

struct ModelBrowser:View {
    @ObservedObject var m:Model
    @ObservedObject var progress:Model.ScanProgress
    private static let processor=MTLCreateSystemDefaultDevice()?.name ?? "Mac"
    private static let memory=" · \(ProcessInfo.processInfo.physicalMemory / (1 << 30)) GB"
    @State private var search=""
    @State private var filtering=false
    @State private var connecting=false
    var pastedPort:Int? {
        let address=search.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        guard m.phase == .off,address.range(of:#"^(?:http://)?(?:127\.0\.0\.1|localhost):[0-9]{1,5}(?:/v1)?/?$"#,options:.regularExpression) != nil else{return nil}
        return OpenCodeEndpoint.localPort(address)
    }
    func connect(_ port:Int) {
        guard !connecting,!m.scanning else{return}
        connecting=true
        Task {
            let ok=await m.addService(port)
            connecting=false
            guard m.browsing,!folders,pastedPort==port else{return}
            if ok {clearSearch()}else{m.showNotice("未找到模型，请检查本机 API 地址。")}
        }
    }
    @State private var folders=false
    private var footer:some View {
        let stopped=m.phase == .off
        let showManager = !folders && !m.folders.isEmpty
        let hardware = HStack(spacing:0) {
            ModelName(Self.processor)
            spacedText(Self.memory).fixedSize()
        }
        return HStack(spacing:10) {
            Button {
                if m.manageFolder() {folders=false;clearSearch()}
            } label:{
                lucideIcon("folder-plus",size:19).frame(width:26,height:26).contentShape(Rectangle())
            }.buttonStyle(QuietButton(dimWhenDisabled: !m.selectable)).foregroundStyle(accent)
                .disabled(!m.selectable || m.scanning)
                .accessibilityLabel("添加目录")
                .help(stopped ? "添加目录，右键指定 MLX 环境":"添加目录，只扫描新目录")
                .contextMenu {
                    Button("指定 MLX 环境"){m.chooseMLXEnvironment()}.disabled(!stopped || m.scanning)
                    if let path=m.mlxEnvironment {
                        Text(path)
                        Button("恢复自动选择"){m.chooseMLXEnvironment(automatic:true)}.disabled(!stopped || m.scanning)
                    }
                }
            if showManager {
                Button {folders=true} label:{
                    lucideIcon("folder-cog",size:19)
                        .frame(width:26,height:26).contentShape(Rectangle())
                }.buttonStyle(QuietButton()).foregroundStyle(.secondary)
                    .accessibilityLabel("管理目录").help("管理目录")
            }
            // Balance the extra 26 pt button and 10 pt gap only when the full label fits.
            ViewThatFits(in:.horizontal) {
                hardware.fixedSize().padding(.trailing,showManager ? 36:0)
                hardware
            }
            .centeredText(.glimmer(11),lift:0.5).foregroundStyle(.secondary)
            .frame(maxWidth:.infinity).layoutPriority(-1)
            .help(Self.processor+Self.memory).accessibilityElement(children:.combine)
            RefreshIcon(m:m,progress:progress)
        }.lineLimit(1).frame(height:36)
    }

    var body:some View {
        VStack(alignment:.leading,spacing:7){
            HStack(spacing:10){
                Text(folders ? "模型目录":"选择模型").centeredText(.modelTitle)
                if !folders{
                    Text(String(m.models.count)).monospacedDigit().centeredText(.glimmer(12,500))
                        .foregroundStyle(accent).padding(.horizontal,8).frame(minWidth:24).frame(height:24).background(accent.opacity(0.10),in:HaloShape.badge)
                }
                Spacer()
                HStack(spacing:8) {
                    if folders {
                        Button {folders=false} label:{
                            lucideIcon("arrow-left",size:15)
                                .frame(width:26,height:26).haloSurface(HaloShape.compact)
                        }.accessibilityLabel("返回列表").help("返回列表")
                    }
                    Button(action:close) {
                        Image(systemName:"xmark").font(.system(size:11,weight:.semibold))
                            .frame(width:26,height:26).haloSurface(HaloShape.compact)
                    }.keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
                }.buttonStyle(QuietButton()).foregroundStyle(.secondary)
            }.frame(height:30).padding(.bottom,4)
            if folders{
                Text(m.phase == .off ? "移除目录不会删除模型文件":"停止模型后可移除目录")
                    .font(.glimmer(11)).foregroundStyle(.secondary).frame(height:32)
                ScrollView{
                    VStack(spacing:8){
                        ForEach(m.folders,id:\.self){p in
                            HStack{
                                Image(systemName:"folder").foregroundStyle(accent)
                                spacedText(p).centeredBody().lineLimit(1).truncationMode(.middle).help(p)
                                Spacer()
                                Button{m.manageFolder(p);if m.folders.isEmpty{folders=false;filtering=true}}label:{
                                    Image(systemName:"minus.circle")
                                }.buttonStyle(QuietButton(dimWhenDisabled:m.phase != .off))
                                    .disabled(m.phase != .off || m.scanning).help("从列表移除")
                            }.padding(12).haloSurface(HaloShape.row).scrollEntry()
                        }
                    }.scrollEntries()
                }
            }else{
                let results=pastedPort==nil ? m.modelList(search):[]
                HStack(spacing:9){
                    Image(systemName:"magnifyingglass").foregroundStyle(.secondary)
                    SpacedField(query:$search,focus:$filtering) {
                        if let port=pastedPort {connect(port)}
                        else {
                            let matches=m.modelList(search)
                            if matches.count==1,let first=matches.first {choose(first.model)}
                        }
                    }.offset(y:-0.5).help("搜索模型，或粘贴本机 API 地址")
                    if !search.isEmpty {
                        Button(action:clearSearch){Image(systemName:"xmark.circle.fill")}
                            .buttonStyle(QuietButton()).accessibilityLabel("清空搜索")
                    }
                }.padding(.horizontal,12).frame(height:32).haloSurface(HaloShape.control)
                    .contentShape(Rectangle()).onTapGesture{filtering=true}
                if let port=pastedPort {
                    Button{connect(port)}label:{
                        Label(connecting ? "正在连接":"接入本机",systemImage:"network")
                            .frame(maxWidth:.infinity).padding(14).haloSurface(HaloShape.row)
                    }.buttonStyle(QuietButton(dimWhenDisabled:false)).foregroundStyle(accent).disabled(connecting || m.scanning)
                    Spacer()
                }else if results.isEmpty {
                    Text(m.models.isEmpty ? "未发现可启动的本机模型":"没有匹配的模型")
                        .foregroundStyle(.secondary).frame(maxWidth:.infinity,maxHeight:.infinity)
                } else {
                    ScrollView{
                        LazyVStack(spacing:7){
                            ForEach(results){item in
                                ModelRow(item:item,current:m.selected?.id==item.id){choose(item.model)}.scrollEntry()
                            }
                        }.padding(1).scrollEntries()
                    }
                    // Three full rows, two gaps and one point at either edge.
                    .frame(height:3*62 + 2*7 + 2)
                    .scrollBounceBehavior(.basedOnSize).id(search)
                }
            }
            footer
        }.padding(.horizontal,23).padding(.top,2).padding(.bottom,8)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
        .onExitCommand {close()}
    }
    private func clearSearch(){search="";filtering=true}
    func close(){m.browsing=false}
    func choose(_ model:LocalModel){
        // Discovery can replace metadata or remove the row between mouse down and release.
        guard m.selectable,let current=m.models.first(where:{$0.id==model.id}) else{return}
        m.select(current);close()
    }
}
