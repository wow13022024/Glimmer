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
        }
        .ignoresSafeArea()
        // Without Backdrop, the fill must keep empty areas in the window's hit region.
        .allowsHitTesting(uniform || opaque)
    }
}

enum HaloShape {
    static let panel = RoundedRectangle(cornerRadius: 16, style: .continuous)
    static let row = RoundedRectangle(cornerRadius: 12, style: .continuous)
    static let control = RoundedRectangle(cornerRadius: 10, style: .continuous)
    static let compact = RoundedRectangle(cornerRadius: 7, style: .continuous)
    static let badge = RoundedRectangle(cornerRadius: 6, style: .continuous)
}

// Fade within the panel's padding, before any glass crosses a display boundary.
// Only the glass backgrounds observe this value, never the model or chat content.
@MainActor @Observable final class PanelGlass {
    private(set) var mix:Double=0
    var holdActiveAppearance=false

    func update(_ panel:CGRect,screens:[CGRect]) {
        let outside=screens.lazy.filter{!$0.isEmpty}.map { screen in
            max(0,screen.minX-panel.minX,panel.maxX-screen.maxX,
                screen.minY-panel.minY,panel.maxY-screen.maxY)
        }.min() ?? 0
        let t=min(1,Double(outside)/16)
        let next=t*t*(3-2*t)
        if next != mix {mix=next}
    }
}

@available(macOS 26,*)
private struct HaloGlass:View {
    let shape:RoundedRectangle
    let tint:Color?
    @Environment(\.appearsActive) private var active
    @Environment(PanelGlass.self) private var panel:PanelGlass?

    var body:some View {
        let mix=panel?.mix ?? 0
        ZStack {
            // A partially clipped native glass layer can sample white beyond the screen.
            if mix<1 {
                Color.clear.glassEffect(Glass.regular.tint(tint),in:shape)
                    .padding(-1.5).clipShape(shape).opacity(1-mix)
            }
            // Reuse the inactive highlights and tint over the live window backdrop.
            if !active || mix>0 {
                let finish=active ? mix:1
                GeometryReader { proxy in
                    let height=max(1,proxy.size.height)
                    let edge=min(0.5,5/height)
                    let alpha=(height>80 ? 0.025:0.045)*finish+0.08*mix
                    let body=Color.white.opacity(alpha)
                    let rim=Color.white.opacity(alpha+0.035*finish)
                    shape.fill(LinearGradient(stops:[
                        .init(color:rim,location:0),.init(color:body,location:edge),
                        .init(color:body,location:1-edge),.init(color:rim,location:1)
                    ],startPoint:.top,endPoint:.bottom))
                }
                if let tint {shape.fill(tint).opacity(finish)}
            }
        }.allowsHitTesting(false)
    }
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
                HaloGlass(shape:shape,tint:tint)
            } else {
                shape.fill(.thinMaterial).background(tint ?? .clear,in:shape)
                    .environment(\.appearsActive,true)
            }
        }
        .overlay(shape.strokeBorder(.white.opacity(0.14),lineWidth:0.5).allowsHitTesting(false))
    }
}

// Try the complete name, then remove whole middle segments. For an unbroken ID,
// SwiftUI's middle truncation preserves the two ends at the same font size.
struct ModelName:View {
    let value:String
    init(_ value:String){self.value=value}

    static func variants(_ value:String)->[String] {
        let delimiters=value.ranges(of:#/[\s_:/\\–—.\-]+/#).filter { range in
            guard range.lowerBound != value.startIndex,range.upperBound != value.endIndex else{return false}
            return value[range] != "." || !value[value.index(before:range.lowerBound)].isNumber || !value[range.upperBound].isNumber
        }
        guard delimiters.count>=2 else{return []}
        var first=(delimiters.count-2)/2,last=first+1
        var choices=[String]()
        while choices.count<12 {
            let head=value[..<delimiters[first].lowerBound],tail=value[delimiters[last].upperBound...]
            if head.count+tail.count+1<value.count {choices.append(head+"…"+tail)}
            if first==0 && last==delimiters.count-1 {break}
            if first>0 && (last==delimiters.count-1 || head.count>tail.count) {first-=1}
            else {last+=1}
        }
        return choices
    }

    var body:some View {
        ViewThatFits(in:.horizontal) {
            spacedText(value).fixedSize()
            ForEach(Self.variants(value),id:\.self){short in spacedText(short).fixedSize()}
            spacedText(value).truncationMode(.middle)
        }
        .lineLimit(1).minimumScaleFactor(1)
        .accessibilityElement(children:.ignore).accessibilityLabel(value)
    }
}

class ChatFieldCell:NSTextFieldCell {
    static let textInset:CGFloat=2
    override func drawInterior(withFrame frame:NSRect,in view:NSView) {
        // The field editor positions typed text itself. Match its baseline for unfocused drafts.
        let inset=stringValue.isEmpty ? 0:Self.textInset
        super.drawInterior(withFrame:frame.offsetBy(dx:0,dy:view.isFlipped ? inset:-inset),in:view)
    }
}

struct SpacedField:NSViewRepresentable {
    @Environment(\.isEnabled) private var enabled
    @Binding var query:String
    var prompt:String?=nil
    var focus:Binding<Bool>?=nil
    var pasteImage:((NSPasteboard)->Bool)?=nil
    let submit:()->Void

    final class Field:NSTextField {
        var changed:((String)->Void)?
        var submit:(()->Void)?
        var focus:Binding<Bool>?
        @objc func commit(){submit?()}
        override func textDidBeginEditing(_ notification:Notification) {
            super.textDidBeginEditing(notification)
            if focus?.wrappedValue==false {focus?.wrappedValue=true}
        }
        override func textDidEndEditing(_ notification:Notification) {
            super.textDidEndEditing(notification)
            if focus?.wrappedValue==true, currentEditor()==nil {focus?.wrappedValue=false}
        }

        func display(_ value:String) {
            let label=NSMutableAttributedString(string:value,attributes:[.font:NSFont.glimmer(13),.foregroundColor:NSColor.labelColor])
            applyTextTracking(label)
            attributedStringValue=label
        }
        override func textDidChange(_ notification:Notification) {
            super.textDidChange(notification)
            guard let editor=currentEditor() as? NSTextView,!editor.hasMarkedText(),let text=editor.textStorage else{return}
            applyTextTracking(text)
            changed?(editor.string)
        }
    }

    func makeNSView(context:Context)->Field {
        let field=Field()
        if prompt != nil {
            field.cell=pasteImage == nil ? ChatFieldCell(textCell:"") : ImagePasteCell(textCell:"")
            field.setContentCompressionResistancePriority(.defaultLow,for:.vertical)
            field.isEditable=true
            field.isSelectable=true
        }
        field.isBordered=false;field.drawsBackground=false;field.focusRingType = .none
        field.font = .glimmer(13);field.usesSingleLineMode=true;field.lineBreakMode = .byClipping
        field.cell?.isScrollable=true
        field.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
        field.setAccessibilityLabel("搜索名称、格式、能力或粘贴本机 API 地址")
        field.target=field;field.action=#selector(Field.commit)
        field.cell?.sendsActionOnEndEditing=false
        return field
    }
    func updateNSView(_ field:Field,context:Context) {
        field.isEnabled=enabled
        field.focus=focus
        (field.cell as? ImagePasteCell)?.editor.onImage=pasteImage
        if field.placeholderString != prompt {
            field.placeholderAttributedString=prompt.map{
                NSAttributedString(string:$0,attributes:[.font:NSFont.glimmer(13),.kern:dataTracking,
                    .baselineOffset:-ChatFieldCell.textInset,.foregroundColor:NSColor.placeholderTextColor])
            }
            field.setAccessibilityLabel(prompt ?? "搜索名称、格式、能力或粘贴本机 API 地址")
        }
        field.changed={query=$0}
        field.submit=submit
        if (field.currentEditor() as? NSTextView)?.hasMarkedText() != true,field.stringValue != query {
            field.display(query)
        }
        if enabled,focus?.wrappedValue==true,field.currentEditor()==nil {
            DispatchQueue.main.async { [weak field] in
                guard let field,let window=field.window,field.isEnabled,!field.isHiddenOrHasHiddenAncestor,
                      field.focus?.wrappedValue==true,field.currentEditor()==nil else{return}
                window.makeFirstResponder(field)
                field.currentEditor()?.selectedRange=NSRange(location:field.stringValue.utf16.count,length:0)
            }
        }
    }
}

func contextLabel(_ k:Double)->String {
    let tokens=Int(k*1024)
    if tokens%1048576==0 {return String(tokens/1048576)+"M"}
    return tokens%1024==0 ? String(tokens/1024)+"K":String(tokens)
}

func contextValue(_ k:Double,prefix:String="")->some View {
    let label=contextLabel(k)
    let hasUnit=label.hasSuffix("K") || label.hasSuffix("M")
    return HStack(alignment:.firstTextBaseline,spacing:0) {
        if !prefix.isEmpty {spacedText(prefix)}
        HStack(alignment:.firstTextBaseline,spacing:2) {
            Text(hasUnit ? String(label.dropLast()):label).tracking(dataTracking)
            if hasUnit {Text(String(label.suffix(1))).tracking(dataTracking)}
        }
    }
    .accessibilityElement(children:.ignore).accessibilityLabel(prefix+label)
}

@ViewBuilder func lucideIcon(_ name:String, size:CGFloat=16)->some View {
    if let image=NSImage(named:name+".svg") {
        Image(nsImage:image).renderingMode(.template).resizable()
            .frame(width:size,height:size).accessibilityHidden(true)
    }
}

// Three geometric dots stay centered regardless of the font's punctuation baseline.
struct FeatureDots:View {
    var diameter:CGFloat=2
    var body:some View {
        HStack(spacing:diameter) {
            ForEach(0..<3,id:\.self){_ in Circle().frame(width:diameter,height:diameter)}
        }.accessibilityHidden(true)
    }
}

struct ModelBadges: View {
    let labels: [String]
    let captions:[String]
    let visible:[Int]
    private let gap:CGFloat=7
    var visibleLabels:[String] {visible.map{labels[$0]}}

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

    init(labels:[String],width:CGFloat,scale:CGFloat) {
        self.labels=labels
        captions=labels.map(LocalModel.compactBadge)
        let font=NSFont.glimmer(11,600)
        let sizes=captions.map {
            let spacing=CGFloat($0.filter{!$0.isWhitespace}.count)*dataTracking
            return ceil((($0 as NSString).size(withAttributes:[.font:font]).width+spacing)*scale)/scale+18
        }
        self.sizes=sizes
        visible=Self.visibleIndices(sizes,width:width,gap:gap)
    }

    private let sizes:[CGFloat]
    var body: some View {
        HStack(spacing:gap) {
            ForEach(visible,id:\.self) { i in
                spacedText(captions[i]).lineLimit(1).centeredText(.glimmer(11,600))
                    .frame(width:sizes[i],height:23)
                    .foregroundStyle(accent).background(accent.opacity(0.09),in:HaloShape.badge)
                    .accessibilityLabel(labels[i])
            }
            if visible.count < labels.count {
                FeatureDots()
                    .frame(width:Self.markWidth,height:23)
                    .foregroundStyle(accent).background(accent.opacity(0.09),in:HaloShape.badge)
                    .accessibilityElement(children:.ignore).accessibilityLabel("已省略部分特性")
            }
        }.frame(height:24)
    }
}

struct PageCard:View {
    let title:String
    let subtitle:String
    let artwork:String
    let open:()->Void

    private var caption:some View {
        VStack(alignment:.leading,spacing:7) {
            HStack(spacing:7) {
                Text(title).centeredText(.glimmer(17,600))
                Image(systemName:"chevron.right").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
            }
            spacedText(subtitle).centeredText(.glimmer(12)).foregroundStyle(.primary.opacity(0.68))
        }
    }
    @ViewBuilder private var illustration:some View {
        if let image=NSImage(named:artwork+".svg") {
            Image(nsImage:image).resizable().scaledToFit()
                .frame(width:134).accessibilityHidden(true)
        }
    }
    var body:some View {
        Button(action:open) {
            HStack(spacing:0) {caption;Spacer(minLength:0);illustration}
                .padding(.leading,20).padding(.trailing,10)
                .frame(maxWidth:.infinity,maxHeight:.infinity)
                .scrollEntryContent()
                .haloSurface(HaloShape.panel)
                .contentShape(HaloShape.panel)
        }.buttonStyle(QuietButton())
        .accessibilityLabel(title).accessibilityHint(subtitle)
    }
}

struct RefreshButton:View {
    let title:String
    var busy:()->Bool={false}
    var dimWhenDisabled=false
    let refresh:()->Void
    @State private var rotation=0.0

    var body:some View {
        Button {
            guard !busy() else{return}
            withAnimation(.easeInOut(duration:0.48)){rotation+=360}
            refresh()
        } label:{
            Image(systemName:"arrow.clockwise").rotationEffect(.degrees(rotation))
                .frame(width:26,height:26).contentShape(Rectangle())
        }.buttonStyle(QuietButton(dimWhenDisabled:dimWhenDisabled)).accessibilityLabel(title).help(title)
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
    let value:Double?
    let open:()->Void
    var body:some View {
        Button(action:open) {
            Group {
                if let value {contextValue(value)}
                else {Text("—")}
            }
                .centeredBody(500).lineLimit(1).minimumScaleFactor(0.8)
                .frame(width:80,height:26,alignment:.center)
                .haloSurface(HaloShape.compact)
                .contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(dimWhenDisabled: false))
        .accessibilityLabel("选择模型参数").accessibilityValue(value.map{"上下文 "+contextLabel($0)} ?? "尚未选择模型")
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
                    .frame(width: 44, height: 44)
                    .rotationEffect(.degrees(45))
                    .scaleEffect(x: 1, y: 0.48)
                    .shadow(color: .black.opacity(0.22), radius: 3, y: 3)
                    .offset(y: CGFloat(count - 1 - 2*i) * min(3, 8.5 / CGFloat(max(1,count-1))))
            }
        }
        .frame(width: 64, height: 46)
        .accessibilityHidden(true)
    }
}

// The row follows native scrolling exactly. Only the artwork and labels inside
// its padding can slide, so adjacent surfaces and hit targets stay aligned.
struct ScrollEntry:Equatable {
    enum Layer {case row, content}
    let offset:CGFloat
    let opacity:Double
    static let still=Self(offset:0,opacity:1)

    static func motion(_ layer:Layer,height:CGFloat,viewport:CGRect?,initialTop:CGFloat)->Self {
        guard height>0,let viewport,viewport.height>0 else{return .still}
        let top=viewport.minY>0
        let visible=min(height,viewport.maxY)-max(0,viewport.minY)
        var distance=min(72,height,viewport.height)
        // A row already cut by this edge on opening must not jump on the first wheel tick.
        let initial=top ? height-initialTop : initialTop+viewport.height
        if initial>0 {distance=min(distance,initial)}
        guard visible<distance else{return .still}
        let t=max(0,visible/distance)
        func ease(_ x:CGFloat)->CGFloat {x*x*(3-2*x)}
        switch layer {
        case .row:
            return Self(offset:0,opacity:0.06+0.94*ease(t))
        case .content:
            let slide=ease(t<0.4 ? t/0.4 : (1-t)/0.6)
            return Self(offset:(top ? -1:1)*min(4,distance*0.06)*slide,opacity:1)
        }
    }
}

private extension EnvironmentValues {
    @Entry var scrollEntryOrigin:CGFloat?=nil
}

// Observe only this list and only until its first user scroll. Restoring a
// selection or following a reply does not generate a live-scroll notification.
private struct ScrollStart:NSViewRepresentable {
    @Binding var origin:CGFloat?
    final class Listener:NSView {
        var start:CGFloat?
        var begin:((CGFloat)->Void)?
        override func hitTest(_ point:NSPoint)->NSView? {nil}
        override func viewDidMoveToWindow(){
            super.viewDidMoveToWindow()
            let center=NotificationCenter.default
            center.removeObserver(self,name:NSScrollView.willStartLiveScrollNotification,object:nil)
            center.removeObserver(self,name:NSScrollView.didLiveScrollNotification,object:nil)
            start=nil
            guard window != nil,let list=enclosingScrollView else{return}
            center.addObserver(self,selector:#selector(willScroll),name:NSScrollView.willStartLiveScrollNotification,object:list)
            center.addObserver(self,selector:#selector(didScroll),name:NSScrollView.didLiveScrollNotification,object:list)
        }
        @objc private func willScroll(){start=enclosingScrollView?.contentView.bounds.minY}
        @objc private func didScroll(){
            guard let list=enclosingScrollView,let height=list.documentView?.frame.height,
                  height>list.contentSize.height else{return}
            // A legacy mouse may skip willStartLiveScroll.
            begin?(start ?? 0)
            begin=nil
        }
    }
    func makeNSView(context:Context)->Listener {Listener()}
    func updateNSView(_ view:Listener,context:Context){view.begin={origin=$0}}
}

private struct ScrollEntries:ViewModifier {
    @State private var origin:CGFloat?
    func body(content:Content)->some View {content.scrollEntries(origin:$origin)}
}

private struct ScrollRow:ViewModifier {
    @Environment(\.scrollEntryOrigin) private var origin
    let layer:ScrollEntry.Layer
    func body(content:Content)->some View {
        content.visualEffect { [origin,layer] effect,proxy in
            let motion=origin.map { start in
                ScrollEntry.motion(layer,height:proxy.size.height,viewport:proxy.bounds(of:.scrollView),
                                   initialTop:start+(proxy.bounds(of:.named("entryList"))?.minY ?? 0))
            } ?? .still
            return effect.offset(y:motion.offset).opacity(motion.opacity)
        }
    }
}

extension View {
    func scrollEntries()->some View {modifier(ScrollEntries())}
    func scrollEntries(origin:Binding<CGFloat?>)->some View {
        environment(\.scrollEntryOrigin,origin.wrappedValue)
            .coordinateSpace(name:"entryList")
            .background {if origin.wrappedValue==nil {ScrollStart(origin:origin).allowsHitTesting(false)}}
    }
    func scrollEntry()->some View {modifier(ScrollRow(layer:.row))}
    func scrollEntryContent()->some View {modifier(ScrollRow(layer:.content))}
}

// Fixed columns keep the native track still as numbers and effort labels change.
struct ParameterSliderRow<Control:View>:View {
    let title:String
    let label:String
    var enabled=true
    var reset:(()->Void)?
    @ViewBuilder let control:()->Control

    private var readout:some View {
        spacedText(label).monospacedDigit().centeredBody(500).foregroundStyle(enabled ? accent:Color.secondary)
            .lineLimit(1).frame(width:reset==nil ? 40:28,height:32,alignment:.center).contentShape(Rectangle())
    }

    var body:some View {
        HStack(spacing:12) {
            Text(title).centeredBody(500).foregroundStyle(enabled ? Color.primary:Color.secondary)
            control().tint(accent).environment(\.appearsActive,true)
                .accessibilityLabel(title).accessibilityValue(label)
            if let reset {
                Button(action:reset){readout}.buttonStyle(QuietButton(dimWhenDisabled:false))
                    .accessibilityLabel("恢复默认思考强度")
            }else{readout.accessibilityHidden(true)}
        }.disabled(!enabled).padding(.horizontal,15).frame(height:44).haloSurface(HaloShape.row)
    }
}

// Keep the attraction zone narrow even when a model declares many levels.
enum EffortTrack {
    static func snap(_ position:Double,count:Int,width:CGFloat)->Double {
        let threshold=min(0.2,8*Double(max(1,count-1))/max(1,Double(width)))
        let nearest=position.rounded()
        return abs(nearest-position)<=threshold ? nearest:position
    }
}

private struct EffortSlider:View {
    let levels:[String]
    let selection:String
    let choose:(String)->Void
    // Keep continuous tracking local. Only publish a supported level on release.
    @State private var drag:Double?
    private var active:Bool {levels.count>1}
    private var index:Int {levels.firstIndex(of:selection) ?? 0}
    private var position:Double {drag ?? Double(index)}
    private var last:Int {max(1,levels.count-1)}
    private var label:String {
        guard active else{return "默认"}
        return ReasoningPolicy.labels[levels[min(last,max(0,Int(position.rounded())))]] ?? "默认"
    }

    private func move(_ delta:Int) {
        let next=index+delta
        if active,levels.indices.contains(next) {choose(levels[next])}
    }

    private func editing(_ tracking:Bool) {
        guard active else{return}
        if tracking {drag=Double(index)}
        else if let value=drag {
            let stop=min(last,max(0,Int(value.rounded())))
            drag=nil
            if stop != index {choose(levels[stop])}
        }
    }

    private func rail(width:CGFloat)->some View {
        let value=Binding<Double>(get:{position},set:{newValue in
            guard active else{return}
            if drag != nil {
                drag=EffortTrack.snap(newValue,count:levels.count,width:width)
            }else if newValue != Double(index) {move(newValue>Double(index) ? 1:-1)}
        })
        return Slider(value:value,in:0...Double(last),onEditingChanged:editing)
            .accessibilityAdjustableAction {direction in move(direction == .increment ? 1:-1)}
            .onKeyPress(.leftArrow) {move(-1);return .handled}
            .onKeyPress(.rightArrow) {move(1);return .handled}
            .frame(height:32)
    }

    var body:some View {
        ParameterSliderRow(title:"思考强度",label:label,enabled:active,reset:{choose("auto")}) {
            GeometryReader { geo in
                rail(width:geo.size.width)
            }.frame(height:32)
        }
    }
}

struct ContextBrowser:View {
    @ObservedObject var m:Model
    let model:LocalModel
    private var value:Double {m.actualContext.map{Double($0)/1024} ?? m.context}
    private var unknownCurrent:Bool {m.managedContext && m.actualContext==nil}
    private var contextOptions:[Double] {
        if unknownCurrent && model.maxContext==nil {return []}
        let options=model.contexts
        return locked && !unknownCurrent && !options.contains(value) ? (options+[value]).sorted():options
    }
    private var locked:Bool {m.phase != .off || m.managedContext}
    private func close(){m.choosingContext=false}
    private func choose(_ n:Double) {
        guard !locked,m.selectable,model==m.selected,model.contexts.contains(n) else{return}
        m.context=n
        m.preferences.set(n,forKey:model.contextKey)
        close()
    }
    private let cardHeight:CGFloat=101
    private let columns=3
    private let rowGap:CGFloat=8
    private var viewport:CGFloat {2*cardHeight+rowGap}

    private func caption(_ index:Int, count:Int)->String {
        if model.maxContext != nil && index==count-1 {return "最大档位"}
        let labels=["最小档位","轻量档位","标准档位","扩展档位","加长档位","超长档位","超大档位"]
        return labels[min(index,labels.count-1)]
    }
    private func option(_ options:[Double],_ i:Int)->some View {
        let n=options[i],current = !unknownCurrent && n==value
        let original=model.contexts
        let slot=original.firstIndex(of:n) ?? i
        let label=current && locked ? "当前档位":caption(slot,count:original.count)
        return Button {choose(n)} label:{
            VStack(spacing:4) {
                ContextLayers(count:min(slot+1,8),selected:current)
                VStack(spacing:2) {
                    contextValue(n).centeredText(.glimmer(15,600)).frame(height:18)
                    Text(label).centeredText(.glimmer(12),lift:0.5).foregroundStyle(.primary.opacity(0.72)).frame(height:16)
                }
                .lineLimit(1)
            }
            .frame(maxWidth:.infinity).frame(height:cardHeight)
            .scrollEntryContent()
            .background {if current {HaloShape.row.fill(accent.opacity(0.15))}}
            .haloSurface(HaloShape.row)
            .overlay(alignment:.topTrailing) {
                if current {
                    Image(systemName:"checkmark.circle.fill").font(.system(size:13))
                        .foregroundStyle(accent).padding(7).accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(QuietButton(dimWhenDisabled:false)).contentShape(HaloShape.row).id(i)
        .disabled(locked).opacity(locked && !current ? 0.6:1)
        .accessibilityLabel(contextLabel(n)+"，"+label)
        .accessibilityAddTraits(current ? .isSelected:[])
    }
    private func grid(_ options:[Double])->some View {
        VStack(spacing:rowGap){
            ForEach(0..<((options.count+columns-1)/columns),id:\.self){row in
                HStack(spacing:12) {
                    ForEach(0..<columns,id:\.self) { col in
                        let index=row*columns+col
                        if index<options.count {option(options,index)}
                        else {Color.clear.frame(height:cardHeight)}
                    }
                }
                .scrollEntry()
            }
        }
    }
    var body:some View {
        let options=contextOptions
        let levels=model.effortOptions
        VStack(alignment:.leading,spacing:12){
            HStack(alignment:.center,spacing:10) {
                Text("模型参数").centeredText(.modelTitle)
                if let limit=model.maxContext {
                    contextValue(Double(limit)/1024,prefix:"最高 ")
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
            if options.isEmpty {
                VStack(spacing:4) {
                    ContextLayers(count:3,selected:false)
                    Text("引擎管理").centeredText(.glimmer(14,500))
                    Text("当前上下文").centeredText(.glimmer(12)).foregroundStyle(.secondary)
                }
                .frame(width:106,height:cardHeight).haloSurface(HaloShape.row)
                .frame(maxWidth:.infinity,alignment:.leading).frame(height:viewport,alignment:.top)
            } else if options.count>columns*2 {
                let selected=unknownCurrent ? 0:(options.firstIndex(of:value) ?? 0)
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        grid(options).scrollEntries()
                    }
                    .onAppear {
                        if selected>=columns*2 {proxy.scrollTo(selected,anchor:.bottom)}
                    }
                }.frame(height:viewport).id(options)
            }else{
                grid(options).frame(maxWidth:.infinity).frame(height:viewport,alignment:.top)
            }
            EffortSlider(levels:levels,selection:m.reasoningEffort) {m.setReasoningEffort($0,for:model)}
                .id(levels).id(model.id)
        }
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.top)
        .background {
            // Give gaps a hit target behind the controls without taking over scroll gestures.
            Color.clear.contentShape(Rectangle()).onTapGesture {}.accessibilityHidden(true)
        }
        .onExitCommand(perform:close)
    }
}

struct CopyLabel: View {
    static let mask="••••••••••••"
    let text: String
    let copied: Bool
    var modelID=false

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
        Group {
            if modelID && label==text {ModelName(label)}
            else {spacedText(label)}
        }
            .centeredText(.glimmer(12),lift:label=="—" ? 1.5:(label==Self.mask ? 2:0.5))
            .opacity(visible ? 1 : 0)
            .offset(y: visible ? 0 : hiddenY)
            .animation(.easeInOut(duration: 0.16).delay(visible ? 0.06 : 0), value: visible)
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
