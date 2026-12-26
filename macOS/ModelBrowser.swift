import SwiftUI

struct RefreshIcon:View {
    @ObservedObject var m:Model
    var body:some View {
        RefreshButton(title:"刷新本机模型",busy:{m.scanning || (m.displayPhase == .off && m.phase != .off)}) {m.scan()}
            .font(.system(size:16,weight:.medium)).foregroundStyle(accent)
            .disabled(m.phase != .off || m.generating)
    }
}

private struct ModelRow:View {
    let item:ModelListItem
    let current:Bool
    let choose:()->Void
    var body:some View {
        Button(action:choose) {
            HStack(spacing:12){
                Image(systemName:"cube").font(.system(size:17,weight:.medium))
                    .foregroundStyle(current ? accent : .secondary)
                    .frame(width:34,height:34).background(.white.opacity(0.055),in:HaloShape.compact)
                VStack(alignment:.leading,spacing:2){
                    ModelName(item.title).centeredText(.pickerOption)
                    spacedText(item.features).centeredText(.glimmer(11)).foregroundStyle(.secondary)
                    spacedText(item.inputs)
                        .centeredText(.glimmer(11)).foregroundStyle(.secondary)
                }.lineLimit(1)
                Spacer(minLength:2)
                if current {Image(systemName:"checkmark.circle.fill").font(.system(size:17)).foregroundStyle(accent)}
            }.padding(.horizontal,12).padding(.vertical,7).frame(minHeight:74)
            .haloSurface(HaloShape.row,tint:current ? accent.opacity(0.15) : nil)
            .contentShape(Rectangle())
        }.buttonStyle(QuietButton())
            .help(item.model.path.isEmpty ? item.model.menuTitle : item.model.path)
            .accessibilityValue(current ? "已选择" : "")
    }

}

struct ModelBrowser:View {
    @ObservedObject var m:Model
    @State private var search=""
    @State private var connecting=false
    var pastedPort:Int? {
        let address=search.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        guard m.phase == .off,address.range(of:#"^(?:http://)?(?:127\.0\.0\.1|localhost):[0-9]{1,5}(?:/v1)?/?$"#,options:.regularExpression) != nil else{return nil}
        return OpenCodeEndpoint.localPort(address)
    }
    func connect(_ port:Int) {
        guard !connecting else{return}
        connecting=true
        Task {
            let ok=await m.addService(port)
            connecting=false
            guard m.browsing,pastedPort==port else{return}
            if ok {search=""}else{m.showNotice("未找到模型，请检查本机 API 地址。")}
        }
    }
    @State private var folders=false
    var body:some View {
        VStack(alignment:.leading,spacing:15){
            HStack(spacing:10){
                Text(folders ? "模型目录":"选择模型").centeredText(.modelTitle)
                if !folders{
                    Text(String(m.models.count)).monospacedDigit().centeredText(.glimmer(12,500))
                        .foregroundStyle(accent).padding(.horizontal,8).frame(minWidth:24).frame(height:24).background(accent.opacity(0.10),in:HaloShape.badge)
                }
                Spacer()
                Button{close()}label:{
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            if folders{
                Text("移除目录不会删除模型文件").font(.glimmer(11)).foregroundStyle(.secondary)
                ScrollView{
                    VStack(spacing:8){
                        ForEach(m.folders,id:\.self){p in
                            HStack{
                                Image(systemName:"folder").foregroundStyle(accent)
                                spacedText(p).centeredBody().lineLimit(1).truncationMode(.middle).help(p)
                                Spacer()
                                Button{m.manageFolder(p);if m.folders.isEmpty{folders=false}}label:{
                                    Image(systemName:"minus.circle")
                                }.buttonStyle(QuietButton()).help("从列表移除")
                            }.padding(12).haloSurface(HaloShape.row).scrollEntry()
                        }
                    }.coordinateSpace(name:"entryList")
                }
            }else{
                let results=pastedPort==nil ? m.modelList(search):[]
                HStack(spacing:9){
                    Image(systemName:"magnifyingglass").foregroundStyle(.secondary)
                    SpacedField(query:$search) {
                        if let port=pastedPort {connect(port)}
                        else {
                            let matches=m.modelList(search)
                            if matches.count==1,let first=matches.first {choose(first.model)}
                        }
                    }.offset(y:-0.5).help("搜索模型，或粘贴本机 API 地址")
                    if !search.isEmpty {Button{search=""}label:{Image(systemName:"xmark.circle.fill")}.buttonStyle(QuietButton())}
                }.padding(.horizontal,12).frame(height:36).haloSurface(HaloShape.control)
                if let port=pastedPort {
                    Button{connect(port)}label:{
                        Label(connecting ? "正在连接":"接入本机",systemImage:"network")
                            .frame(maxWidth:.infinity).padding(14).haloSurface(HaloShape.row)
                    }.buttonStyle(QuietButton()).foregroundStyle(accent).disabled(connecting)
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
                        }.padding(1).coordinateSpace(name:"entryList")
                    }.scrollBounceBehavior(.basedOnSize).id(search)
                }
            }
            Divider()
            HStack(spacing:12){
                if m.phase == .off{
                    Button{m.manageFolder();search=""}label:{Label {Text("添加目录").centeredBody()} icon:{Image(systemName:"folder.badge.plus")}}.buttonStyle(QuietButton()).foregroundStyle(accent)
                        .help("点击添加模型目录，右键指定 MLX 环境")
                        .contextMenu {
                            Button("指定 MLX 环境"){m.chooseMLXEnvironment()}
                            if let path=m.mlxEnvironment {
                                Text(path)
                                Button("恢复自动选择"){m.chooseMLXEnvironment(automatic:true)}
                            }
                        }
                    if m.folders.isEmpty { Spacer();spacedText(m.hardware).centeredText(.glimmer(11)).foregroundStyle(.secondary).lineLimit(1) }
                    else {
                        Button(folders ? "返回列表":"管理目录"){folders.toggle()}.buttonStyle(QuietButton()).foregroundStyle(.secondary)
                    }
                    Spacer()
                    RefreshIcon(m:m)
                }else{
                    Text(m.borrowed ? "切换时会断开连接，原模型继续运行":"选择其他模型将停止当前模型并切换").font(.glimmer(11)).foregroundStyle(.secondary)
                }
            }.frame(height:26)
        }.padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
        .onExitCommand {close()}
    }
    func close(){m.browsing=false}
    func choose(_ model:LocalModel){
        guard m.selectable else{return}
        m.select(model);close()
    }
}
