import AppKit
extension Delegate {
    func runUITest(){
        setbuf(stdout,nil)
        Task { [self] in
            let w=window!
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
            @MainActor func mouse(_ type:NSEvent.EventType, _ x:CGFloat,_ y:CGFloat){
                let point=NSPoint(x:x,y:w.frame.height-y)
                let event=NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:w.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
                w.sendEvent(event)
            }
            @MainActor func click(_ x:CGFloat,_ y:CGFloat){
                mouse(.leftMouseDown,x,y)
                mouse(.leftMouseUp,x,y)
            }
            @MainActor func escape(){
                let event=NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:w.windowNumber,context:nil,characters:"\u{1b}",charactersIgnoringModifiers:"\u{1b}",isARepeat:false,keyCode:53)!
                NSApp.sendEvent(event)
            }
            @MainActor func scrollView(in view:NSView,height:CGFloat)->NSScrollView? {
                if let scroll=view as? NSScrollView,scroll.contentSize.height==height {return scroll}
                for child in view.subviews {
                    if let scroll=scrollView(in:child,height:height){return scroll}
                }
                return nil
            }
            @MainActor func snapshot(_ name:String){
                let shot=Process()
                shot.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture")
                shot.arguments=["-x","-o","-l",String(w.windowNumber),NSTemporaryDirectory()+name+".png"]
                try! shot.run();shot.waitUntilExit()
                precondition(shot.terminationStatus==0)
            }
            await pause()
            while m.scanning {await pause()}
            if let test=ProcessInfo.processInfo.environment["CHAT_TEST"],!test.isEmpty {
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
                    await pause()
                    expectMenu("正在加载")
                    precondition(m.displayPhase == .loading)
                    await pause();snapshot("HaloStarting")
                    m.phase = .loading
                    expectMenu("正在加载")
                    await pause();snapshot("HaloLoading")
                    m.phase = .stopping
                    precondition(m.displayPhase == .loading)
                    m.phase = .off
                    await pause()
                    expectMenu("启动模型")
                    status.menu!.performActionForItem(at:2)
                    await pause()
                    precondition(m.page == .sharing && m.access==nil && w.frame.height==height)
                    precondition(!m.shareEnabled)
                    snapshot("HaloShareOff")
                    let originalFrame=w.frame
                    mouse(.leftMouseDown,234,110)
                    mouse(.leftMouseDragged,243,110);await pause();snapshot("HaloHalfOn")
                    mouse(.leftMouseDragged,291,110);await pause();snapshot("HaloStretchRight")
                    precondition(!m.shareEnabled && m.access==nil)
                    mouse(.leftMouseUp,291,110);await pause()
                    precondition(m.shareEnabled && m.access==nil)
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
                    precondition(m.shareEnabled && m.access==nil)
                    m.phase = .loading
                    await pause()
                    expectMenu("正在加载")
                    precondition(m.shareEnabled && m.access==nil && m.phase.rawValue=="加载中")
                    precondition(m.readySince==nil && ModelRuntime.label(3661)=="01:01:01")
                    m.phase = .ready
                    guard let start=m.readySince else {fatalError("就绪后未开始计时")}
                    precondition(m.showSharedModelLoading)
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
                    precondition(m.shareEnabled && m.access==nil && status.menu!.items[2].state == .off)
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
                expectMenu("停止模型")
                let showingActiveRing=button.image?.tiffRepresentation==running.tiffRepresentation
                show();await pause()
                print("active window",w.isKeyWindow)
                let height=w.frame.height
                click(328,323);await pause()
                precondition(m.page == .navigation && !m.chat)
                click(46,53);await pause()
                precondition(m.page==nil && w.frame.height==height)
                click(240,323);await pause()
                precondition(m.chat && w.frame.height>height && w.firstResponder is NSTextView)
                print("chat opens with input focus")
                w.makeFirstResponder(nil);await pause()
                // Sending events directly to NSWindow bypasses normal click activation.
                if !w.isKeyWindow {show();await pause()}
                click(90,w.frame.height-29);await pause()
                let padded=w.firstResponder is NSTextView
                print("input edge click",padded,w.isKeyWindow)
                if !padded && !w.isKeyWindow {show();await pause();click(90,w.frame.height-29);await pause()}
                guard let field=w.firstResponder as? NSTextView else {
                    if live {m.stop();while m.phase != .off {await pause()}}
                    fatalError("input did not focus")
                }
                let question="一加一等于几"
                field.insertText(question,replacementRange:NSRange(location:NSNotFound,length:0))
                await pause()
                precondition(m.draft==question)
                click(214,323);await pause()
                precondition(!m.chat && w.frame.height==height)
                click(266,323);await pause();snapshot("ChatAgain")
                guard m.chat,m.draft==question,let editor=w.firstResponder as? NSTextView else {fatalError("failed to reopen with draft")}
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
                    click(240,323);await pause();snapshot("ChatAnswer")
                    if let f=w.firstResponder as? NSTextView {
                        f.insertText("请只回答 2+3 的答案",replacementRange:NSRange(location:NSNotFound,length:0))
                        await pause()
                        click(348,w.frame.height-43);await pause()
                        for _ in 0..<240 {if !m.generating{break};await pause()}
                    }
                    print("by click",m.turns.count,m.turns.last?["content"] ?? "-",m.error)
                    click(240,323);await pause()
                    status.menu!.performActionForItem(at:1)
                    while m.phase != .off {await pause()}
                    precondition(m.turns.count==4 && m.turns.allSatisfy{!($0["content"] ?? "").isEmpty})
                }else{
                    let size=w.frame.size
                    guard let chat=scrollView(in:w.contentView!,height:170) else{fatalError("缺少对话列表")}
                    m.turns=[["role":"user","content":"你好"],["role":"assistant","content":""]]
                    await pause()
                    let initial=chat.documentView!.frame.size
                    m.turns[1]["content"]=String(repeating:"Glimmer",count:100)
                    await pause()
                    let expanded=chat.documentView!.frame.size
                    precondition(expanded.height>initial.height && expanded.width<=chat.contentSize.width)
                    precondition(w.frame.size==size && m.draft==question+"？")
                    m.turns=[]
                    m.phase = .off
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
            precondition(ModelBadges.visibleIndices([42,51,30],width:137,gap:7)==[0,1,2])
            precondition(ModelBadges.visibleIndices([42,51,30],width:136,gap:7)==[0,2])
            precondition(ModelBadges.visibleIndices([42,51,30,10],width:176,gap:7)==[0,1,2])
            precondition(ModelBadges.visibleIndices([42,51,30,10],width:175,gap:7)==[0,1])
            precondition(ModelBadges.visibleIndices([42,400,30,25],width:308,gap:7)==[0,2])
            let initialSharing=m.shareEnabled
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
            let settingsTop=w.frame.height-settings.convert(settings.bounds,to:nil).maxY
            @MainActor func rowY(_ index:Int)->CGFloat {
                settingsTop+28+CGFloat(index)*66-settings.contentView.bounds.minY
            }
            @MainActor func expectIcons(menuHidden:Bool,dockHidden:Bool) {
                precondition(m.hideMenuBarIcon==menuHidden && m.hideDockIcon==dockHidden)
                precondition(status.isVisible == !menuHidden && NSApp.activationPolicy() == (dockHidden ? .accessory:.regular))
                precondition(w.isVisible && w.frame==initialWindow && m.page == .settings)
            }
            expectIcons(menuHidden:false,dockHidden:false)
            click(130,rowY(2));await pause()
            expectIcons(menuHidden:true,dockHidden:false)
            click(332,rowY(3));await pause()
            expectIcons(menuHidden:false,dockHidden:true)
            w.performClose(nil);await pause()
            precondition(!w.isVisible && status.isVisible)
            status.menu!.performActionForItem(at:0);await pause()
            expectIcons(menuHidden:false,dockHidden:true)
            click(332,rowY(2));await pause()
            expectIcons(menuHidden:true,dockHidden:false)
            click(130,rowY(2));await pause()
            expectIcons(menuHidden:false,dockHidden:false)
            click(130,rowY(3));await pause()
            expectIcons(menuHidden:false,dockHidden:true)
            click(130,rowY(3));await pause()
            expectIcons(menuHidden:false,dockHidden:false)
            settings.contentView.scroll(to:NSPoint(x:0,y:198))
            settings.reflectScrolledClipView(settings.contentView)
            await pause()
            var checks=0
            m.checkUpdates={checks+=1}
            precondition(m.autoCheckUpdates)
            click(130,rowY(4));await pause()
            precondition(!m.autoCheckUpdates && w.frame==initialWindow)
            click(318,52);await pause()
            precondition(checks==1 && !m.autoCheckUpdates)
            click(130,rowY(4));await pause()
            precondition(m.autoCheckUpdates && w.frame==initialWindow)
            precondition(!m.idleEnabled && m.idleMinutes==15 && !m.unifiedAccess)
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
            click(292,idleY);await pause()
            escape();await pause()
            precondition(m.page == .settings && m.idleEnabled && m.idleMinutes==15 && settings.contentView.bounds.minY==offset)
            click(332,idleY);await pause()
            precondition(!m.idleEnabled && m.idleMinutes==15 && settings.contentView.bounds.minY==offset)
            let unifiedY=rowY(6)
            click(130,unifiedY);await pause()
            precondition(!m.unifiedAccess && m.page == .settings && w.frame==initialWindow)
            snapshot("GlimmerUnifiedOff")
            click(324,110);await pause()
            precondition(m.unifiedAccess && m.unifiedPort==nil && w.frame==initialWindow)
            snapshot("GlimmerUnifiedPending")
            click(354,52);await pause()
            precondition(m.page == .settings && settings.contentView.bounds.minY==offset)
            // The disclosure chevron beside the switch opens details without changing the preference.
            click(292,unifiedY);await pause()
            precondition(m.unifiedAccess && w.frame==initialWindow)
            click(354,52);await pause()
            precondition(m.page == .settings && settings.contentView.bounds.minY==offset)
            click(332,unifiedY);await pause()
            precondition(!m.unifiedAccess && settings.contentView.bounds.minY==offset)
            m.phase = .ready
            click(332,unifiedY);await pause()
            precondition(m.unifiedAccess && m.unifiedPort==m.port && settings.contentView.bounds.minY==offset)
            click(58,unifiedY);await pause()
            precondition(m.unifiedAccess && w.frame==initialWindow)
            snapshot("GlimmerUnified")
            escape();await pause()
            precondition(m.page == .settings && settings.contentView.bounds.minY==offset)
            click(332,unifiedY);await pause()
            precondition(!m.unifiedAccess && w.frame==initialWindow)
            m.phase = .off
            expectMenu("启动模型")
            click(354,52);await pause()
            precondition(m.page == .navigation && w.frame==initialWindow)
            click(46,60);await pause()
            precondition(m.page==nil)
            click(46,60);await pause()
            click(290,155);await pause()
            precondition(m.page == .sharing && m.shareEnabled==initialSharing && w.frame==initialWindow)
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
            let original=m.selected
            let previous=m.context
            var fixture=LocalModel(backend:.ollama,name:"context:fixture",maxContext:1048576)
            m.selected=fixture
            m.context=32
            let initialHeight=w.frame.height
            click(309,222);await pause();snapshot("HaloContexts")
            precondition(m.choosingContext && w.frame.height==initialHeight)
            escape();await pause()
            precondition(!m.choosingContext && m.context==32)
            click(338,222);await pause()
            precondition(m.choosingContext)
            click(354,65);await pause()
            precondition(!m.choosingContext && m.context==32)
            for (i,n) in [8,16,32,64].enumerated(){
                click(309,222);await pause()
                precondition(m.choosingContext)
                click(76+CGFloat(i%3)*118,154+CGFloat(i/3)*120);await pause()
                precondition(!m.choosingContext && m.context==Double(n))
                snapshot("HaloContext"+String(n))
            }
            m.context=1024
            click(309,222);await pause()
            precondition(m.choosingContext && w.frame.height==initialHeight)
            guard let grid=scrollView(in:w.contentView!,height:232) else{fatalError("Missing context grid")}
            let top=w.frame.height-grid.convert(grid.bounds,to:nil).maxY
            precondition(!w.isMovableByWindowBackground && grid.contentView.bounds.minY==120)
            // The last cell, both gaps, the margin and the cut-off corner are all empty.
            for (x,y) in [(313,top+170),(135,top+52),(195,top+116),(12,top+45),(24,top+1)] {
                click(CGFloat(x),y)
                precondition(m.choosingContext && m.context==1024 && w.isVisible && !w.isMiniaturized)
            }
            precondition(w.frame==initialWindow)
            // Reverse direction and click the newly visible edge before a timed animation could settle.
            for offset:CGFloat in [0,24,120,96] {
                grid.contentView.scroll(to:NSPoint(x:0,y:offset))
                grid.reflectScrolledClipView(grid.contentView)
                try? await Task.sleep(for:.milliseconds(40))
                precondition(grid.contentView.bounds.minY==offset)
            }
            click(195,top+12);await pause()
            precondition(!m.choosingContext && m.context==16 && w.isMovableByWindowBackground)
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
