import SwiftUI
import AVKit
import QuickLook
import ImageIO
import UniformTypeIdentifiers

struct ImageContextBrowser:View {
    @ObservedObject var m:Model
    private let gap:CGFloat=10
    private let spacing:CGFloat=12
    private let sliderHeight:CGFloat=44

    private func aspectRatio(_ width:Int,_ height:Int)->String {
        var a=width,b=height
        while b>0 {(a,b)=(b,a%b)}
        return "\(width/a):\(height/a)"
    }

    private typealias SizeChoice=(value:String,width:Int,height:Int)

    private func sizeButton(_ choice:SizeChoice,height:CGFloat)->some View {
        let (value,pixelWidth,pixelHeight)=choice
        let active=value==m.imageSize
        let ratio=m.selected?.isVideo==true ? aspectRatio(pixelWidth,pixelHeight):nil
        let iconHeight:CGFloat=ratio==nil ? 30:24
        let factor=min((ratio==nil ? 30:28)/CGFloat(pixelWidth),iconHeight/CGFloat(pixelHeight))
        let color=active ? accent:Color.white.opacity(0.76)
        return Button {m.imageSize=value} label:{
            VStack(spacing:5) {
                HStack(spacing:6) {
                    RoundedRectangle(cornerRadius:4,style:.continuous)
                        .fill(color.opacity(0.14))
                        .overlay(RoundedRectangle(cornerRadius:4,style:.continuous).strokeBorder(color,lineWidth:1.5))
                        .frame(width:CGFloat(pixelWidth)*factor,height:CGFloat(pixelHeight)*factor)
                    if let ratio {
                        spacedText(ratio).centeredText(.glimmer(12,600),lift:0.5).lineLimit(1)
                    }
                }.frame(height:iconHeight)
                spacedText(value.replacingOccurrences(of:"x",with:" × "))
                    .centeredText(.glimmer(12,500),lift:0.5).lineLimit(1)
            }
            .foregroundStyle(active ? accent:Color.primary)
            .frame(maxWidth:.infinity).frame(height:height)
            .haloSurface(HaloShape.row,tint:active ? accent.opacity(0.15):nil)
            .overlay(alignment:.topTrailing) {
                if active {
                    Image(systemName:"checkmark.circle.fill").font(.system(size:13))
                        .foregroundStyle(accent).padding(7).accessibilityHidden(true)
                }
            }
        }.buttonStyle(QuietButton()).contentShape(HaloShape.row)
            .accessibilityLabel((ratio.map{"比例 "+$0+" "} ?? "")+"尺寸 "+value)
            .accessibilityAddTraits(active ? .isSelected:[])
    }

    private func sizeGrid(_ values:[String],controls:Int)->some View {
        // Model-provided dimensions may come from an older cache.
        let choices=values.compactMap { value -> SizeChoice? in
            let sides=value.split(separator:"x",omittingEmptySubsequences:false)
            guard sides.count==2,let w=Int(sides[0]),let h=Int(sides[1]),w>0,h>0 else{return nil}
            return (value,w,h)
        }
        let rows=controls==2 ? 2:3
        // Three 64 pt rows fit the single-slider viewport without rounding a partial row.
        let rowGap:CGFloat=controls==1 ? 9:gap
        let viewport=2*72+gap+CGFloat(2-controls)*(sliderHeight+spacing)
        let height=(viewport-CGFloat(rows-1)*rowGap)/CGFloat(rows)
        let selectedRow=(choices.firstIndex{$0.value==m.imageSize} ?? 0)/3
        let start=CGFloat(max(0,selectedRow+1-rows))*(height+rowGap)
        return ScrollViewReader { proxy in
            ScrollView(.vertical) {
                // Measure each row before it crosses the edge, including partial entries.
                VStack(spacing:rowGap) {
                    ForEach(0..<((choices.count+2)/3),id:\.self) {row in
                        HStack(spacing:gap) {
                            ForEach(0..<3,id:\.self) {column in
                                let index=row*3+column
                                if index<choices.count {
                                    sizeButton(choices[index],height:height).id(choices[index].value)
                                }else {Color.clear.frame(height:height)}
                            }
                        }.scrollEntry(start:start,fadeOnly:true)
                    }
                }.coordinateSpace(name:"entryList")
            }
            .scrollBounceBehavior(.basedOnSize)
            .onAppear {
                // Reveal the saved size once. Subsequent scrolling should stop at any offset.
                if start>0 {proxy.scrollTo(m.imageSize,anchor:.bottom)}
            }
        }.frame(height:viewport).id(values)
    }

    private func slider(_ title:String,_ value:Binding<Double>,range:ClosedRange<Double>,label:String)->some View {
        HStack(spacing:12) {
            Text(title).centeredBody(500)
            Slider(value:value,in:range).tint(accent).environment(\.appearsActive,true)
                .accessibilityLabel(title).accessibilityValue(label)
            Text(label).monospacedDigit().centeredBody(500).foregroundStyle(accent)
                .frame(width:46,height:18,alignment:.trailing)
        }.padding(.horizontal,15).frame(height:sliderHeight).haloSurface(HaloShape.row)
    }

    var body:some View {
        let fixedSteps=m.selected?.isH3Image==true
        let strength=m.selected?.canSetStrength==true
        VStack(spacing:spacing) {
            HStack {
                Text("上下文").centeredText(.modelTitle)
                Spacer()
                Button {m.choosingContext=false} label:{
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            if m.selected?.isVideo==true {
                sizeGrid(m.selected?.videoSizes ?? ImageOptions.videoSizes,controls:1)
                slider("时长",Binding(get:{Double(m.videoSeconds)},set:{
                    let seconds=Int($0.rounded())
                    if seconds != m.videoSeconds {m.setVideoSeconds(seconds)}
                }),range:1...5,label:"\(m.videoSeconds) 秒")
            } else {
                sizeGrid(fixedSteps ? ImageOptions.h3Sizes:ImageOptions.sizes,controls:(fixedSteps ? 0:1)+(strength ? 1:0))
                if !fixedSteps {
                    slider("步数",Binding(get:{Double(m.imageSteps)},set:{
                        let value=Int($0.rounded())
                        if value != m.imageSteps {m.imageSteps=value}
                    }),
                           range:1...80,label:String(format:"%02d",m.imageSteps))
                }
                if strength {
                    slider("强度",Binding(get:{m.imageStrength},set:{
                        let value=($0*20).rounded()/20
                        if value != m.imageStrength {m.imageStrength=value}
                    }),
                           range:0.1...1,label:"\(Int((m.imageStrength*100).rounded()))%")
                }
            }
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .background(Color.clear.contentShape(Rectangle()).onTapGesture {}.accessibilityHidden(true))
        .onExitCommand{m.choosingContext=false}
    }
}

// Give only the attachment-capable input its own editor. Other fields use AppKit's text paste handling.
final class ImagePasteCell:ChatFieldCell {
    let editor=Editor.fieldEditor()
    override func fieldEditor(for controlView:NSView)->NSTextView? {editor}

    final class Editor:NSTextView {
        var onImage:((NSPasteboard)->Bool)?
        override var readablePasteboardTypes:[NSPasteboard.PasteboardType] {
            [.png,.init(UTType.jpeg.identifier),.tiff,.fileURL]+super.readablePasteboardTypes
        }
        override func readSelection(from p:NSPasteboard,type:NSPasteboard.PasteboardType)->Bool {
            if onImage?(p)==true {return true}
            return super.readSelection(from:p,type:type)
        }
    }
}

@MainActor enum ChatAttachment {
    static func attach(_ urls:[URL],to m:Model) {
        guard let model=m.selected,!urls.isEmpty,m.phase == .ready,!m.generating else{return}
        if let warning=model.referenceWarning(m.imageInputs.count+urls.count) {m.showNotice(warning);return}
        var total=m.imageInputs.reduce(0){$0+$1.count}
        var images=[Data]()
        for url in urls {
            guard url.isFileURL,(url.host ?? "").isEmpty,let length=regularSize(url),
                  length>0,length<=ImageStore.maxInput else{m.showNotice("请选择不超过 10 MB 的本机图片");return}
            total+=Int(length)
            guard total<=ImageStore.maxBatch else{m.showNotice("参考图总大小请勿超过 64 MB");return}
            guard let data=try? Data(contentsOf:url),data.count==length else{m.showNotice("参考图读取失败 请重新选择");return}
            images.append(data)
        }
        attach(images,to:m)
    }

    static func attach(_ images:[Data],to m:Model) {
        guard m.phase == .ready,let model=m.selected,!m.generating else{return}
        let batch=m.imageInputs+images
        if let warning=model.referenceWarning(batch.count) {m.showNotice(warning);return}
        guard !images.isEmpty,images.allSatisfy({ImageStore.validInput($0)}) else {
            m.showNotice("仅支持 PNG 或 JPEG 最大 10 MB 最长边 4096");return
        }
        guard batch.reduce(0,{$0+$1.count})<=ImageStore.maxBatch else{m.showNotice("参考图总大小请勿超过 64 MB");return}
        m.imageInputs=batch
    }

    static func paste(_ p:NSPasteboard,to m:Model)->Bool {
        if let urls=p.readObjects(forClasses:[NSURL.self],options:[.urlReadingFileURLsOnly:true]) as? [URL],!urls.isEmpty {
            attach(urls,to:m)
        }else if let images=p.pasteboardItems?.compactMap({$0.data(forType:.png) ?? $0.data(forType:.init(UTType.jpeg.identifier))}),!images.isEmpty {
            attach(images,to:m)
        }else if let tiff=p.data(forType:.tiff){
            // AppKit can put only TIFF on the clipboard. Check dimensions before decoding it.
            guard tiff.count<=72*1024*1024,
                  let source=CGImageSourceCreateWithData(tiff as CFData,nil),
                  CGImageSourceGetType(source) as String?==UTType.tiff.identifier,
                  let p=CGImageSourceCopyPropertiesAtIndex(source,0,nil) as? [CFString:Any],
                  let w=p[kCGImagePropertyPixelWidth] as? Int, let h=p[kCGImagePropertyPixelHeight] as? Int,
                  max(w,h)<=4096,let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {
                m.showNotice("请粘贴最长边不超过 4096 的图片");return true
            }
            attach([NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:]) ?? Data()],to:m)
        } else {return false}
        return true
    }
}

private func chatThumbnail(_ source:CGImageSource?,maxSide:Int)->CGImage? {
    guard let source else{return nil}
    return CGImageSourceCreateThumbnailAtIndex(source,0,[
        kCGImageSourceCreateThumbnailFromImageAlways:true,
        kCGImageSourceCreateThumbnailWithTransform:true,
        kCGImageSourceThumbnailMaxPixelSize:maxSide
    ] as CFDictionary)
}

struct ImageAttachmentButton:View {
    @ObservedObject var m:Model
    @Binding var writing:Bool
    @State private var thumbnail:CGImage?

    private func choose(){
        let panel=NSOpenPanel()
        panel.allowedContentTypes=[.png,.jpeg]
        panel.canChooseDirectories=false
        panel.allowsMultipleSelection=m.selected?.isVideo != true
        panel.prompt="添加"
        let model=m.selected?.id,revision=m.chatRevision
        panel.begin {response in
            guard response == .OK,!panel.urls.isEmpty,m.selected?.id==model,m.chatRevision==revision,m.chat else{return}
            ChatAttachment.attach(panel.urls,to:m)
            writing=true
        }
    }

    var body:some View {
        let count=m.imageInputs.count
        let limit=m.selected?.referenceLimit ?? 0
        if count>0 {
            Button {
                if !m.imageInputs.isEmpty {m.imageInputs.removeLast()}
                writing=true
            } label:{
                Group {
                    if let thumbnail {
                        Image(decorative:thumbnail,scale:2).resizable().scaledToFill()
                    } else {Image(systemName:"photo")}
                }.frame(width:26,height:26).clipShape(HaloShape.badge)
                    .overlay(alignment:.topTrailing) {
                        Image(systemName:"xmark.circle.fill").font(.system(size:12))
                            .symbolRenderingMode(.palette).foregroundStyle(.white,.black.opacity(0.84)).offset(x:4,y:-4)
                    }
                    .overlay(alignment:.bottomLeading) {
                        if count>1 {
                            Text(String(count)).font(.glimmer(10,600)).foregroundStyle(.white)
                                .padding(.horizontal,3).background(.black.opacity(0.72),in:HaloShape.badge)
                        }
                    }
                    .frame(width:40,height:40).contentShape(Rectangle())
            }.buttonStyle(QuietButton()).disabled(m.generating)
                .help(count==1 ? "移除参考图":"已添加 \(count) 张 点击移除最后一张")
                .accessibilityLabel("已添加 \(count) 张参考图 移除最后一张")
                .contextMenu {Button("移除全部参考图"){m.imageInputs=[];writing=true}}
                .task(id:m.imageInputs.last){
                    guard let data=m.imageInputs.last else{return}
                    let result=await Task.detached(priority:.userInitiated){
                        chatThumbnail(CGImageSourceCreateWithData(data as CFData,nil),maxSide:80)
                    }.value
                    if !Task.isCancelled {thumbnail=result}
                }
        }
        if count<limit {
            Button(action:choose) {
                Image(systemName:"photo.badge.plus").font(.system(size:17)).foregroundStyle(accent)
                    .offset(x:-1.5,y:0.5)
                    .frame(width:count>0 ? 28:40,height:40).contentShape(Rectangle())
            }.buttonStyle(QuietButton()).disabled(m.generating)
                .help("添加参考图 也可以拖入或粘贴").accessibilityLabel("添加参考图")
        }
    }
}

struct ChatImageGroup:View {
    let urls:[URL]
    @State private var preview:URL?
    private let tint=Color(red:0.39,green:0.58,blue:1)
    private var count:Int {min(urls.count,9)}
    var body:some View {
        VStack(alignment:.leading,spacing:4) {
            ForEach(0..<((count+2)/3),id:\.self) { row in
                HStack(spacing:4) {
                    ForEach(row*3..<min(row*3+3,count),id:\.self) { i in
                        let more=i==8 && urls.count>9
                        Button {preview=urls[i]} label:{
                            ChatThumbnail(url:urls[i],referenceCount:count).overlay {
                                if more {
                                    HaloShape.badge.fill(.black.opacity(0.4)).overlay {
                                        Image(systemName:"ellipsis").font(.system(size:16,weight:.semibold))
                                            .foregroundStyle(.white)
                                    }
                                }
                            }
                        }.buttonStyle(QuietButton())
                            .accessibilityLabel(more ? "预览第九张图片 共 \(urls.count) 张":"预览第 \(i+1) 张图片")
                    }
                }
            }
        }
        .padding(5).background(tint.opacity(0.20),in:HaloShape.control)
        .haloSurface(HaloShape.control,tint:tint.opacity(0.10))
        .quickLookPreview($preview)
    }
}

// Keep each bubble's geometry when releasing images far from the scroll viewport.
private struct ChatThumbnail:View {
    let url:URL
    var referenceCount:Int?
    @State private var fittedWidth:CGFloat=104
    @State private var thumbnail:CGImage?
    @State private var nearViewport=false
    private var grid:Bool {(referenceCount ?? 1)>1}

    @ViewBuilder private var picture:some View {
        if let thumbnail {
            let image=Image(decorative:thumbnail,scale:2).resizable()
            if referenceCount==nil {image.scaledToFit().clipShape(HaloShape.control)}
            else {image.aspectRatio(contentMode:grid ? .fill:.fit)}
        } else {Image(systemName:"photo").foregroundStyle(.secondary)}
    }

    var body:some View {
        let side:CGFloat=(referenceCount ?? 1)>6 ? 46:62
        Group {
            if referenceCount==nil {picture.frame(width:fittedWidth,height:104)}
            else {picture.frame(width:grid ? side:fittedWidth,height:grid ? side:104).clipShape(HaloShape.badge)}
        }
            .onGeometryChange(for:Bool.self) { p in
                guard let viewport=p.bounds(of:.scrollView) else{return true}
                return viewport.maxY >= -180 && viewport.minY <= p.size.height+180
            } action:{nearViewport=$0}
            .task(id:nearViewport) {
                guard nearViewport else{thumbnail=nil;return}
                guard thumbnail==nil else{return}
                let maxSide=grid ? 144:360
                let result=await Task.detached(priority:.utility) {
                    chatThumbnail(CGImageSourceCreateWithURL(url as CFURL,nil),maxSide:maxSide)
                }.value
                guard !Task.isCancelled,let result else{return}
                if !grid {fittedWidth=min(180,104*CGFloat(result.width)/CGFloat(result.height))}
                thumbnail=result
            }
    }
}

// Only the clip the user chose to play owns a decoder.
private struct InlineMovie:NSViewRepresentable {
    let asset:AVURLAsset
    func makeNSView(context:Context)->AVPlayerView {
        let view=AVPlayerView()
        view.controlsStyle = .inline
        view.player=AVPlayer(playerItem:AVPlayerItem(asset:asset))
        view.player?.play()
        return view
    }
    func updateNSView(_ view:AVPlayerView,context:Context) {}
    static func dismantleNSView(_ view:AVPlayerView,coordinator:()) {
        view.player?.pause()
        view.player=nil
    }
}

private struct ChatMovie:View {
    let url:URL
    @Binding var playing:URL?
    @State private var visible=false
    @State private var poster:CGImage?
    private var asset:AVURLAsset {
        AVURLAsset(url:url,options:[AVURLAssetReferenceRestrictionsKey:AVAssetReferenceRestrictions.forbidAll.rawValue])
    }

    var body:some View {
        Group {
            if playing==url {
                InlineMovie(asset:asset)
            }else {
                Button {playing=url} label:{
                    ZStack {
                        Color.black
                        if let poster {Image(decorative:poster,scale:2).resizable().scaledToFit()}
                        Image(systemName:"play.circle.fill").font(.system(size:32))
                            .symbolRenderingMode(.palette).foregroundStyle(.white,.black.opacity(0.58))
                    }.contentShape(Rectangle())
                }.buttonStyle(QuietButton()).accessibilityLabel("播放视频").help("播放视频")
            }
        }
        .frame(width:210,height:134).clipShape(HaloShape.control)
        .onGeometryChange(for:Bool.self) { p in
            guard let viewport=p.bounds(of:.scrollView) else{return true}
            return viewport.maxY>0 && viewport.minY<p.size.height
        } action:{ shown in
            visible=shown
            if !shown,playing==url {playing=nil}
        }
        .task(id:visible) {
            guard visible else{poster=nil;return}
            let generator=AVAssetImageGenerator(asset:asset)
            generator.maximumSize=CGSize(width:420,height:268)
            generator.appliesPreferredTrackTransform=true
            let frame=try? await generator.image(at:.zero).image
            if !Task.isCancelled {poster=frame}
        }
    }
}

struct ChatImageResult:View {
    @ObservedObject var m:Model
    let url:URL
    @Binding var writing:Bool
    @Binding var playing:URL?
    @State private var preview:URL?
    private var video:Bool {url.pathExtension=="mp4"}

    private func save(){
        let panel=NSSavePanel()
        panel.allowedContentTypes=[video ? .mpeg4Movie:.png]
        panel.nameFieldStringValue=video ? "Glimmer.mp4":"Glimmer.png"
        panel.begin {response in
            guard response == .OK,let target=panel.url else{return}
            let kind=video ? "视频":"图片"
            Task {
                do {
                    try await Task.detached(priority:.userInitiated) { [url] in
                        try Data(contentsOf:url,options:.mappedIfSafe).write(to:target,options:.atomic)
                    }.value
                    m.showNotice(kind+"已保存")
                }catch{m.showNotice(kind+"保存失败 请更换位置")}
            }
        }
    }
    private func action(_ icon:String,_ label:String,perform:@escaping ()->Void)->some View {
        Button(action:perform) {
            Image(systemName:icon).font(.system(size:14,weight:.medium))
                .frame(width:28,height:28).haloSurface(HaloShape.compact)
        }.buttonStyle(QuietButton()).help(label).accessibilityLabel(label)
    }
    var body:some View {
        HStack(alignment:.bottom,spacing:8) {
            if video {
                ChatMovie(url:url,playing:$playing)
            }else {
                Button {preview=url} label:{
                    ChatThumbnail(url:url)
                }.buttonStyle(QuietButton()).accessibilityLabel("预览图片").help("预览图片")
                    .quickLookPreview($preview)
            }
            VStack(spacing:8) {
                if !video,m.selected?.canEditImage==true {
                    action("pencil","用作参考图") {ChatAttachment.attach([url],to:m);writing=true}
                        .disabled(m.generating || m.phase != .ready)
                }
                action("square.and.arrow.down",video ? "保存视频":"保存图片",perform:save)
            }
        }
    }
}
