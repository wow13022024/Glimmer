import AppKit
import SwiftUI

/// Use Apple's glass for the controls. The desktop material provides depth under the window.
private struct Backdrop: NSViewRepresentable {
    func makeNSView(context:Context) -> NSVisualEffectView {
        let view=NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        return view
    }
    func updateNSView(_ view:NSVisualEffectView, context:Context) {}
}

struct WindowSurface: View {
    let uniform:Bool
    @Environment(\.accessibilityReduceTransparency) private var opaque
    var body: some View {
        ZStack {
            if uniform {
                Color(red:0.19,green:0.19,blue:0.20)
            } else {
                if !opaque {Backdrop()}
                Color(red:0.073,green:0.074,blue:0.084).opacity(opaque ? 1 : 0.83)
                RadialGradient(colors:[accent.opacity(0.17),.clear],center:.topLeading,startRadius:0,endRadius:280)
                RadialGradient(colors:[Color.orange.opacity(0.09),.clear],center:.bottomTrailing,startRadius:0,endRadius:215)
            }
        }.ignoresSafeArea().allowsHitTesting(false)
    }
}

enum HaloShape {
    static let panel = RoundedRectangle(cornerRadius: 16, style: .continuous)
    static let row = RoundedRectangle(cornerRadius: 12, style: .continuous)
    static let control = RoundedRectangle(cornerRadius: 10, style: .continuous)
    static let compact = RoundedRectangle(cornerRadius: 7, style: .continuous)
    static let badge = RoundedRectangle(cornerRadius: 6, style: .continuous)
}

extension View {
    // Only non-destructive chat controls respond to the activating click.
    @ViewBuilder func acceptChatClick() -> some View {
        if #available(macOS 15,*) {self.allowsWindowActivationEvents(true)}
        else {self}
    }

    func haloSurface(_ shape:RoundedRectangle,tint:Color?=nil) -> some View {
        background {
            if #available(macOS 26,*) {
                // Keep the glass, but crop its directional rim and shadow before drawing a uniform edge.
                Color.clear.glassEffect(Glass.regular.tint(tint),in:shape)
                    .padding(-1.5).clipShape(shape)
            } else {
                shape.fill(.thinMaterial).background(tint ?? .clear,in:shape)
            }
        }
        .overlay(shape.strokeBorder(.white.opacity(0.14),lineWidth:0.5).allowsHitTesting(false))
    }
}

extension NSFont {
    // Load the bundled face by URL, without changing the user's installed fonts.
    private static let glimmerDescriptor:NSFontDescriptor? = {
        guard let url=Bundle.main.url(forResource:"ChironGoRoundTCVF",withExtension:"ttf")
        else{return nil}
        return (CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [NSFontDescriptor])?.first
    }()
    static func glimmer(_ size:CGFloat,_ weight:Int=400)->NSFont {
        guard let face=glimmerDescriptor else{return .systemFont(ofSize:size)}
        let descriptor=face.addingAttributes([.variation:[0x77676874:weight]]) // wght
        return NSFont(descriptor:descriptor,size:size) ?? .systemFont(ofSize:size)
    }
}

extension Font {
    static func glimmer(_ size:CGFloat,_ weight:Int=400)->Font {Font(NSFont.glimmer(size,weight))}
    static let modelTitle = Font.glimmer(21,600)
    static let pickerOption = Font.glimmer(14,600)
    static let contextText = Font.glimmer(13)
}

extension View {
    // Center Chiron’s visible glyphs within its line box at the app’s fixed sizes.
    // Shift only the glyph layer, before applying the control frame or background.
    func centeredText(_ font:Font, lift:CGFloat=1)->some View {
        self.font(font).offset(y:-lift)
    }
    func centeredBody(_ weight:Int=400)->some View {
        centeredText(.glimmer(13,weight),lift:0.5)
    }
}

func contextLabel(_ k:Double)->String {
    let tokens=Int(k*1024)
    if tokens%1048576==0 {return String(tokens/1048576)+"M"}
    return tokens%1024==0 ? String(tokens/1024)+"K":String(tokens)
}

@ViewBuilder func lucideIcon(_ name:String, size:CGFloat=16)->some View {
    if let image=NSImage(named:name+".svg") {
        Image(nsImage:image).renderingMode(.template).resizable()
            .frame(width:size,height:size).accessibilityHidden(true)
    }
}

struct ModelBadges: View {
    let labels: [String]
    @Environment(\.displayScale) private var scale

    private static let markWidth:CGFloat = 32

    static func visibleIndices(_ sizes:[CGFloat], width:CGFloat, gap:CGFloat) -> [Int] {
        let overflow = sizes.count > 3 || sizes.reduce(0,+) + CGFloat(sizes.count-1)*gap > width
        var remaining = overflow ? width - markWidth - gap : width
        return sizes.indices.prefix(3).filter { i in
            guard sizes[i] <= remaining else {return false}
            remaining -= sizes[i] + gap
            return true
        }
    }

    var body: some View {
        GeometryReader { proxy in
            let font = NSFont.glimmer(11,600)
            let sizes = labels.map {
                ceil(($0 as NSString).size(withAttributes:[.font:font]).width * scale) / scale + 18
            }
            let gap:CGFloat = 7
            let visible = Self.visibleIndices(sizes,width:proxy.size.width,gap:gap)
            HStack(spacing:gap) {
                ForEach(visible,id:\.self) { i in
                    Text(labels[i]).lineLimit(1).centeredText(Font(font))
                        .frame(width:sizes[i],height:23)
                        .foregroundStyle(accent).background(accent.opacity(0.09),in:HaloShape.badge)
                }
                if visible.count < labels.count {
                    Text("···").kerning(1).centeredText(.glimmer(13,600),lift:2)
                        .frame(width:Self.markWidth,height:23)
                        .foregroundStyle(accent).background(accent.opacity(0.09),in:HaloShape.badge)
                        .accessibilityLabel("已省略部分特性")
                }
            }.frame(height:24)
        }.frame(height:24)
    }
}

struct PageCard:View {
    let title:String
    let subtitle:String
    let artwork:String
    let expanded:Bool
    let open:()->Void

    private var caption:some View {
        VStack(alignment:expanded ? .center:.leading,spacing:7) {
            HStack(spacing:7) {
                Text(title).centeredText(.glimmer(17,600))
                Image(systemName:"chevron.right").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
            }
            Text(subtitle).centeredText(.glimmer(12)).foregroundStyle(.primary.opacity(0.68))
        }
    }
    @ViewBuilder private var illustration:some View {
        if let image=NSImage(named:artwork+".svg") {
            Image(nsImage:image).resizable().scaledToFit()
                .frame(width:expanded ? 166:134).accessibilityHidden(true)
        }
    }
    var body:some View {
        Button(action:open) {
            Group {
                if expanded {
                    VStack(spacing:12) {illustration;caption}
                } else {
                    HStack(spacing:0) {caption;Spacer(minLength:0);illustration}
                        .padding(.leading,20).padding(.trailing,10)
                }
            }
            .frame(maxWidth:.infinity,maxHeight:.infinity)
            .haloSurface(HaloShape.panel)
            .contentShape(HaloShape.panel)
        }.buttonStyle(QuietButton()).frame(height:expanded ? nil:114)
        .accessibilityLabel(title).accessibilityHint(subtitle)
    }
}

struct RefreshButton:View {
    let title:String
    var busy:()->Bool={false}
    let refresh:()->Void
    @State private var rotation=0.0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body:some View {
        Button {
            guard !busy() else{return}
            if !reduceMotion {withAnimation(.easeInOut(duration:0.48)){rotation+=360}}
            refresh()
        } label:{
            Image(systemName:"arrow.clockwise").rotationEffect(.degrees(rotation))
                .frame(width:26,height:26).contentShape(Rectangle())
        }.buttonStyle(QuietButton(dimWhenDisabled: !busy())).accessibilityLabel(title).help(title)
    }
}

// This panel is movable by its background. Own pointer tracking on just the
// control so dragging outside its bounds never moves the window or loses release.
struct PressTracking: NSViewRepresentable {
    enum Event { case press(CGFloat), tap, drag(CGFloat), release(CGFloat), cancel }
    let handle: (Event) -> Void

    func makeNSView(context: Context) -> Surface { Surface() }
    func updateNSView(_ view: Surface, context: Context) { view.handle = handle }

    final class Surface: NSView {
        var handle: ((Event) -> Void)?
        private var origin: NSPoint?
        private var dragging = false
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override var mouseDownCanMoveWindow: Bool { false }

        override func mouseDown(with event: NSEvent) {
            origin = event.locationInWindow
            handle?(.press(convert(event.locationInWindow, from:nil).x))
            dragging = false
        }

        override func mouseDragged(with event: NSEvent) {
            guard let origin else { return }
            let dx = event.locationInWindow.x - origin.x
            let dy = event.locationInWindow.y - origin.y
            if abs(dx) >= 3 || abs(dy) >= 3 { dragging = true }
            if dragging { handle?(.drag(dx)) }
        }

        override func mouseUp(with event: NSEvent) {
            guard let origin else { return }
            self.origin = nil
            let dx = event.locationInWindow.x - origin.x
            if dragging || abs(dx) >= 3 {
                handle?(.release(dx))
            } else {
                handle?(bounds.contains(convert(event.locationInWindow, from: nil)) ? .tap : .cancel)
            }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            NotificationCenter.default.removeObserver(self, name: NSWindow.didResignKeyNotification, object: nil)
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(cancelDrag),
                    name: NSWindow.didResignKeyNotification, object: window)
            } else {
                origin = nil
            }
        }
        @objc private func cancelDrag() {
            guard origin != nil else { return }
            origin = nil
            handle?(.cancel)
        }
        override func cancelOperation(_ sender: Any?) { cancelDrag() }
    }
}

struct ContextButton:View {
    let value:Double
    let open:()->Void
    var body:some View {
        Button(action:open) {
            Text(contextLabel(value))
                .centeredBody(500)
                .frame(width:80,height:26,alignment:.center)
                .haloSurface(HaloShape.compact)
                .contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(dimWhenDisabled: false))
        .accessibilityLabel("选择上下文").accessibilityValue(contextLabel(value))
    }
}

private struct ContextLayers: View {
    let count: Int
    let selected: Bool

    var body: some View {
        let sheet = RoundedRectangle(cornerRadius: 9, style: .continuous)
        let tint = selected ? accent : Color(red: 0.86, green: 0.89, blue: 0.95)
        ZStack {
            ForEach(0..<count, id: \.self) { i in
                let top = i == count - 1
                sheet
                    .fill(LinearGradient(colors: [tint.opacity(top ? 0.7 : 0.32), tint.opacity(top ? 0.26 : 0.12)],
                                         startPoint: .leading, endPoint: .trailing))
                    .overlay(sheet.strokeBorder(.white.opacity(top ? 0.75 : 0.38), lineWidth: 1.2))
                    .frame(width: 52, height: 52)
                    .rotationEffect(.degrees(45))
                    .scaleEffect(x: 1, y: 0.48)
                    .shadow(color: .black.opacity(0.22), radius: 3, y: 3)
                    .offset(y: CGFloat(count - 1 - 2*i) * min(3.5, 10.5 / CGFloat(max(1,count-1))))
            }
        }
        .frame(width: 72, height: 56)
        .accessibilityHidden(true)
    }
}

// Measure the unanimated row so motion never feeds back into visibility or scroll range.
private struct ScrollEntry:ViewModifier {
    struct Sample:Equatable {
        let offset,viewport,height:CGFloat
        let visible:Bool
    }
    let start:CGFloat? // nil starts at the end of a conversation
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var previous:(sample:Sample,time:TimeInterval,speed:Double)?
    @State private var trigger:TimeInterval?
    @State private var shift:CGFloat=0

    func body(content:Content)->some View {
        content.keyframeAnimator(initialValue:0.0,trigger:trigger){[shift] view,remaining in
            view.offset(y:shift*remaining).opacity(1-remaining*(shift==0 ? 0.2:1))
        } keyframes:{_ in
            MoveKeyframe(1.0)
            LinearKeyframe(0.0,duration:shift==0 ? 0.10:0.30,timingCurve:.easeOut)
        }
        .onGeometryChange(for:Sample?.self){proxy in
            guard let viewport=proxy.bounds(of:.scrollView),viewport.height>0,
                  let list=proxy.bounds(of:.named("entryList")) else{return nil}
            return Sample(offset:viewport.minY-list.minY,viewport:viewport.height,height:list.height,
                          visible:viewport.minY<proxy.size.height && viewport.maxY>0)
        } action:{sample in
            guard let sample else{return}
            let now=ProcessInfo.processInfo.systemUptime
            // Ignore initial selection, filtering, and automatic scrolling as a reply grows.
            guard let last=previous else{
                let initial=start ?? max(0,sample.height-sample.viewport)
                if start==0 || abs(sample.offset-initial)<1 {previous=(sample,now,0)}
                return
            }
            guard !reduceMotion,last.sample.height==sample.height,last.sample.viewport==sample.viewport else{
                previous=(sample,now,0)
                return
            }
            let elapsed=max(0.001,now-last.time)
            let delta=sample.offset-last.sample.offset
            let distance=abs(delta)/sample.viewport
            let speed=elapsed<0.12 ? last.speed+(distance/elapsed-last.speed)*(1-exp(-elapsed/0.15)) : distance/0.15
            previous=(sample,now,speed)
            if delta != 0 && sample.visible && !last.sample.visible {
                shift=speed>=2 ? 0:(delta>0 ? 16:-16)
                trigger=now
            }
        }
    }
}

extension View {
    func scrollEntry(start:CGFloat?=0)->some View {modifier(ScrollEntry(start:start))}
}

struct ContextBrowser:View {
    let value:Double
    let model:LocalModel
    let choose:(Double)->Void
    let close:()->Void
    private let cardHeight:CGFloat=112
    private let gap:CGFloat=12
    private var viewport:CGFloat {2*cardHeight+gap}

    private func caption(_ index:Int, count:Int)->String {
        if model.maxContext != nil && index==count-1 {return "最大档位"}
        let labels=["最小档位","轻量档位","标准档位","扩展档位","加长档位","超长档位","超大档位"]
        return labels[min(index,labels.count-1)]
    }
    private func option(_ options:[Double],_ i:Int)->some View {
        let n=options[i], label=caption(i,count:options.count)
        let current=n==value
        return Button {choose(n)} label:{
            VStack(spacing:8) {
                ContextLayers(count:min(i+1,8),selected:current)
                HStack(spacing:8) {
                    Text(contextLabel(n)).centeredText(.pickerOption)
                    Text(label).centeredText(.glimmer(12)).foregroundStyle(.primary.opacity(0.72))
                }
                .lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth:.infinity).frame(height:cardHeight)
            .haloSurface(HaloShape.row,tint:current ? accent.opacity(0.15):nil)
            .overlay(alignment:.topTrailing) {
                if current {
                    Image(systemName:"checkmark.circle.fill").font(.system(size:16))
                        .foregroundStyle(accent).padding(12).accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(QuietButton()).id(i)
        .accessibilityLabel(contextLabel(n)+"，"+label)
        .accessibilityAddTraits(current ? .isSelected:[])
    }
    private func grid(_ options:[Double])->some View {
        let firstRow=max(0,(options.firstIndex(of:value) ?? 0)/2-1)
        return VStack(spacing:gap){
            ForEach(0..<((options.count+1)/2),id:\.self){row in
                HStack(spacing:gap) {
                    option(options,row*2)
                    if row*2+1<options.count {option(options,row*2+1)}
                    else if options.count>1 {Color.clear.frame(height:cardHeight)}
                }
                .frame(maxWidth:options.count==1 ? 166:.infinity)
                .scrollEntry(start:CGFloat(firstRow)*(cardHeight+gap))
            }
        }
    }
    var body:some View {
        let options=model.contexts
        VStack(alignment:.leading,spacing:20){
            HStack(alignment:.center,spacing:10) {
                Text("上下文").centeredText(.modelTitle)
                if let limit=model.maxContext {
                    Text("最高 "+contextLabel(Double(limit)/1024))
                        .centeredText(.glimmer(12,500))
                        .foregroundStyle(accent).padding(.horizontal,8).padding(.vertical,3)
                        .background(accent.opacity(0.10),in:HaloShape.badge)
                }
                Spacer()
                Button(action:close){
                    Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                        .frame(width:26,height:26).haloSurface(HaloShape.compact)
                }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
            }
            if options.count>4 {
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        grid(options).coordinateSpace(name:"entryList")
                    }
                    .onAppear {
                        if let i=options.firstIndex(of:value),i>=4 {proxy.scrollTo(i,anchor:.bottom)}
                    }
                }.frame(height:viewport).id(options)
            }else{
                grid(options).frame(maxWidth:.infinity)
            }
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .onExitCommand(perform:close)
    }
}

struct CopyLabel: View {
    static let mask="••••••••••••"
    let text: String
    let copied: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        // Keep both widths in the layout. A new address must replace the old one immediately.
        ZStack(alignment: .trailing) {
            layer(text, visible: !copied, hiddenY: -3)
            layer("已复制", visible: copied, hiddenY: 3)
        }
        .id(text)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copied ? "已复制" : text)
    }

    private func layer(_ label: String, visible: Bool, hiddenY: CGFloat) -> some View {
        Text(label)
            .centeredText(.glimmer(12),lift:label=="—" ? 1.5:(label==Self.mask ? 2:0.5))
            .opacity(visible ? 1 : 0)
            .offset(y: visible || reduceMotion ? 0 : hiddenY)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.16).delay(visible ? 0.06 : 0), value: visible)
    }
}

struct QuietButton: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var dimWhenDisabled = true
    func makeBody(configuration:Configuration) -> some View {
        configuration.label.opacity(enabled || !dimWhenDisabled ? 1 : 0.52)
            .contentShape(Rectangle())
    }
}

/// Keep the halo clear of the four-point glint at the top right.
/// Both states have the same outer bounds and inherit the menu bar tint.
enum MenuBarIcon {
    static let idle = halo(running:false)
    static let running = halo(running:true)

    private static func halo(running:Bool) -> NSImage {
        let image=NSImage(size:NSSize(width:18,height:18),flipped:false){_ in
            NSColor.black.set()
            let center=NSPoint(x:8.25,y:8.25)
            let stroke:CGFloat=running ? 2 : 1.6
            let arc=NSBezierPath()
            arc.appendArc(withCenter:center,radius:7.4-stroke/2,
                          startAngle:86,endAngle:364,clockwise:false)
            arc.lineCapStyle = .round
            arc.lineWidth=stroke
            arc.stroke()
            if running {
                let ring=NSBezierPath(ovalIn:NSRect(x:center.x-2.5,y:center.y-2.5,width:5,height:5))
                ring.lineWidth=1
                ring.stroke()
            }

            let glint=NSBezierPath()
            glint.move(to:NSPoint(x:13.65,y:17.4))
            glint.curve(to:NSPoint(x:17.25,y:13.65),controlPoint1:NSPoint(x:14.3,y:14.7),controlPoint2:NSPoint(x:14.7,y:14.25))
            glint.curve(to:NSPoint(x:13.65,y:9.9),controlPoint1:NSPoint(x:14.7,y:13.05),controlPoint2:NSPoint(x:14.3,y:12.6))
            glint.curve(to:NSPoint(x:10.05,y:13.65),controlPoint1:NSPoint(x:13,y:12.6),controlPoint2:NSPoint(x:12.6,y:13.05))
            glint.curve(to:NSPoint(x:13.65,y:17.4),controlPoint1:NSPoint(x:12.6,y:14.25),controlPoint2:NSPoint(x:13,y:14.7))
            glint.close()
            glint.fill()
            return true
        }
        image.isTemplate=true
        image.accessibilityDescription="Glimmer"
        return image
    }
}
