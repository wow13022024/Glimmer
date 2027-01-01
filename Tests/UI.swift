import AppKit
import SwiftUI

func checkScrollEntry() {
    for height:CGFloat in [24,36,56,62,64,72,82,112,114,800] {
        for clip:CGFloat in [50,154,202,210,232,254,266] {
            let distance=min(72,height,clip)
            func at(_ visible:CGFloat,fromTop:Bool,initial:CGFloat=0,layer:ScrollEntry.Layer = .row)->ScrollEntry {
                let y=fromTop ? height-visible:visible-clip
                let viewport=CGRect(x:0,y:y,width:344,height:clip)
                return ScrollEntry.motion(layer,height:height,viewport:viewport,initialTop:fromTop ? height-initial:initial-clip)
            }
            for top in [true,false] {
                let peak=min(4,distance*0.06)
                var last:CGFloat=0
                for pixel in 1...Int(distance) {
                    let part=CGFloat(pixel)/distance
                    let result=at(CGFloat(pixel),fromTop:top)
                    let content=at(CGFloat(pixel),fromTop:top,layer:.content)
                    precondition(result.offset==0,"整行位移会改变相邻卡片间距和点击位置")
                    precondition(content.opacity==1,"内容只随外框渐显一次")
                    let shift=abs(content.offset)
                    let displayed=CGFloat(pixel)-shift
                    precondition(displayed>last && displayed<=CGFloat(pixel),"刚露出就应贴着边缘且位移不能反向")
                    precondition(shift<=peak && (top ? content.offset<=0:content.offset>=0))
                    precondition(abs(result.opacity-(0.06+0.94*part*part*(3-2*part)))<0.0001)
                    last=displayed
                }
                for layer in [ScrollEntry.Layer.row,.content] {
                    let partial=distance*0.4
                    let midpoint=at(partial,fromTop:top,layer:layer)
                    precondition(abs(abs(midpoint.offset)-(layer == .row ? 0:peak))<0.0001)
                    for part:CGFloat in [0,1,0.4,0.7,0.1,1,0.4] {
                        let result=at(distance*part,fromTop:top,layer:layer)
                        if part==1 {precondition(result == .still)}
                        if part==0.4 {precondition(result==midpoint)}
                    }
                    precondition(at(partial,fromTop:top,initial:partial,layer:layer) == .still,"初始已可见的部分不应突然跳动")
                    precondition(at(min(height,clip),fromTop:top,layer:layer) == .still)
                }
            }
        }
        precondition(ScrollEntry.motion(.row,height:height,viewport:nil,initialTop:0) == .still)
    }
}

@MainActor func checkIconAppearance() {
    struct Probe:View {
        @Environment(\.appearsActive) var active
        var body:some View { (active ? Color.white:Color.black).frame(width:4,height:4) }
    }
    let glass=PanelGlass()
    func render(_ active:Bool)->Data {
        let surface=LauncherSurface(content:Probe(),glass:glass).environment(\.appearsActive,active)
        return ImageRenderer(content:surface).cgImage!.dataProvider!.data! as Data
    }
    let normal=render(true),inactive=render(false)
    precondition(normal != inactive)
    glass.holdActiveAppearance=true
    precondition(render(false)==normal && render(true)==normal)
    glass.holdActiveAppearance=false
    precondition(render(false)==inactive)
}

@MainActor func checkPickerRefresh() {
    let m=Model()
    let folder=m.portHome.path // isolated, empty test home
    m.folders=[folder]
    // Compare pixels, not TIFF metadata. Repeated SwiftUI renders can round
    // anti-aliased edges differently by up to two levels per 8-bit channel.
    func pixels<V:View>(_ view:V)->Data {
        let renderer=ImageRenderer(content:view)
        renderer.scale=2
        let image=renderer.cgImage!
        let context=CGContext(data:nil,width:image.width,height:image.height,bitsPerComponent:8,
            bytesPerRow:image.width*4,space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(image,in:CGRect(x:0,y:0,width:image.width,height:image.height))
        return Data(bytes:context.data!,count:context.bytesPerRow*image.height)
    }
    func same(_ a:Data,_ b:Data)->Bool {
        a==b || (a.count==b.count && zip(a,b).allSatisfy{abs(Int($0)-Int($1))<=2})
    }
    func footer()->Data {
        let picker=ModelBrowser(m:m,progress:m.scanProgress)
            .frame(width:390,height:336).frame(height:44,alignment:.bottom).clipped()
            .environment(\.colorScheme,.dark)
        return pixels(picker)
    }
    // Sample synchronously so even an instant scan cannot finish between frames.
    let idle=footer()
    m.scan(folder:folder)
    precondition(m.scanning && !m.manageFolder(folder))
    precondition(same(footer(),idle),"扫描期间目录按钮和硬件信息不应闪动")
    m.disableRouting()
    let item=LocalModel(backend:.splash,name:"Qwen4-35B-A3B-MLX-NVFP4-Abliterated65",notes:["DFlash2"],modelFormat:"MLX")
    m.models=[item]
    m.selected=item
    m.phase = .ready
    func header()->Data {
        let content=ModelHeader(m:m,selected:m.selected,selectable:m.selectable)
            .frame(width:308).environment(\.colorScheme,.dark)
        return pixels(content)
    }
    for busy in [false,true] {
        m.generating=busy
        let title=header(),bar=footer()
        m.scan()
        precondition(m.scanning && same(header(),title) && same(footer(),bar),"运行中刷新不应改变名称、标签或按钮外观")
        m.disableRouting()
        precondition(!m.scanning && same(header(),title) && same(footer(),bar))
    }
    m.phase = .off
}

@MainActor func checkFeatureOverflow() {
    let short="MLX · NVFP4"
    precondition(ModelFeatureLine.fit(short,width:240)==(short,0))
    for separator in [" · ","-","_","/",":","\\"," . ","–","—"] {
        let value=Array(repeating:"DFLASH2",count:9).joined(separator:separator)
        for width in stride(from:100,through:240,by:2) {
            let fit=ModelFeatureLine.fit(value,width:CGFloat(width))
            precondition(fit.travel>0 && value.hasPrefix(fit.prefix))
            precondition(fit.prefix.last?.isLetter==true || fit.prefix.last?.isNumber==true)
        }
    }
    for (time,offset) in [(0.0,0.0),(0.65,0),(1.15,-15),(1.65,-30),(2.2,-30),(2.8,-15),(3.3,0),(4.45,-15)] {
        precondition(abs(ModelFeatureLine.offset(travel:30,elapsed:time)-offset)<0.001)
    }
}

@MainActor private func checkPeriodTracking() {
    var period=0
    let picker=UsagePeriodPicker(period:Binding(get:{period},set:{period=$0}))
    let host=NSHostingView(rootView:picker)
    let window=NSWindow(contentRect:NSRect(x:0,y:0,width:135,height:28),styleMask:[],backing:.buffered,defer:false)
    window.contentView=host
    func firstSurface(_ view:NSView)->PressTracking.Surface? {
        if let surface=view as? PressTracking.Surface {return surface}
        for child in view.subviews {if let result=firstSurface(child) {return result}}
        return nil
    }
    host.layoutSubtreeIfNeeded()
    guard let surface=firstSurface(host) else {fatalError("统计周期未挂载")}
    surface.handle?(.press(22))
    surface.handle?(.drag(88))
    surface.handle?(.cancel)
    precondition(period==0,"取消拖动不能提交预览周期")
    surface.handle?(.press(22))
    surface.handle?(.drag(88))
    surface.handle?(.release(88))
    precondition(period==2,"取消后可正常拖动选择周期")
}

@MainActor private func checkPanelRecovery() {
    let primary=NSRect(x:0,y:0,width:1280,height:720)
    let side=NSRect(x:-1600,y:-50,width:1600,height:960)
    let frame=NSRect(x:-920,y:80,width:390,height:729)
    let target=NSPoint(x:445,y:544)
    precondition(LauncherWindow.recoveryTopLeft(frame,in:[primary,side])==nil)
    precondition(LauncherWindow.recoveryTopLeft(frame,in:[.zero])==nil)
    precondition(LauncherWindow.recoveryTopLeft(frame,in:[primary])==target)
    // The chat panel remains on the primary display while the main panel is fully above it.
    let above=NSRect(x:60,y:358,width:390,height:729)
    precondition(LauncherWindow.recoveryTopLeft(above,in:[primary])==target)
    precondition(LauncherWindow.recoveryTopLeft(above.offsetBy(dx:0,dy:-1),in:[primary])==nil)
    precondition(LauncherWindow.recoveryTopLeft(NSRect(x:60,y:-362,width:390,height:729),in:[primary])==nil)
    precondition(LauncherWindow.recoveryTopLeft(NSRect(x:1800,y:20,width:390,height:367),in:[side])==NSPoint(x:-995,y:614))
}

@MainActor private func checkGlassClipping() {
    let screen=CGRect(x:0,y:0,width:1920,height:1080)
    let side=screen.offsetBy(dx:-screen.width,dy:0)
    let glass=PanelGlass()
    let panel=CGRect(x:0,y:0,width:390,height:367)
    for (d,expected) in [(0,0.0),(8,0.5),(16,1.0),(144,1.0),(8,0.5),(0,0.0)] {
        let distance=CGFloat(d)
        for origin in [CGPoint(x:-distance,y:100),CGPoint(x:1530+distance,y:100),
                       CGPoint(x:200,y:-distance),CGPoint(x:200,y:713+distance)] {
            glass.update(panel.offsetBy(dx:origin.x,dy:origin.y),screens:[screen])
            precondition(glass.mix==expected,"Glass must retrace the same fade on all four edges")
        }
    }
    glass.update(panel.offsetBy(dx:-180,dy:100),screens:[side,screen])
    precondition(glass.mix==1,"A panel spanning two displays crosses a sampling boundary")
    glass.update(panel.offsetBy(dx:-500,dy:100),screens:[screen,side])
    precondition(glass.mix==0,"Restore native glass on the second display")
}

// Render just the actual continuous shapes. No screen capture or foreground window.
private func checkPanelEdges() {
    for scale in [1,2] {
        for (shape,w,h) in [(HaloShape.control,168,44),(HaloShape.panel,344,180),(HaloShape.row,338,62)] {
            let width=w*scale,height=h*scale
            let context=CGContext(data:nil,width:width,height:height,bitsPerComponent:8,bytesPerRow:width,
                                  space:CGColorSpaceCreateDeviceGray(),bitmapInfo:CGImageAlphaInfo.none.rawValue)!
            context.setFillColor(gray:0,alpha:1)
            context.fill(CGRect(x:0,y:0,width:width,height:height))
            context.scaleBy(x:CGFloat(scale),y:CGFloat(scale))
            context.setFillColor(gray:1,alpha:1)
            context.addPath(shape.path(in:CGRect(x:0,y:0,width:w,height:h)).cgPath)
            context.fillPath()
            let bytes=context.data!.assumingMemoryBound(to:UInt8.self)
            var levels=Set<UInt8>(),difference=0
            for y in 0..<height/2 {
                for x in 0..<width/2 {
                    let a=bytes[y*width+x],b=bytes[(y+1)*width-1-x],c=bytes[(height-y-1)*width+x]
                    difference=max(difference,abs(Int(a)-Int(b)),abs(Int(a)-Int(c)))
                    if a>0 && a<255 {levels.insert(a)}
                }
            }
            precondition(bytes[0]==0 && bytes[height/2*width]==255 && bytes[width/2]==255)
            precondition(levels.count>=5 && difference<=8,"Panel edges should be smooth and symmetric")
        }
    }
}

extension Delegate {
    func runUITest(){
        setbuf(stdout,nil)
        Task { [self] in
            checkPanelRecovery()
            checkGlassClipping()
            checkIconAppearance()
            checkPeriodTracking()
            checkPanelEdges()
            checkScrollEntry()
            checkPickerRefresh()
            let w=window!
            precondition(w.mainPanel.layer?.cornerCurve == .continuous && w.mainPanel.layer?.masksToBounds==true)
            let originalMenu=status.menu!
            let originalItems=originalMenu.items
            @MainActor func expectMenu(_ text:String){
                let items=status.menu!.items
                precondition(status.menu === originalMenu && items.elementsEqual(originalItems, by: { $0 === $1 }))
                precondition(items.map{$0.title}==["显示窗口",text,"网络共享","用量统计","退出软件"])
                precondition(!items.contains{$0.isSeparatorItem})
                let appItems=NSApp.mainMenu!.items[0].submenu!.items.filter{$0.target === self}
                precondition(appItems.map(\.action)==items.map(\.action))
                precondition(appItems.map(\.title)==items.map(\.title))
                precondition(appItems.map(\.state)==items.map(\.state))
                precondition(appItems.map(\.isEnabled)==items.map(\.isEnabled))
                precondition(appItems.last?.keyEquivalent=="q")
                print("status menu",items.map{$0.title})
            }
            expectMenu("启动模型")
            guard let button=status.button,let icon=button.image else {fatalError("no menu icon")}
            precondition(icon.isTemplate && icon.size==NSSize(width:18,height:18))
            print("menu item",button.frame,"image",icon.size,"status bar height",NSStatusBar.system.thickness)
            let idle=MenuBarIcon.idle,running=MenuBarIcon.running
            precondition(idle.size==running.size && running.isTemplate)
            var widths=[Int]()
            for icon in [idle,running] {
                let rep=NSBitmapImageRep(data:icon.tiffRepresentation!)!
                let midX=Int(8.25*CGFloat(rep.pixelsWide)/18),midY=Int(9.75*CGFloat(rep.pixelsHigh)/18)
                let width=(0..<rep.pixelsWide).filter {rep.colorAt(x:$0,y:midY)!.alphaComponent>0.4}
                let diameter=CGFloat(width.last!-width.first!+1)*icon.size.width/CGFloat(rep.pixelsWide)
                // The circle is 14.8 pt across. The glint extends beyond it.
                precondition(abs(diameter-14.8)<=0.5)
                precondition(rep.colorAt(x:midX,y:midY)!.alphaComponent==0)
                let gaps=zip(width,width.dropFirst()).filter{$1-$0>1}
                let ready=icon === running
                precondition(gaps.count==(ready ? 3:1))
                if ready {
                    let ratio=icon.size.width/CGFloat(rep.pixelsWide)
                    let innerCenter=CGFloat(gaps[2].0+gaps[0].1+1)*ratio/2
                    precondition(abs(innerCenter-8.25)<=0.5)
                }
                // The glint sits in the upper-right opening of the halo.
                let star=rep.colorAt(x:rep.pixelsWide*3/4,y:rep.pixelsHigh/4)!
                precondition(star.alphaComponent>0.7)
                print("menu halo",diameter,"glint visible, inner ring",ready)
                widths.append(width.count)
            }
            precondition(widths[1]>widths[0])
            func pause() async {try? await Task.sleep(nanoseconds:350_000_000)}
            @MainActor func mouse(_ type:NSEvent.EventType, _ x:CGFloat,_ y:CGFloat,in target:NSView?=nil,queuedClick:Int?=nil){
                let panel=target ?? w.mainPanel
                let point=panel.convert(NSPoint(x:x,y:panel.bounds.height-y),to:nil)
                let event=NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:w.windowNumber,context:nil,eventNumber:queuedClick ?? 1,clickCount:queuedClick ?? 1,pressure:type == .leftMouseUp ? 0:1)!
                if queuedClick != nil {NSApp.postEvent(event,atStart:false)}
                else {w.sendEvent(event)}
            }
            @MainActor func click(_ x:CGFloat,_ y:CGFloat,in target:NSView?=nil){
                mouse(.leftMouseDown,x,y,in:target)
                mouse(.leftMouseUp,x,y,in:target)
            }
            @MainActor func hold(_ x:CGFloat,_ y:CGFloat,in target:NSView?=nil,during change:()->Void) async {
                mouse(.leftMouseDown,x,y,in:target,queuedClick:1)
                try? await Task.sleep(for:.milliseconds(60))
                change()
                try? await Task.sleep(for:.milliseconds(70))
                mouse(.leftMouseUp,x,y,in:target,queuedClick:1)
                try? await Task.sleep(for:.milliseconds(100))
            }
            @MainActor func escape(repeated:Bool=false){
                let event=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:w.windowNumber,context:nil,characters:"\u{1b}",charactersIgnoringModifiers:"\u{1b}",isARepeat:repeated,keyCode:53)!
                NSApp.sendEvent(event)
            }
            @MainActor func scrollView(in view:NSView,height:CGFloat?=nil)->NSScrollView? {
                if let scroll=view as? NSScrollView,height==nil || scroll.contentSize.height==height {return scroll}
                for child in view.subviews {
                    if let scroll=scrollView(in:child,height:height){return scroll}
                }
                return nil
            }
            @MainActor func verifyPartialScroll(_ scroll:NSScrollView) async {
                let clip=scroll.contentView
                let origin=clip.bounds.minY
                let direction:Int32=origin>0 ? 1:-1
                // End a short trackpad gesture between rows, then reverse to the original position.
                for sign in [direction,-direction] {
                    let target=clip.bounds.minY-31*CGFloat(sign)
                    var expected=clip.bounds.minY
                    for (delta,phase) in [(4,1),(9,2),(9,2),(-5,2),(5,2),(9,2),(0,4)] {
                        let wheel=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,
                                          wheel1:sign*Int32(delta),wheel2:0,wheel3:0)!
                        wheel.setIntegerValueField(.scrollWheelEventScrollPhase,value:Int64(phase))
                        scroll.scrollWheel(with:NSEvent(cgEvent:wheel)!)
                        try? await Task.sleep(for:.milliseconds(22))
                        expected-=CGFloat(sign)*CGFloat(delta)
                        precondition(abs(clip.bounds.minY-expected)<1,"手势中途反向时应立即跟随")
                    }
                    for _ in 0..<6 {
                        try? await Task.sleep(for:.milliseconds(80))
                        precondition(abs(clip.bounds.minY-target)<1,"滚动结束后不应自动补齐整行")
                    }
                }
            }
            @MainActor func messageView(in view:NSView,text:String)->NSTextView? {
                if let label=view as? NSTextView,!label.isEditable,label.string==text {return label}
                for child in view.subviews {
                    if let label=messageView(in:child,text:text){return label}
                }
                return nil
            }
            @MainActor func checkTint(in view:NSView,text:String,token:String?=nil) {
                guard let label=messageView(in:view,text:text),let layout=label.layoutManager else{fatalError("缺少对话正文")}
                if token==nil {precondition(label.frame.width<100,"短消息不应占满整行")}
                let marked=token.map{(text as NSString).range(of:$0)} ?? NSRange(location:0,length:0)
                for index in 0..<text.utf16.count {
                    let color=layout.temporaryAttribute(.foregroundColor,atCharacterIndex:index,effectiveRange:nil)
                    precondition((color != nil)==NSLocationInRange(index,marked),"跨行词着色范围错误")
                }
            }
            @MainActor func snapshot(_ name:String){
                let shot=Process()
                shot.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture")
                shot.arguments=["-x","-o","-a","-l",String(w.windowNumber),NSTemporaryDirectory()+name+".png"]
                try! shot.run();shot.waitUntilExit()
                precondition(shot.terminationStatus==0)
            }
            await pause()
            while m.scanning {await pause()}
            if let test=ProcessInfo.processInfo.environment["CHAT_TEST"],!test.isEmpty {
                if test=="image" {
                    let initial=w.frame
                    let photo=LocalModel(backend:.image,name:"Qwen-Image",capabilities:["文生图","图生图","图像编辑"],modelFormat:"DIFFUSERS")
                    let flux=LocalModel(backend:.image,name:"FLUX.2-Klein-4B",capabilities:["文生图","图像编辑"],modelFormat:"MFLUX")
                    m.selected=photo
                    m.models=[photo,LocalModel(backend:.ollama,name:"qwen4:35b",capabilities:["文本","视觉"]),flux]
                    m.browsing=true;await pause()
                    guard let list=scrollView(in:w.mainPanel,height:202) else{fatalError("模型列表高度错误")}
                    precondition(abs((list.documentView?.frame.height ?? 0)-202)<1,"三个模型必须完整显示")
                    snapshot("ImagePicker")
                    m.models.append(LocalModel(backend:.gguf,name:"test-4"))
                    await pause()
                    precondition((list.documentView?.frame.height ?? 0)>202,"第四个模型应可滚动查看")
                    await verifyPartialScroll(list)
                    m.phase = .ready
                    m.folders=["/Models"]
                    await pause()
                    snapshot("ImagePickerRunning")
                    precondition(list.contentSize.height==202 && w.frame==initial)
                    click(72,341);await pause()
                    guard let managed=scrollView(in:w.mainPanel,height:202)?.documentView else{fatalError("目录列表不可见")}
                    precondition(managed.frame.height>0 && managed.frame.height<100,"运行时应能进入管理目录")
                    snapshot("ImagePickerFolders")
                    click(320,49);await pause()
                    precondition(m.browsing && (scrollView(in:w.mainPanel,height:202)?.documentView?.frame.height ?? 0)>202,"右上角返回应恢复模型卡片")
                    m.folders=[]
                    m.phase = .off
                    escape();await pause()
                    var video=LocalModel(backend:.image,name:"LTX-2.5",capabilities:["文生视频","图生视频"],modelFormat:"MLX",
                                         imagePipeline:"ltx-mlx",videoSizes:["512x320","704x448","768x512","0x0","invalid"])
                    await hold(300,222) {m.apply(video)}
                    precondition(!m.choosingContext,"松开旧模型的尺寸按钮不应打开新模型的选择页")
                    precondition(m.imageSize=="704x448" && m.videoSeconds==3 && video.referenceLimit==1)
                    click(300,222);await pause()
                    precondition(m.choosingContext && w.frame==initial)
                    guard let short=scrollView(in:w.mainPanel,height:210) else{fatalError("少于三行仍应预留三行位置")}
                    precondition(short.documentView?.frame.height==64)
                    snapshot("VideoOptionsShort")
                    click(75,185);await pause()
                    precondition(m.choosingContext && m.imageSize=="704x448","视频尺寸下方留白不应穿透")
                    click(306,112);await pause()
                    precondition(m.imageSize=="768x512")
                    @MainActor func dragDuration(from:CGFloat,to:CGFloat,seconds:Int) async {
                        mouse(.leftMouseDown,from,324,queuedClick:1)
                        mouse(.leftMouseDragged,to,324,queuedClick:1)
                        mouse(.leftMouseUp,to,324,queuedClick:1)
                        await pause()
                        precondition(m.videoSeconds==seconds,"时长滑块应固定在三行下方")
                    }
                    await dragDuration(from:185,to:290,seconds:5)
                    m.setVideoSeconds(6)
                    escape();await pause()
                    m.apply(photo)
                    let choices=Array(ImageOptions.videoSizes.prefix(11))
                    video.videoSizes=choices
                    m.apply(video)
                    precondition(m.imageSize=="768x512" && m.videoSeconds==5 && !m.choosingContext)
                    click(300,222);await pause()
                    guard let grid=scrollView(in:w.mainPanel,height:210) else{fatalError("多于三行应在尺寸区内滚动")}
                    precondition(grid.documentView?.frame.height==283 && w.frame==initial)
                    snapshot("VideoOptions")
                    await verifyPartialScroll(grid)
                    grid.contentView.scroll(to:NSPoint(x:0,y:73))
                    grid.reflectScrolledClipView(grid.contentView)
                    await pause()
                    await dragDuration(from:284,to:185,seconds:3)
                    click(190,258);await pause()
                    precondition(m.imageSize==choices.last && m.videoSeconds==3)
                    escape();await pause()
                    m.apply(photo)
                    m.apply(video)
                    click(300,222);await pause()
                    precondition(m.imageSize==choices.last && m.videoSeconds==3 && w.frame==initial)
                    precondition(scrollView(in:w.mainPanel,height:210)?.contentView.bounds.minY==73,"重新打开应显示已选择的视频尺寸")
                    snapshot("VideoOptionsScrolled")
                    video.videoSizes=["576x576"]
                    m.apply(video);await pause()
                    precondition(m.choosingContext && m.imageSize=="576x576" && m.videoSeconds==3)
                    let narrowed=scrollView(in:w.mainPanel,height:210)
                    precondition(narrowed?.documentView?.frame.height==64 && narrowed?.contentView.bounds.minY==0)
                    escape();await pause()
                    let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,capabilities:["文生图","图像编辑"],modelFormat:"MLX")
                    precondition(ImageOptions.sizes.allSatisfy{ImageOptions.validSize($0)})
                    precondition(ImageOptions.h3Sizes.allSatisfy{ImageOptions.validSize($0,h3:true)})
                    // Exercise the strength-only layout with a fixed-step test fixture.
                    var strengthOnly=h3
                    strengthOnly.capabilities=["图像编辑","图生图"]
                    for (model,height,offset,last) in [(photo,154,82,"1536x1024"),(flux,210,0,"1536x1024"),
                                                       (strengthOnly,210,73,"2048x1152"),(h3,266,92,"2048x1152")] {
                        m.selected=model
                        m.imageSize="1024x1024"
                        m.choosingContext=true;await pause()
                        guard let sizes=scrollView(in:w.mainPanel,height:CGFloat(height)) else{fatalError("尺寸列表高度不符")}
                        precondition(sizes.documentView?.frame.height==CGFloat(height+offset))
                        if offset>0 {await verifyPartialScroll(sizes)}
                        if height==210 {snapshot(offset==0 ? "ImageStepsOnly":"ImageStrengthOnly")}
                        sizes.contentView.scroll(to:NSPoint(x:0,y:CGFloat(offset)))
                        sizes.reflectScrolledClipView(sizes.contentView)
                        await pause()
                        click(306,80+CGFloat(height)-32);await pause()
                        precondition(m.imageSize==last && w.frame==initial)
                        m.choosingContext=false;await pause()
                        m.choosingContext=true;await pause()
                        precondition(scrollView(in:w.mainPanel)?.contentView.bounds.minY==CGFloat(offset),"重新打开应显示选中的尺寸")
                        m.choosingContext=false;await pause()
                    }
                    m.selected=photo
                    m.imageSize="1024x1024"
                    click(300,222);await pause()
                    precondition(m.choosingContext && w.frame==initial)
                    snapshot("ImageOptions")
                    click(75,119);await pause()
                    precondition(m.imageSize=="512x512")
                    escape();await pause()
                    precondition(!m.choosingContext)
                    snapshot("ImageIdle")
                    m.selected=LocalModel(backend:.compatible,name:"Managed",maxContext:1048576)
                    await pause();snapshot("ManagedContext")
                    m.selected=photo
                    await pause()
                    m.phase = .loading
                    await pause();await pause();snapshot("ImageLoading")
                    m.phase = .ready
                    try? await Task.sleep(for:.milliseconds(55));snapshot("ImageTransition")
                    await pause();snapshot("ImageReady")
                    m.choosingContext=true;await pause()
                    m.generating=true;await pause()
                    precondition(!m.choosingContext,"对话生成时应退出无法继续调整的尺寸页")
                    m.generating=false;await pause()
                    m.browsing=true;await pause()
                    m.generating=true;await pause()
                    precondition(!m.browsing,"对话生成时应退出无法继续选择的模型列表")
                    m.generating=false
                    m.pending=(photo,nil)
                    m.phase = .stopping
                    try? await Task.sleep(for:.milliseconds(55));snapshot("ImageSwitch")
                    m.phase = .off
                    m.pending=nil
                    m.phase = .starting
                    m.phase = .ready
                    await pause()
                    click(240,323);await pause()
                    guard let chat=w.chatPanel,let editor=w.firstResponder as? ImagePasteCell.Editor else{fatalError("图片编辑器未获得焦点")}
                    snapshot("ImagePrompt")
                    let paste=NSPasteboard.withUniqueName()
                    let file=Bundle.main.url(forResource:"icon_128x128",withExtension:"png")!
                    let bytes=try! Data(contentsOf:file)
                    paste.setData(Data([1,2,3]),forType:.png)
                    precondition(editor.readSelection(from:paste) && m.imageInputs.isEmpty && m.notice != nil)
                    paste.clearContents()
                    m.notice=nil
                    paste.setData(bytes,forType:.png)
                    precondition(editor.readSelection(from:paste) && m.imageInputs==[bytes])
                    paste.clearContents()
                    paste.setString("更换背景",forType:.string)
                    precondition(editor.readSelection(from:paste))
                    paste.releaseGlobally()
                    await pause()
                    precondition(m.draft=="更换背景")
                    await hold(42,chat.frame.height-43,in:chat) {
                        m.apply(video)
                        m.imageInputs=[bytes]
                        m.draft="云层移动"
                    }
                    precondition(m.imageInputs==[bytes] && m.draft=="云层移动","切换模型后松开按钮不应移除新会话的参考图")
                    m.apply(photo);await pause()
                    precondition(m.imageInputs==[bytes] && m.draft=="更换背景")
                    ChatAttachment.attach([bytes,bytes],to:m)
                    precondition(m.imageInputs==[bytes] && m.notice != nil,"单图引擎不能静默丢图")
                    m.notice=nil
                    let store=m.imageStore(photo)
                    var multi=photo
                    multi.imagePipeline="QwenImage21Pipeline"
                    m.selected=multi
                    for n in [9,10] {
                        ChatAttachment.attach(Array(repeating:bytes,count:n-m.imageInputs.count),to:m)
                        precondition(m.imageInputs.count==n)
                        let group=try! store.references(m.imageInputs)
                        m.turns=[group,["role":"user","content":"生成一张海报"]]
                        await pause();snapshot("ImageChatGrid\(n)")
                        store.discard(group)
                    }
                    m.selected=photo
                    m.imageInputs=[bytes]
                    let history=[try! store.references([bytes]),["role":"user","content":"生成一个光环图标"],try! store.result(bytes)]
                    m.turns=history
                    await pause();snapshot("ImageChat")
                    click(42,chat.frame.height-43,in:chat);await pause()
                    precondition(m.imageInputs.isEmpty && m.draft=="更换背景")
                    m.chat=false;m.phase = .off
                    try? await Task.sleep(for:.milliseconds(55));snapshot("ImageStop")
                    await pause()
                    precondition(w.frame==initial)
                    m.apply(flux)
                    precondition(m.turns.isEmpty)
                    m.apply(photo)
                    precondition(m.turns==history && m.imageSize=="512x512")
                    await pause()
                    click(240,323);await pause()
                    precondition(m.chat && m.phase == .off && w.chatPanel != nil)
                    let expanded=w.frame
                    @MainActor func confirmationFrame(_ view:AnyObject,_ identifier:String)->NSRect? {
                        if view.accessibilityIdentifier?()==identifier {return view.accessibilityFrame?()}
                        for child in view.accessibilityChildren?() ?? [] {
                            if let frame=confirmationFrame(child as AnyObject,identifier) {return frame}
                        }
                        return nil
                    }
                    @MainActor func confirm(_ view:AnyObject,_ label:String)->Bool {
                        if view.accessibilityRole?()?.rawValue=="AXButton",view.accessibilityLabel?()==label {
                            return view.accessibilityPerformPress?()==true
                        }
                        return (view.accessibilityChildren?() ?? []).contains{confirm($0 as AnyObject,label)}
                    }
                    let chatPanel=w.chatPanel!
                    let chatBounds=w.convertToScreen(chatPanel.convert(chatPanel.bounds,to:nil))
                    for action in ["取消","空白","Esc","滚动","清空"] {
                        // The glass padding to the left of the eraser symbol is also clickable.
                        click(308,31,in:chatPanel);await pause()
                        guard let card=confirmationFrame(w,"chatClearConfirmation") else{fatalError("缺少清空确认框")}
                        precondition(abs(card.midX-chatBounds.midX)<=1 && abs(card.midY-chatBounds.midY)<=1 && chatBounds.contains(card),
                                     "清空确认框应在下方对话区正中")
                        precondition(!NSApp.windows.contains{$0.isVisible && $0.accessibilityRole()?.rawValue=="AXPopover"})
                        precondition(w.attachedSheet==nil && w.frame==expanded)
                        switch action {
                        case "空白":
                            click(195,chatPanel.bounds.midY-32,in:chatPanel);await pause()
                            precondition(confirmationFrame(w,"chatClearConfirmation") != nil)
                            click(24,145,in:chatPanel)
                        case "Esc":escape()
                        case "滚动":
                            let wheel=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:8,wheel2:0,wheel3:0)!
                            wheel.location=CGPoint(x:card.midX,y:NSScreen.screens[0].frame.maxY-card.midY)
                            NSApp.sendEvent(NSEvent(cgEvent:wheel)!)
                        default:
                            if action=="清空" {
                                snapshot("ImageClear")
                                let capture=try! Data(contentsOf:URL(fileURLWithPath:NSTemporaryDirectory()+"ImageClear.png"))
                                let bitmap=NSBitmapImageRep(data:capture)!
                                let middle=bitmap.pixelsHigh*373/Int(expanded.height)
                                precondition(bitmap.colorAt(x:bitmap.pixelsWide/2,y:middle)!.alphaComponent==0,"对话间隔必须保持透明")
                            }
                            precondition(confirm(w,action))
                        }
                        await pause()
                        precondition(confirmationFrame(w,"chatClearConfirmation")==nil && w.frame==expanded && m.chat)
                        if action != "清空" {precondition(m.turns==history && m.hasChatContent)}
                    }
                    precondition(!m.hasChatContent && !fm.fileExists(atPath:store.directory.path))
                    m.chat=false
                    m.page = .usage
                    let sd=LocalModel(backend:.image,name:"SDXL",modelFormat:"SD.CPP")
                    for (name,model,count) in [
                        ("Tokens",photo,UsageCount(calls:1,reported:1,input:44,output:4096,timedTokens:4096,seconds:5,estimated:true,images:1,imageSeconds:5,estimatedImageTokens:true)),
                        ("Prompt",flux,UsageCount(calls:1,reported:1,input:44,images:1,imageSeconds:5)),
                        ("NoTokens",sd,UsageCount(calls:1,images:1,imageSeconds:5)),
                        ("Video",video,UsageCount(calls:1,images:1,imageSeconds:90))
                    ] {
                        m.selected=model
                        m.usage.record(count,model:model)
                        m.usage.record(count,model:model)
                        m.usage.record(count,model:model,lan:true)
                        await pause()
                        precondition(w.frame==initial)
                        snapshot("ImageUsage"+name)
                    }
                    m.page = .settings;await pause()
                    guard let settings=scrollView(in:w.contentView!,height:254) else{fatalError("Missing settings")}
                    settings.contentView.scroll(to:NSPoint(x:0,y:264))
                    settings.reflectScrolledClipView(settings.contentView)
                    await pause()
                    let resetY=w.frame.height-settings.convert(settings.bounds,to:nil).maxY+28+66*6-settings.contentView.bounds.minY
                    let idle=m.idleEnabled
                    for action in ["滚动","框内滚轮","空白","Esc","取消","重置"] {
                        precondition(!m.usage.rows.isEmpty)
                        click(322,resetY);await pause()
                        if action=="滚动" {snapshot("GlimmerUsageReset")}
                        guard let card=confirmationFrame(w,"usageResetConfirmation") else{fatalError("Missing inline usage confirmation")}
                        let panel=w.convertToScreen(w.mainPanel.convert(w.mainPanel.bounds,to:nil))
                        precondition(abs(card.midX-panel.midX)<=1 && abs(card.midY-panel.midY)<=1,"重置确认框需在主面板中间")
                        precondition(!NSApp.windows.contains{$0.isVisible && $0.accessibilityRole()?.rawValue=="AXPopover"})
                        switch action {
                        case "滚动":await verifyPartialScroll(settings)
                        case "框内滚轮":
                            let wheel=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:8,wheel2:0,wheel3:0)!
                            wheel.location=CGPoint(x:card.midX,y:NSScreen.screens[0].frame.maxY-card.midY)
                            NSApp.sendEvent(NSEvent(cgEvent:wheel)!)
                        case "空白":
                            click(195,145);await pause()
                            precondition(confirmationFrame(w,"usageResetConfirmation") != nil,"点确认框内的标题不应触发背景操作")
                            click(329,resetY-66)
                        case "Esc":escape()
                        default:precondition(confirm(w,action))
                        }
                        await pause()
                        precondition(confirmationFrame(w,"usageResetConfirmation")==nil && m.page == .settings && w.frame==initial)
                        precondition(m.idleEnabled==idle && m.usage.rows.isEmpty==(action=="重置"))
                    }
                    print("Image settings, three cards, text/image paste, history, attachment removal and usage reset OK")
                    NSApp.terminate(nil)
                    return
                }
                if test=="share" {
                    let height=w.frame.height
                    m.testingHost=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0")
                    for name in ["play","square","chevron-up","message-square","layout-grid","book-open","settings","coffee","arrow-up-right","external-link","mail","power","plug-zap","eye-off","dock","gauge","monitor","globe","box"] {
                        precondition(NSImage(named:name+".svg") != nil,"缺少图标 "+name)
                    }
                    snapshot("HaloBeforeStart")
                    m.error="此架构不受支持，请更换 MLX 环境。"
                    await pause()
                    precondition(w.frame.height==height)
                    snapshot("HaloStartFailure")
                    m.error=""
                    m.phase = .starting
                    m.phase = .stopping
                    m.phase = .off
                    await pause()
                    precondition(m.displayPhase == .off && w.frame.height==height)
                    expectMenu("启动模型")
                    m.phase = .starting
                    precondition(!status.menu!.items[1].isEnabled)
                    await pause()
                    expectMenu("正在加载")
                    precondition(status.menu!.items[1].isEnabled)
                    precondition(m.displayPhase == .loading)
                    await pause();snapshot("HaloStarting")
                    m.phase = .loading
                    expectMenu("正在加载")
                    await pause();snapshot("HaloLoading")
                    m.phase = .stopping
                    precondition(m.displayPhase == .loading && !status.menu!.items[1].isEnabled)
                    m.phase = .off
                    await pause()
                    expectMenu("启动模型")
                    status.menu!.performActionForItem(at:2)
                    await pause()
                    precondition(m.page == .sharing && m.access==nil && w.frame.height==height)
                    precondition(!m.shareEnabled)
                    snapshot("HaloShareOff")
                    let originalFrame=w.frame
                    m.setUnifiedAccess(true);await pause()
                    snapshot("HaloShareOne")
                    m.setUnifiedAccess(false);await pause()
                    precondition(!m.shareEnabled && w.frame==originalFrame && m.localAPIURL==m.endpoint+"/v1")
                    mouse(.leftMouseDown,234,110)
                    mouse(.leftMouseDragged,243,110);await pause();snapshot("HaloHalfOn")
                    mouse(.leftMouseDragged,291,110);await pause();snapshot("HaloStretchRight")
                    precondition(!m.shareEnabled && m.access==nil)
                    mouse(.leftMouseUp,291,110);await pause()
                    precondition(m.shareEnabled && m.access != nil)
                    mouse(.leftMouseDown,252,110)
                    mouse(.leftMouseDragged,243,110);await pause();snapshot("HaloHalfOff")
                    mouse(.leftMouseDragged,191,110);await pause();snapshot("HaloStretchLeft")
                    precondition(m.shareEnabled)
                    mouse(.leftMouseUp,191,110);await pause()
                    precondition(!m.shareEnabled && w.frame==originalFrame)
                    mouse(.leftMouseDown,234,110)
                    mouse(.leftMouseDragged,251,110)
                    mouse(.leftMouseDragged,239,110)
                    mouse(.leftMouseUp,239,110);await pause()
                    precondition(!m.shareEnabled)
                    click(245,110);await pause()
                    precondition(m.shareEnabled && m.access != nil)
                    m.phase = .loading
                    await pause()
                    expectMenu("正在加载")
                    precondition(m.shareEnabled && m.access != nil && m.phase.rawValue=="加载中")
                    precondition(m.showSharedModelLoading)
                    precondition(m.readySince==nil && ModelRuntime.label(3661)=="01:01:01")
                    m.phase = .ready
                    guard let start=m.readySince else {fatalError("就绪后未开始计时")}
                    precondition(!m.showSharedModelLoading)
                    await pause()
                    guard let first=m.access else {fatalError("共享开关未开启 " + m.shareError)}
                    precondition(first.url.hasPrefix("http://127.0.0.1:") && status.menu!.items[2].state == .on)
                    snapshot("HaloShare")
                    click(354,51);await pause()
                    precondition(m.page==nil && m.access != nil && m.readySince==start)
                    snapshot("HaloStopAction")
                    status.menu!.performActionForItem(at:2)
                    await pause()
                    m.phase = .stopping
                    precondition(m.shareEnabled && m.access != nil && status.menu!.items[2].state == .on)
                    precondition(m.displayPhase == .ready)
                    await pause()
                    expectMenu("正在停止")
                    precondition(!status.menu!.items[1].isEnabled)
                    m.phase = .off
                    precondition(m.readySince==nil)
                    m.phase = .ready
                    precondition(m.readySince != nil && m.readySince != start)
                    await pause()
                    expectMenu("停止模型")
                    precondition(status.menu!.items[1].isEnabled)
                    precondition(m.access?.verifier==first.verifier)
                    m.resetShareKey()
                    await pause()
                    guard let second=m.access else {fatalError("密钥未能重置")}
                    precondition(second.verifier != first.verifier && second.url==first.url)
                    click(245,110)
                    try? await Task.sleep(for:.milliseconds(45))
                    snapshot("HaloClosingShare")
                    await pause()
                    precondition(!m.shareEnabled && m.access==nil && status.menu!.items[2].state == .off)
                    snapshot("HaloClosedShare")
                    click(245,110)
                    try? await Task.sleep(for:.milliseconds(45))
                    snapshot("HaloOpeningShare")
                    await pause()
                    precondition(m.shareEnabled && m.access?.verifier==second.verifier)
                    click(245,110);await pause()
                    m.phase = .off
                    m.phase = .ready
                    await pause()
                    precondition(!m.shareEnabled && m.access==nil)
                    click(354,51);await pause()
                    m.phase = .stopping
                    await pause()
                    precondition(m.page==nil && m.displayPhase == .stopping)
                    snapshot("HaloStopping")
                    m.phase = .off
                    m.borrowed=true
                    m.phase = .ready
                    await pause()
                    precondition(m.readySince==nil)
                    expectMenu("断开连接")
                    snapshot("HaloDisconnect")
                    m.phase = .off
                    m.borrowed=false
                    print("share UI toggle, restore, reset, revoke and stop OK")
                    NSApp.terminate(nil)
                    return
                }
                let live=test=="live"
                if live {
                    guard let qwen=m.models.first(where:{$0.name=="qwen4:35b-a3b-dflash2-nvfp4" && $0.backend == .ollama}) else {fatalError("需要本机 Qwen4 模型")}
                    m.select(qwen)
                    status.menu!.performActionForItem(at:1)
                    for _ in 0..<250 {
                        if m.phase == .ready || !m.error.isEmpty {break}
                        await pause()
                    }
                    guard m.phase == .ready else{fatalError(m.error)}
                }else{m.phase = .ready}
                await pause()
                expectMenu(m.borrowed ? "断开连接":"停止模型")
                let showingActiveRing=button.image?.tiffRepresentation==running.tiffRepresentation
                show();await pause()
                let screen=w.screen!.visibleFrame
                let size=w.frame.size
                precondition(size==NSSize(width:390,height:367))
                let chatHeight:CGFloat=350
                let extensionHeight=chatHeight+12
                let origin=NSPoint(x:w.frame.minX,y:floor(min(screen.maxY-size.height,screen.minY+extensionHeight+18)))
                w.setFrameOrigin(origin);await pause()
                let mainFrame=w.frame
                @MainActor func attachedChat()->NSView {
                    guard m.chat,let chat=w.chatPanel,chat.window===w,w.isVisible,w.isKeyWindow else {fatalError("对话和主界面必须共用活动窗口")}
                    precondition(w.frame.size==NSSize(width:size.width,height:size.height+extensionHeight))
                    precondition(w.mainPanel.frame==NSRect(x:0,y:extensionHeight,width:size.width,height:size.height))
                    precondition(chat.frame==NSRect(x:0,y:0,width:size.width,height:chatHeight))
                    return chat
                }
                click(328,323);await pause()
                precondition(m.page == .navigation && !m.chat)
                click(46,53);await pause()
                precondition(m.page==nil && w.frame==mainFrame)
                snapshot("ChatMain")
                click(240,323);await pause()
                let first=attachedChat()
                precondition(w.convertToScreen(w.mainPanel.frame)==mainFrame && w.firstResponder is NSTextView)
                snapshot("ChatPrompt")
                w.makeFirstResponder(nil);await pause()
                click(90,first.frame.height-29,in:first);await pause()
                guard let field=w.firstResponder as? NSTextView else {
                    if live {m.stop();while m.phase != .off {await pause()}}
                    fatalError("input did not focus")
                }
                let question="一加一等于几"
                field.insertText(question,replacementRange:NSRange(location:NSNotFound,length:0))
                await pause()
                precondition(m.draft==question)
                click(214,323);await pause()
                precondition(!m.chat && first.window==nil && w.frame==mainFrame)
                click(266,323);await pause()
                let chat=attachedChat()
                precondition(w.isKeyWindow && m.draft==question)
                guard let editor=w.firstResponder as? NSTextView else {fatalError("failed to reopen with draft")}
                snapshot("ChatAgain")
                print("reopen selection",editor.selectedRange())
                editor.insertText("？",replacementRange:NSRange(location:NSNotFound,length:0))
                await pause()
                precondition(m.draft==question+"？")
                print("resumed draft",m.draft)
                if live {
                    let enter=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:w.windowNumber,context:nil,characters:"\r",charactersIgnoringModifiers:"\r",isARepeat:false,keyCode:36)!
                    NSApp.sendEvent(enter);await pause()
                    print("enter",m.draft,m.turns.count,m.error)
                    click(240,323);await pause()
                    for _ in 0..<240 {if !m.generating{break};await pause()}
                    print("received",m.turns.last?["content"] ?? "-",m.error)
                    click(240,323);await pause()
                    let answer=attachedChat()
                    snapshot("ChatAnswer")
                    if let f=w.firstResponder as? NSTextView {
                        f.insertText("请只回答 2+3 的答案",replacementRange:NSRange(location:NSNotFound,length:0))
                        await pause()
                        click(348,answer.frame.height-43,in:answer);await pause()
                        for _ in 0..<240 {if !m.generating{break};await pause()}
                    }
                    print("by click",m.turns.count,m.turns.last?["content"] ?? "-",m.error)
                    click(240,323);await pause()
                    status.menu!.performActionForItem(at:1)
                    while m.phase != .off {await pause()}
                    precondition(m.turns.count==4 && m.turns.allSatisfy{!($0["content"] ?? "").isEmpty})
                }else{
                    let inputWidth=editor.visibleRect.width
                    let longDraft=String(repeating:"a",count:1200)
                    editor.selectAll(nil)
                    editor.insertText(longDraft,replacementRange:NSRange(location:NSNotFound,length:0))
                    await pause()
                    precondition(m.draft==longDraft && abs(editor.visibleRect.width-inputWidth)<=1,"长输入不应挤占发送按钮")
                    editor.selectAll(nil)
                    editor.insertText(question+"？",replacementRange:NSRange(location:NSNotFound,length:0))
                    await pause()
                    for hidden in [true,false] {
                        m.setHideDockIcon(hidden);await pause()
                        precondition(NSApp.isActive && w.isKeyWindow && w.firstResponder is NSTextView)
                    }
                    click(112,132);await pause()
                    precondition(m.browsing)
                    click(120,100);await pause()
                    guard let filter=w.firstResponder as? NSTextView else {fatalError("模型搜索框未聚焦")}
                    filter.insertText("测试",replacementRange:NSRange(location:NSNotFound,length:0))
                    await pause()
                    precondition(filter.string=="测试" && m.draft==question+"？")
                    click(90,chat.frame.height-43,in:chat);await pause()
                    precondition((w.firstResponder as? NSTextView)?.string==m.draft)
                    click(354,53);await pause()
                    precondition(!m.browsing && attachedChat()===chat)
                    let linkedFrame=chat.frame
                    for page:Model.Page in [.navigation,.settings,.sharing,.usage] {
                        m.page=page;await pause()
                        precondition(w.convertToScreen(w.mainPanel.frame)==mainFrame && attachedChat().frame==linkedFrame)
                    }
                    m.page=nil
                    m.showNotice("端口已被占用 请稍后重试");await pause()
                    precondition(w.convertToScreen(w.mainPanel.frame)==mainFrame && attachedChat().frame==linkedFrame)
                    m.notice=nil
                    guard let messages=scrollView(in:chat) else{fatalError("缺少对话列表")}
                    m.turns=[["role":"user","content":"你好"],["role":"assistant","content":"Glimmer"]]
                    await pause()
                    snapshot("ChatMessages")
                    let other=NSWindow(contentRect:NSRect(x:0,y:0,width:50,height:50),styleMask:.titled,backing:.buffered,defer:false)
                    other.alphaValue=0
                    other.orderBack(nil)
                    other.makeKey();await pause()
                    precondition(!w.isKeyWindow && other.isKeyWindow && m.draft==question+"？")
                    snapshot("ChatInactive")
                    w.makeKey();other.orderOut(nil);await pause()
                    precondition(attachedChat()===chat && messages.contentSize.height==215)
                    checkTint(in:messages,text:"你好")
                    checkTint(in:messages,text:"Glimmer")
                    let initial=messages.documentView!.frame.size
                    let token=String(repeating:"Glimmer",count:100)
                    let answer="示例 "+token+" 结束"
                    m.turns[1]["content"]=answer
                    await pause()
                    checkTint(in:messages,text:answer,token:token)
                    let expanded=messages.documentView!.frame.size
                    precondition(expanded.height>initial.height && expanded.width<=messages.contentSize.width)
                    guard let reply=messageView(in:messages,text:answer) else{fatalError("缺少回复")}
                    let selection=NSRange(location:4,length:5)
                    precondition(w.makeFirstResponder(reply))
                    reply.setSelectedRange(selection)
                    m.turns[1]["content"]! += String(repeating:"续写",count:60)
                    await pause()
                    precondition(w.firstResponder===reply && reply.selectedRange()==selection,"续写时应保留复制焦点和选区")
                    @MainActor func checkBottom(){
                        precondition(abs(messages.documentView!.frame.maxY-messages.contentView.bounds.maxY)<=1,"最新消息超出可见区域")
                    }
                    checkBottom()
                    precondition(w.convertToScreen(w.mainPanel.frame)==mainFrame && m.draft==question+"？")
                    // Moving through the lower edge must preserve both panels and the text selection.
                    for offset:CGFloat in [222,110,0] {
                        let point=NSPoint(x:origin.x+28,y:screen.minY+offset+size.height)
                        w.setFrameTopLeftPoint(point);await pause()
                        precondition(attachedChat()===chat && w.frame.minY==screen.minY+offset-extensionHeight)
                        precondition(w.frame.minX==point.x && w.frame.maxY==point.y)
                        precondition(w.firstResponder===reply && reply.selectedRange()==selection)
                        checkBottom()
                    }
                    let reading=messages.contentView.bounds.minY-12
                    messages.contentView.scroll(to:NSPoint(x:0,y:reading))
                    messages.reflectScrolledClipView(messages.contentView)
                    await pause()
                    m.turns[1]["content"]! += String(repeating:"续写",count:30)
                    await pause()
                    precondition(abs(messages.contentView.bounds.minY-reading)<=1,"刚开始上翻时续写不能拉回底部")
                    messages.contentView.scroll(to:NSPoint(x:0,y:100))
                    messages.reflectScrolledClipView(messages.contentView)
                    await pause()
                    w.setFrameTopLeftPoint(NSPoint(x:origin.x,y:mainFrame.maxY));await pause()
                    precondition(attachedChat()===chat)
                    m.turns[1]["content"]! += String(repeating:"后续",count:30)
                    await pause()
                    precondition(abs(messages.contentView.bounds.minY-100)<=1,"回看历史时不应被拉回末尾")
                    w.performClose(nil);await pause()
                    precondition(!w.isVisible && m.chat)
                    status.menu!.performActionForItem(at:0);await pause()
                    let restored=attachedChat()
                    click(354,31,in:restored);await pause()
                    precondition(!m.chat && restored.window==nil && w.isVisible && w.frame==mainFrame)
                    precondition(m.draft==question+"？" && m.turns.count==2)
                    w.setFrameOrigin(NSPoint(x:origin.x,y:screen.minY));await pause()
                    let low=w.frame
                    click(240,323);await pause()
                    precondition(attachedChat().frame.height==chatHeight && w.frame.maxY==low.maxY)
                    click(240,323);await pause()
                    precondition(!m.chat && w.frame==low)
                    w.setFrameOrigin(origin);await pause()
                    print("Shared focus, fixed offscreen placement, hide, reopen and close OK")
                    // An edit-only fixture rejects accidental sends before any network access.
                    let edit=LocalModel(backend:.image,name:"edit-only",capabilities:["图像编辑"])
                    let second=LocalModel(backend:.gguf,name:"second")
                    m.selected=edit
                    m.notice=nil
                    m.chat=true
                    m.generating=true
                    await pause()
                    let pane=attachedChat()
                    await hold(345,307,in:pane){m.generating=false}
                    precondition(m.notice==nil && m.draft==question+"？","停止按钮不能误发下一条草稿")
                    await hold(318,31,in:pane){m.selected=second;m.draft="第二份草稿"}
                    precondition(m.draft=="第二份草稿" && m.turns.count==2,"切换模型后不能清空新会话")
                    await hold(345,307,in:pane){m.selected=edit}
                    precondition(m.notice==nil && m.draft=="第二份草稿","不能向新的模型发送旧会话输入")
                    await hold(120,324){m.selected=second}
                    precondition(m.phase == .ready,"切换期间松手不能停止新模型")
                    m.phase = .loading
                    await pause()
                    await hold(120,324){m.phase = .ready}
                    precondition(m.phase == .ready,"取消加载时松手不能停止已经就绪的模型")
                    m.chat=false
                    await pause()
                    m.turns=[]
                    m.phase = .off
                    m.models=(0..<48).map {LocalModel(backend:.ollama,name:"test-\($0)",maxContext:8192)}
                    m.browsing=true;await pause()
                    guard let list=scrollView(in:w.contentView!) else{fatalError("缺少模型列表")}
                    list.contentView.scroll(to:NSPoint(x:0,y:640))
                    list.reflectScrolledClipView(list.contentView)
                    await pause()
                    precondition(list.contentView.bounds.minY>500)
                    click(120,100);await pause()
                    guard let search=w.firstResponder as? NSTextView else {fatalError("模型搜索框未聚焦")}
                    search.insertText("2",replacementRange:NSRange(location:NSNotFound,length:0))
                    await pause()
                    precondition(scrollView(in:w.contentView!)?.contentView.bounds.minY==0,"搜索新模型时应从首个结果开始")
                    search.insertText("3",replacementRange:NSRange(location:NSNotFound,length:0))
                    await pause()
                    precondition(search.string=="23" && w.firstResponder===search)
                    click(348,91);await pause()
                    let cleared=w.firstResponder as? NSTextView
                    precondition(cleared?.string=="","清空搜索后应能直接继续输入")
                }
                expectMenu("启动模型")
                precondition(showingActiveRing && button.image?.tiffRepresentation==idle.tiffRepresentation)
                print("menu bar follows ready and stopped states")
                NSApp.terminate(nil)
                return
            }
            let initialWindow=w.frame
            precondition(NSFont.glimmer(13).fontName=="ChironGoRoundTCVF-Regular")
            for weight in [400,500,600] {
                let font=NSFont.glimmer(13,weight)
                let axes=CTFontCopyVariation(font) as? [Int:Int]
                precondition(axes?[0x77676874]==weight)
            }
            for (radius,width) in [(CGFloat(33.5),CGFloat(7)),(41,8)] {
                let parts=UsagePanel.ringLengths([1,1,999998],radius:radius,minimum:width+3)
                precondition(parts[0]==width+3 && parts[1]==width+3)
                precondition(abs(parts.reduce(0,+)-2*CGFloat.pi*radius)<0.001)
                precondition(UsagePanel.ringLengths([0,1,9],radius:radius,minimum:width+3)[0]==0)
            }
            precondition(w.title=="Glimmer" && NSImage(named:"Share.svg") != nil && NSImage(named:"Usage.svg") != nil)
            precondition(NSImage(named:"UserAvatar.svg")?.isValid==true,"缺少用户头像")
            checkFeatureOverflow()
            precondition(ModelBadges.visibleIndices([42,51,30],width:137,gap:7)==[0,1,2])
            precondition(ModelBadges.visibleIndices([42,51,30],width:136,gap:7)==[0,2])
            precondition(ModelBadges.visibleIndices([42,51,30,10],width:176,gap:7)==[0,1,2])
            precondition(ModelBadges.visibleIndices([42,51,30,10],width:175,gap:7)==[0,1])
            precondition(ModelBadges.visibleIndices([42,400,30,25],width:308,gap:7)==[0,2])
            let strata=LocalModel(backend:.strata,name:"qwen4-35b-a3b-abliterated-ud-q4-k-xl")
            let fullTags=strata.badges.map{$0.uppercased()}
            for scale in [CGFloat(1),2] {
                // Measure the compact quantization alongside the full ABLITERATED label.
                let tags=ModelBadges(labels:fullTags,width:255,scale:scale)
                precondition(tags.captions==["STRATA","UD-4BIT","ABLITERATED"] && tags.visibleLabels==fullTags)
                precondition(strata.displayTitle(tags.visibleLabels)=="Qwen4 35B-A3B")
                let narrow=ModelBadges(labels:fullTags,width:190,scale:scale)
                precondition(narrow.visibleLabels.count<fullTags.count && strata.displayTitle(narrow.labels)==strata.title)
            }
            let initialSharing=m.shareEnabled
            // Direct window dispatch bypasses the missed third click in the app event queue.
            @MainActor func clickPage(_ x:CGFloat,_ y:CGFloat,_ expected:Model.Page?,count:Int=1) async {
                mouse(.leftMouseDown,x,y,queuedClick:count)
                mouse(.leftMouseUp,x,y,queuedClick:count)
                try? await Task.sleep(for:.milliseconds(115))
                precondition(m.page == expected && w.frame==initialWindow,"第 \(count) 次点击 (\(x), \(y)) 未正常切换")
            }
            for count in 1...6 {
                await clickPage(46,60,count.isMultiple(of:2) ? nil:.navigation,count:count)
            }
            await clickPage(46,60,.navigation)
            await clickPage(290,155,.sharing)
            await clickPage(354,52,nil)
            await clickPage(46,60,.navigation)
            await clickPage(84,270,.usage)
            await clickPage(354,52,nil)
            await clickPage(46,60,.navigation)
            await clickPage(46,60,nil)
            click(46,60)
            try? await Task.sleep(for:.milliseconds(65));snapshot("GlimmerPagesOpen")
            await pause();snapshot("GlimmerPages")
            precondition(m.page == .navigation && w.frame==initialWindow)
            click(282,60);await pause()
            precondition(m.page == .about && w.frame==initialWindow)
            snapshot("GlimmerAbout")
            let mail=URLComponents(url:Panel.feedbackURL(version:"2.3.4")!,resolvingAgainstBaseURL:false)!
            precondition(mail.scheme=="mailto" && mail.path=="mooebing@gmail.com")
            precondition(mail.queryItems==[URLQueryItem(name:"subject",value:"【Glimmer】意见反馈 · macOS · v2.3.4")])
            precondition(NSImage(named:"Tea.png")?.isValid==true,"缺少赞赏码")
            click(313,306);await pause()
            precondition(m.page == .tea && w.frame==initialWindow)
            snapshot("GlimmerTea")
            escape();await pause()
            precondition(m.page == .about && w.frame==initialWindow)
            escape(repeated:true);await pause()
            precondition(m.page == .about,"长按 Esc 只应退出一层")
            click(313,306);await pause()
            click(354,52);await pause()
            precondition(m.page == .about && w.frame==initialWindow)
            escape();await pause()
            precondition(m.page == .navigation && w.frame==initialWindow)
            click(282,60);await pause()
            click(313,306);await pause()
            status.menu!.performActionForItem(at:2);await pause()
            precondition(m.page == .sharing && m.shareEnabled==initialSharing)
            escape();await pause()
            precondition(m.page==nil && w.frame==initialWindow)
            let selectionBeforeMenu=m.selected
            m.selected=nil
            for page:Model.Page in [.about,.tea,.settings] {
                m.page=page;await pause()
                let before=w.frame
                precondition(m.phase == .off && m.selected == nil)
                status.menu!.performActionForItem(at:1);await pause()
                precondition(m.browsing && m.page==nil && !m.choosingContext && m.phase == .off)
                precondition(w.isVisible && w.frame==before)
                escape();await pause()
                precondition(!m.browsing && m.page==nil)
            }
            m.selected=selectionBeforeMenu;await pause()
            click(46,60);await pause()
            click(282,60);await pause()
            click(354,52);await pause()
            precondition(m.page == .navigation && w.frame==initialWindow)
            click(318,60)
            try? await Task.sleep(for:.milliseconds(65));snapshot("GlimmerSettingsOpen")
            await pause();snapshot("GlimmerSettings")
            precondition(m.page == .settings && w.frame==initialWindow)
            guard let settings=scrollView(in:w.contentView!,height:254) else{fatalError("Missing settings list")}
            await verifyPartialScroll(settings)
            let settingsTop=w.frame.height-settings.convert(settings.bounds,to:nil).maxY
            @MainActor func rowY(_ index:Int)->CGFloat {
                settingsTop+28+CGFloat(index)*66-settings.contentView.bounds.minY
            }
            @MainActor func scrollSettings(_ y:CGFloat) async {
                settings.contentView.scroll(to:NSPoint(x:0,y:y))
                settings.reflectScrolledClipView(settings.contentView)
                await pause()
            }
            @MainActor func expectIcons(menuHidden:Bool,dockHidden:Bool) {
                precondition(m.hideMenuBarIcon==menuHidden && m.hideDockIcon==dockHidden)
                precondition(status.isVisible == !menuHidden && NSApp.activationPolicy() == (dockHidden ? .accessory:.regular))
                precondition(w.isVisible && w.frame==initialWindow && m.page == .settings)
                precondition(NSApp.isActive && w.isKeyWindow,"Changing icon visibility lost keyboard focus")
            }
            expectIcons(menuHidden:false,dockHidden:false)
            await scrollSettings(66)
            click(130,rowY(3));await pause()
            expectIcons(menuHidden:true,dockHidden:false)
            let originalHide=w.canHide,originalScroll=settings.contentView.bounds.minY
            click(332,rowY(4))
            // Check during the transition, not only once it has settled.
            for _ in 0..<8 {
                try? await Task.sleep(for:.milliseconds(16))
                precondition(w.isVisible && w.frame==initialWindow && m.page == .settings)
                precondition(settings.contentView.bounds.minY==originalScroll && w.mainPanel.isDescendant(of:w.contentView!))
            }
            await pause()
            precondition(w.canHide==originalHide)
            expectIcons(menuHidden:false,dockHidden:true)
            w.performClose(nil);await pause()
            precondition(!w.isVisible && status.isVisible)
            status.menu!.performActionForItem(at:0);await pause()
            expectIcons(menuHidden:false,dockHidden:true)
            click(332,rowY(3));await pause()
            expectIcons(menuHidden:true,dockHidden:false)
            click(130,rowY(3));await pause()
            expectIcons(menuHidden:false,dockHidden:false)
            click(130,rowY(4));await pause()
            expectIcons(menuHidden:false,dockHidden:true)
            click(130,rowY(4));await pause()
            expectIcons(menuHidden:false,dockHidden:false)
            let lastRow=8
            precondition(settings.documentView?.frame.height==CGFloat(lastRow*66+56))
            await scrollSettings(CGFloat((lastRow-3)*66))
            snapshot("GlimmerSettingsLast")
            precondition(w.frame==initialWindow)
            var checks=0
            m.checkUpdates={checks+=1}
            precondition(m.autoCheckUpdates)
            click(130,rowY(lastRow));await pause()
            precondition(!m.autoCheckUpdates && w.frame==initialWindow)
            click(318,52);await pause()
            precondition(checks==0)
            click(287,rowY(lastRow));await pause()
            precondition(checks==1 && !m.autoCheckUpdates)
            click(332,rowY(lastRow));await pause()
            precondition(checks==1 && m.autoCheckUpdates && w.frame==initialWindow)
            precondition(!m.idleEnabled && m.idleMinutes==15 && !m.unifiedAccess)
            await scrollSettings(264)
            snapshot("GlimmerSettingsMore")
            let offset=settings.contentView.bounds.minY
            let idleY=rowY(5)
            click(130,idleY);await pause()
            snapshot("GlimmerIdle")
            click(354,52);await pause()
            precondition(m.page == .settings && m.idleMinutes==15 && !m.idleEnabled && settings.contentView.bounds.minY==offset)
            for (x,value) in [(292,5),(130,30),(58,60),(292,15)] {
                if value==30 {
                    click(332,idleY);await pause()
                    precondition(m.idleEnabled && m.idleMinutes==5 && settings.contentView.bounds.minY==offset)
                }
                let enabled=m.idleEnabled
                click(CGFloat(x),idleY);await pause()
                if m.idleMinutes==60 {snapshot("GlimmerIdleSelected")}
                let index=Model.idleChoices.firstIndex(of:value)!
                click(120,settingsTop+27+CGFloat(index)*50);await pause()
                precondition(m.idleMinutes==value && m.idleEnabled==enabled && w.frame==initialWindow)
                precondition(m.page == .settings && settings.contentView.bounds.minY==offset)
            }
            click(287,idleY);await pause()
            escape();await pause()
            precondition(m.page == .settings && m.idleEnabled && m.idleMinutes==15 && settings.contentView.bounds.minY==offset)
            click(332,idleY);await pause()
            precondition(!m.idleEnabled && m.idleMinutes==15 && settings.contentView.bounds.minY==offset)
            await scrollSettings(0)
            let unifiedY=rowY(2)
            snapshot("GlimmerUnifiedOff")
            click(130,unifiedY);await pause()
            precondition(m.unifiedAccess && m.unifiedPort==m.port && m.page == .settings && w.frame==initialWindow)
            precondition(m.oneSharing.access==nil && m.shareEnabled==initialSharing)
            snapshot("GlimmerUnifiedPending")
            click(332,unifiedY);await pause()
            precondition(!m.unifiedAccess && settings.contentView.bounds.minY==0)
            m.phase = .ready
            click(58,unifiedY);await pause()
            precondition(m.unifiedAccess && m.unifiedPort==m.port && settings.contentView.bounds.minY==0)
            click(354,52);await pause()
            precondition(m.page == .navigation && w.frame==initialWindow)
            click(46,60);await pause()
            precondition(m.page==nil)
            click(46,60);await pause()
            click(290,155);await pause()
            precondition(m.page == .sharing && m.shareEnabled==initialSharing && w.frame==initialWindow)
            @MainActor func hasSwitch(_ view:NSView)->Bool {
                view is PressTracking.Surface || view.subviews.contains(where:hasSwitch)
            }
            if !initialSharing {
                precondition(m.oneSharing.access==nil && hasSwitch(w.contentView!))
                click(245,110);await pause()
            }
            guard let one=m.oneSharing.access else{fatalError("Glimmer One 未启动")}
            precondition(one.model=="Glimmer One" && hasSwitch(w.contentView!))
            snapshot("GlimmerUnified")
            click(245,110);await pause()
            precondition(m.unifiedAccess && !m.shareEnabled && m.oneSharing.access==nil)
            precondition(m.page == .sharing && !m.shareEnabled && w.frame==initialWindow)
            click(245,110);await pause()
            precondition(m.oneSharing.access?.url==one.url && m.oneSharing.access?.verifier==one.verifier)
            let revision=m.sharing.keyRevision
            m.resetShareKey(one:true);await pause()
            precondition(m.oneSharing.access?.url==one.url && m.oneSharing.access?.verifier != one.verifier)
            precondition(m.sharing.keyRevision==revision)
            if !initialSharing {click(245,110);await pause()}
            m.setUnifiedAccess(false);await pause()
            precondition(m.oneSharing.access==nil && hasSwitch(w.contentView!) && m.shareEnabled==initialSharing)
            m.phase = .off
            expectMenu("启动模型")
            click(354,52);await pause()
            click(46,60);await pause()
            click(84,270);await pause()
            precondition(m.page == .usage && w.frame==initialWindow)
            status.menu!.performActionForItem(at:2);await pause()
            precondition(m.page == .sharing && m.shareEnabled==initialSharing)
            let quantities=[0,1,4999,5000,15_000,1_076_000,999_994_999,999_995_000,1_500_000_000]
            precondition(quantities.map{UsageCount().quantity($0)} == ["0.00 M","0.00 M","0.00 M","0.01 M","0.02 M","1.08 M","999.99 M","1.00 B","1.50 B"])
            let large=[999_994_999_999,999_995_000_000,123_456_789_123_456,1_500_000_000_000_000,
                       99_999_994_999_999_999,99_999_995_000_000_000,Int.max]
            precondition(large.map{UsageCount().quantity($0)} == ["999.99 B","1.00 T","123.46 T","1,500.00 T","99,999.99 T","1.00E5 T","9.22E6 T"])
            precondition(UsageCount(calls:1).quantity(0)=="—")
            precondition(UsageCount(calls:2,reported:1).quantity(250_000)=="0.25 M")
            precondition([0,1,12,99_999_999,100_000_000].map{UsageCount(calls:$0).callCount} == ["00","01","12","99,999,999","1.00亿"])
            status.menu!.performActionForItem(at:3)
            await pause()
            precondition(m.page == .usage && w.frame==initialWindow)
            let originalSelection=m.selected
            for (name,rate,estimate) in [("Empty",0,false),("Estimated",120,true),("Exact",68,false)] {
                let item=LocalModel(backend:.gguf,name:"Speed"+name,path:"/test/"+name+".gguf")
                m.selected=item
                if rate>0 {m.usage.record(UsageCount(calls:1,reported:1,output:rate,timedTokens:rate,seconds:1,estimated:estimate),model:item)}
                await pause()
                snapshot("HaloSpeed"+name)
            }
            m.selected=originalSelection
            click(268,52);await pause();snapshot("HaloUsage")
            click(320,52);try? await Task.sleep(for:.milliseconds(120));snapshot("HaloUsageRefresh")
            await pause()
            precondition(m.page == .usage && w.frame==initialWindow)
            click(354,52);await pause()
            precondition(m.page==nil && w.frame==initialWindow)
            snapshot("HaloMain")
            click(339,132);await pause();snapshot("HaloRefresh")
            mouse(.leftMouseDown,111,132);await pause();snapshot("HaloPressed")
            mouse(.leftMouseUp,111,132);await pause();snapshot("HaloPicker")
            precondition(m.browsing);print("opened",m.browsing)
            escape();await pause()
            precondition(!m.browsing);print("escaped",!m.browsing)
            if !m.browsing {click(111,132);await pause()}
            click(132,162);await pause()
            precondition(!m.browsing);print("selected",!m.browsing,m.selected?.title ?? "")
            // Use a fixed range here so this UI test does not depend on the first installed model.
            precondition(ModelName.variants("DeepSeek-R1-Distill-Qwen 14B").first=="DeepSeek-R1…Qwen 14B")
            precondition(ModelName.variants("AMD Ryzen Threadripper PRO 9995WX").first=="AMD Ryzen…PRO 9995WX")
            let original=m.selected
            let previous=m.context
            var fixture=LocalModel(backend:.ollama,name:"context:fixture",maxContext:1048576)
            fixture.reasoningLevels=["none","low","high","xhigh"]
            fixture.defaultReasoningLevel="high"
            m.selected=fixture
            m.context=32
            for count in 2...6 {
                for i in 0..<count {
                    let stop=Double(i)
                    let near=stop+(i==count-1 ? -0.03:0.03)
                    precondition(EffortTrack.snap(near,count:count,width:208)==stop)
                }
                precondition(EffortTrack.snap(0.33,count:count,width:208)==0.33)
            }
            let initialHeight=w.frame.height
            click(309,222);await pause();snapshot("HaloContexts")
            precondition(m.choosingContext && w.frame.height==initialHeight)
            click(113,324);await pause()
            precondition(m.reasoningEffort=="low" && m.context==32 && m.choosingContext)
            mouse(.leftMouseDown,113,324)
            mouse(.leftMouseDragged,303,324);await pause()
            precondition(m.reasoningEffort=="low")
            mouse(.leftMouseUp,303,324);await pause()
            precondition(m.reasoningEffort=="xhigh")
            click(344,324);await pause()
            precondition(m.reasoningEffort=="high" && m.preferences.object(forKey:fixture.effortKey)==nil)
            escape();await pause()
            precondition(!m.choosingContext && m.context==32)
            click(338,222);await pause()
            precondition(m.choosingContext)
            click(354,65);await pause()
            precondition(!m.choosingContext && m.context==32)
            for (i,n) in [8,16,32,64].enumerated(){
                click(309,222);await pause()
                precondition(m.choosingContext)
                click(76+CGFloat(i%3)*118,148+CGFloat(i/3)*109);await pause()
                precondition(!m.choosingContext && m.context==Double(n))
                snapshot("HaloContext"+String(n))
            }
            m.context=1024
            click(309,222);await pause()
            precondition(m.choosingContext && w.frame.height==initialHeight)
            guard let grid=scrollView(in:w.contentView!,height:210) else{fatalError("Missing context grid")}
            let top=w.frame.height-grid.convert(grid.bounds,to:nil).maxY
            precondition(!w.isMovableByWindowBackground && grid.contentView.bounds.minY==109)
            await verifyPartialScroll(grid)
            // The last cell, both gaps, the margin and the cut-off corner are all empty.
            for (x,y) in [(313,top+170),(135,top+52),(195,top+105),(135,top+105),(12,top+45),(24,top+1)] {
                // sendEvent alone bypasses the system's choice of which window gets the click.
                let point=NSPoint(x:CGFloat(x),y:w.frame.height-y)
                precondition(NSWindow.windowNumber(at:w.convertPoint(toScreen:point),belowWindowWithWindowNumber:0)==w.windowNumber,
                             "Context click would pass through the window at \(point)")
                click(point.x,y)
                precondition(m.choosingContext && m.context==1024 && w.isVisible && !w.isMiniaturized)
            }
            precondition(w.frame==initialWindow)
            // Start the wheel in the empty last cell, then reverse in a column gap.
            for (x,y,delta) in [(313,top+170,48),(135,top+52,-48)] {
                let wheel=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:Int32(delta),wheel2:0,wheel3:0)!
                // Windowless CGEvents use a top-left origin. sendEvent expects local coordinates.
                wheel.location=CGPoint(x:CGFloat(x),y:NSScreen.screens[0].frame.maxY-(w.frame.height-y))
                let before=grid.contentView.bounds.minY
                w.sendEvent(NSEvent(cgEvent:wheel)!)
                await pause()
                let movement=before-grid.contentView.bounds.minY
                precondition(movement*CGFloat(delta)>0 && m.choosingContext && m.context==1024)
            }
            // Reverse direction and click the newly visible edge before a timed animation could settle.
            for offset:CGFloat in [0,24,109,69] {
                grid.contentView.scroll(to:NSPoint(x:0,y:offset))
                grid.reflectScrolledClipView(grid.contentView)
                try? await Task.sleep(for:.milliseconds(40))
                precondition(grid.contentView.bounds.minY==offset)
            }
            // At offset 69 the first card ends at 32 pt, then the 8 pt gap starts.
            click(195,top+36)
            try? await Task.sleep(for:.milliseconds(30))
            precondition(m.choosingContext && m.context==1024,"滑入时点击卡片外的留白不应选中")
            click(195,top+30);await pause()
            precondition(!m.choosingContext && m.context==16 && w.isMovableByWindowBackground,"滑入时卡片边缘应保持可点击")
            m.context=1024
            click(309,222);await pause()
            click(195,154);await pause()
            precondition(!m.choosingContext && m.context==128)
            fixture.maxContext=98000
            m.selected=fixture
            m.context=98000.0/1024
            click(309,222);await pause()
            click(195,274);await pause()
            precondition(!m.choosingContext && m.contextTokens==98000)
            m.preferences.removeObject(forKey:"ctx."+fixture.id)
            m.selected=original
            m.context=previous
            print("context grid, Escape, close, scroll to selection and exact maximum OK")
            await pause()
            NSApp.terminate(nil)
        }
    }
}
