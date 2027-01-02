import SwiftUI

extension UsageCount {
    private static let locale=Locale(identifier:"zh_CN")
    fileprivate var unknown:Bool {calls>0 && reported==0}
    // Promote when rounding to two decimals would produce 1,000.00.
    static func scale(_ value:Int)->(unit:String,divisor:Decimal) {
        if value>=999_995_000_000 {return ("T",1_000_000_000_000)}
        if value>=999_995_000 {return ("B",1_000_000_000)}
        return ("M",1_000_000)
    }
    func quantity(_ value:Int,showUnit:Bool=true)->String {
        if unknown {return "—"}
        let (unit,divisor)=Self.scale(value)
        let scaled=Decimal(value)/divisor
        let format=Decimal.FormatStyle.number.locale(Self.locale).precision(.fractionLength(2)).rounded(rule:.toNearestOrAwayFromZero)
        // The expanded summary fits five integer digits next to the dial.
        let text=scaled.formatted(scaled>=99_999.995 ? format.notation(.scientific):format)
        return text+(showUnit ? " "+unit:"")
    }
    var pictureCount:String {
        let n=images ?? 0
        if n<10000 {return String(n)}
        return n.formatted(.number.locale(Self.locale).notation(.compactName).precision(.significantDigits(2)))
    }
    var callCount:String {
        let number=IntegerFormatStyle<Int>.number.locale(Self.locale)
        if calls<100_000_000 {return calls.formatted(number.precision(.integerLength(2...)))}
        let compact=number.notation(calls>=1_000_000_000_000_000 ? .scientific:.compactName)
        return calls.formatted(compact.precision(.fractionLength(2)))
    }
}

struct UsagePeriodPicker:View {
    @Binding var period:Int
    @State private var anchor:Int?
    @State private var delta:CGFloat=0
    @State private var started:TimeInterval=0
    @State private var quick=false
    @State private var release:Task<Void,Never>?
    private let step:CGFloat=133/3

    private func nearest(_ x:CGFloat)->Int {
        x<=step ? 0:(x<=2*step ? 1:2)
    }
    // Keep the original grab offset even when the pointer leaves the bar.
    private func center(_ dx:CGFloat)->CGFloat {
        min(step*2.5,max(step/2,(CGFloat(anchor ?? period)+0.5)*step+dx))
    }
    private func settle() {
        anchor=nil
        delta=0
    }
    private func track(_ event:PressTracking.Event) {
        switch event {
        case .press(let x):
            release?.cancel()
            quick=false
            started=ProcessInfo.processInfo.systemUptime
            anchor=nearest(x-1)
            delta=0
        case .drag(let dx):
            if abs(dx)>=6 || delta != 0 {delta=dx}
        case .cancel:
            settle()
        case .tap,.release:
            guard anchor != nil else{return}
            if case .release(let dx)=event,abs(dx)>=6 || delta != 0 {delta=dx}
            period=nearest(center(delta))
            if case .tap=event,ProcessInfo.processInfo.systemUptime-started<0.28 {
                quick=true
                release=Task { @MainActor in
                    try? await Task.sleep(for:.milliseconds(140))
                    if !Task.isCancelled {settle()}
                }
            } else {settle()}
        }
    }

    var body:some View {
        let lifted=anchor != nil
        let x=center(delta)
        let width=lifted ? min(step+4,2*x,2*(133-x)):step-4
        let duration=quick ? (lifted ? 0.10:0.16):0.28
        let shape=RoundedRectangle(cornerRadius:lifted ? 9:7,style:.continuous)
        HStack(spacing:0){
            ForEach(0..<3,id:\.self){i in
                Button {period=i} label:{
                    Text(["今日","本月","累计"][i])
                        .centeredText(.glimmer(12,500))
                        .foregroundStyle(nearest(x)==i ? accent:Color.primary.opacity(0.72))
                        .frame(width:step,height:26)
                }.buttonStyle(QuietButton()).accessibilityAddTraits(period==i ? .isSelected:[])
            }
        }
        .background(alignment:.leading){
            shape.fill(accent.opacity(lifted ? 0:0.15))
                .overlay(shape.strokeBorder(accent.opacity(lifted ? 0.40:0),lineWidth:0.8))
                .animation(.timingCurve(0.25,0.1,0.25,1,duration:quick ? 0.10:0.32),value:lifted)
                .frame(width:width,height:lifted ? 26:22)
                .offset(x:x-width/2)
        }
        .padding(1).haloSurface(HaloShape.control)
        .scaleEffect(lifted ? 1.018:1)
        .animation(.easeInOut(duration:duration),value:lifted)
        .overlay {PressTracking(handle:track)}
        .onDisappear {release?.cancel()}
    }
}

struct UsagePanel:View {
    @ObservedObject var book:UsageBook
    let selected:LocalModel?
    let models:[LocalModel]
    let notify:(String)->Void
    let close:()->Void
    @State private var period=0
    private let colors=[Color(red:1,green:0.765,blue:0.45),Color(red:0.443,green:0.843,blue:0.74),Color(red:0.655,green:0.71,blue:0.98)]
    private func amount(_ value:Int)->String {value.formatted(.number.locale(Locale(identifier:"zh_CN")))}
    private func rawTokens(_ count:UsageCount,_ value:Int)->Bool {
        (selected?.isImage==true || count.missingInput != nil || count.missingOutput != nil) && (1..<10000).contains(value)
    }
    private func tokens(_ count:UsageCount,_ value:Int,showUnit:Bool=true,missing:Int?=nil)->some View {
        let raw=rawTokens(count,value)
        let unknown=count.unknown || (count.reported>0 && missing==count.reported)
        let approximate=count.estimatedImageTokens==true && value>0 && !unknown
        let detail=unknown ? "未返回 Token 数":(approximate ? "约 ":"")+amount(value)+" Token"
        return HStack(alignment:.firstTextBaseline,spacing:4) {
            Text(unknown ? "—":(raw ? String(value):count.quantity(value,showUnit:false))).tracking(dataTracking)
            if showUnit && !unknown {Text(raw ? "Token":UsageCount.scale(value).unit).tracking(dataTracking)}
        }.accessibilityElement(children:.ignore).accessibilityLabel(detail)
    }

    var body:some View {
        let report=UsageReport(book.rows+book.external.rows,period:period,selected:selected,models:models)
        VStack(spacing:12){
            header
            summary(report.total,estimated:report.openCode.timedTokens>0 || report.total.estimated==true)
            details(report)
        }
        .font(.glimmer(13)).monospacedDigit()
        .padding(.horizontal,23).padding(.top,6).padding(.bottom,18)
        .onChange(of:book.failed || book.external.unavailable,initial:true){_,failed in
            if failed {notify(book.failed ? "用量记录读写失败，统计可能不完整。":"暂时无法读取部分本机用量。")}
        }
        .onExitCommand(perform:close)
    }

    private var header:some View {
        HStack(spacing:8){
            Text("用量统计").centeredText(.modelTitle)
            Spacer(minLength:0)
            UsagePeriodPicker(period:$period)
            RefreshButton(title:"刷新用量",busy:{book.refreshing}) {book.refresh()}
                .font(.system(size:14,weight:.medium)).foregroundStyle(.primary.opacity(0.75))
                .disabled(book.refreshing)
            Button(action:close){
                Image(systemName:"xmark").font(.system(size:11,weight:.semibold)).foregroundStyle(.secondary)
                    .frame(width:26,height:26).haloSurface(HaloShape.compact)
            }.buttonStyle(QuietButton()).keyboardShortcut(.cancelAction).accessibilityLabel("关闭")
        }
    }

    private var mediaUnit:String {selected?.isVideo==true ? "Video":"Picture"}
    private var mediaSuffix:String {selected?.isVideo==true ? " 部":" 张"}
    private func countsMedia(_ count:UsageCount)->Bool {
        count.pictureOnly || (selected?.isVideo==true && count.reported==0)
    }

    private func summary(_ c:UsageCount,estimated:Bool)->some View {
        let pictures=countsMedia(c)
        let rate=pictures ? c.pictureSpeed:c.speed
        let unit=pictures ? mediaUnit:rawTokens(c,c.total) ? "Token":UsageCount.scale(c.total).unit+" Token"
        let speed=rate.map { value in
            if pictures,value>0,value<1e10 {
                return String(format:"%.*f",Int(min(6,max(2,1-floor(log10(value))))),value)
            }
            if value<1e10 {return String(format:"%.1f",value)}
            return value.formatted(.number.locale(Locale(identifier:"zh_CN")).notation(.scientific).precision(.fractionLength(2)))
        }
        let counts=[c.input,c.output,c.cache]
        return VStack(spacing:11){
            HStack(spacing:0) {
                VStack(alignment:.leading,spacing:6) {
                    HStack(alignment:.firstTextBaseline,spacing:6){
                        Group {
                            if pictures {Text(c.pictureCount).tracking(dataTracking)}
                            else {tokens(c,c.total,showUnit:false)}
                        }.font(.glimmer(29,600)).monospacedDigit().lineLimit(1)
                        spacedText(unit).font(.glimmer(12,500))
                            .foregroundStyle(.primary.opacity(0.65)).fixedSize().accessibilityHidden(true)
                    }
                    HStack(alignment:.center,spacing:4){
                        lucideIcon("gauge",size:16).foregroundStyle(.secondary).offset(y:0.5)
                        if let speed {
                            Text(speed).tracking(dataTracking).centeredText(.glimmer(13,500),lift:0.5).lineLimit(1)
                        }else{
                            Capsule().frame(width:13,height:1.25)
                        }
                        spacedText((pictures ? mediaUnit:"Token")+" / s").centeredText(.glimmer(11),lift:0.5).foregroundStyle(.secondary).fixedSize()
                    }
                    // Reserve the same line box when the speed is a dash instead of a number.
                    .frame(height:19)
                    .accessibilityElement(children:.ignore).accessibilityLabel("平均生成速度")
                    .accessibilityValue(speed.map{(estimated ? "约每秒 ":"每秒 ")+$0+(pictures ? mediaSuffix:" Token")} ?? "暂无数据")
                }
                Spacer(minLength:8)
                ring(c,counts:counts)
            }.padding(.leading,18).padding(.trailing,24)
            HStack(spacing:0){
                ForEach(0..<3,id:\.self){i in
                    if i>0 {Divider().frame(height:26).opacity(0.75)}
                    VStack(spacing:3){
                        Text(["输入","输出","命中"][i]).font(.glimmer(11))
                        tokens(c,counts[i],missing:i==1 ? c.missingOutput:c.missingInput).font(.glimmer(14,500))
                            .monospacedDigit().lineLimit(1).padding(.horizontal,6)
                    }.frame(minWidth:0,maxWidth:.infinity).foregroundStyle(colors[i])
                    .accessibilityElement(children:.combine)
                }
            }.padding(.horizontal,6)
        }
        .frame(height:142)
        .haloSurface(HaloShape.row)
    }

    // Reserve space for tiny dots by shortening only the largest arc. Totals are unchanged.
    static func ringLengths(_ counts:[Int],radius:CGFloat,minimum:CGFloat)->[CGFloat] {
        let circumference=2*CGFloat.pi*radius
        let total=counts.reduce(CGFloat(0)){$0+CGFloat($1)}
        guard total>0 else{return counts.map{_ in 0}}
        var lengths=counts.map{$0>0 ? max(minimum,circumference*CGFloat($0)/total):0}
        if let largest=counts.indices.max(by:{counts[$0]<counts[$1]}) {
            lengths[largest]-=lengths.reduce(0,+)-circumference
        }
        return lengths
    }

    private func ring(_ c:UsageCount,counts:[Int])->some View {
        Canvas { context,size in
            let width:CGFloat=7
            let rect=CGRect(origin:.zero,size:size).insetBy(dx:width/2,dy:width/2)
            let center=CGPoint(x:rect.midX,y:rect.midY)
            let radius=rect.width/2
            let segments=counts.indices.filter{counts[$0]>0}
            if segments.isEmpty || (segments.count==1 && (c.unassigned ?? 0)==0) {
                let tint=segments.first.map{colors[$0]} ?? Color.white.opacity(0.10)
                context.stroke(Path(ellipseIn:rect),with:.color(tint),lineWidth:width)
                return
            }
            let minimum=width+3
            let lengths=Self.ringLengths(counts+[c.unassigned ?? 0],radius:radius,minimum:minimum)
            var angle = -CGFloat.pi/2
            for i in segments {
                let arc=lengths[i]/radius
                if lengths[i]<=minimum {
                    let mid=angle+arc/2
                    let dot=CGRect(x:center.x+radius*cos(mid)-width/2,
                                   y:center.y+radius*sin(mid)-width/2,width:width,height:width)
                    context.fill(Path(ellipseIn:dot),with:.color(colors[i]))
                }else{
                    let inset=minimum/(2*radius)
                    var path=Path()
                    path.addArc(center:center,radius:radius,startAngle:.radians(angle+inset),
                                endAngle:.radians(angle+arc-inset),clockwise:false)
                    context.stroke(path,with:.color(colors[i]),style:StrokeStyle(lineWidth:width,lineCap:.round))
                }
                angle+=arc
            }
        }.frame(width:74,height:74)
        .accessibilityElement(children:.ignore).accessibilityLabel("用量构成")
        .accessibilityValue(amount(c.calls)+" 次调用")
    }

    private func details(_ report:UsageReport)->some View {
        let pictures=countsMedia(report.total)
        return VStack(alignment:.leading,spacing:0){
            row("调用明细")
            ScrollView {
                VStack(spacing:0){
                    if !pictures && report.total.reported<report.total.calls {
                        notice("有 "+amount(report.total.calls-report.total.reported)+" 次调用未返回 Token 数")
                            .scrollEntry()
                    }
                    row("本机",report.local,icon:"monitor",pictures:pictures).scrollEntry()
                    row("网络",report.lan,icon:"globe",pictures:pictures).scrollEntry()
                    Divider().padding(.vertical,5)
                    if let selected {
                        row(selected.title,report.total,icon:selected.outputIcon,modelName:selected.name,pictures:pictures).scrollEntry()
                    }else{
                        Text("未选择模型").foregroundStyle(.secondary).frame(height:28).scrollEntry()
                    }
                }.scrollEntries()
            }.scrollBounceBehavior(.basedOnSize).id(period)
        }.padding(.horizontal,4)
    }

    private func notice(_ text:String)->some View {
        Text(text).font(.glimmer(11)).foregroundStyle(accent).frame(maxWidth:.infinity,alignment:.leading).padding(.bottom,4)
    }
    private func row(_ label:String,_ c:UsageCount?=nil,icon:String?=nil,modelName:String?=nil,pictures:Bool=false)->some View {
        HStack(spacing:8){
            HStack(spacing:7) {
                if let icon {
                    lucideIcon(icon,size:16).frame(width:17).offset(y:0.5)
                        .foregroundStyle(.primary.opacity(0.64))
                }
                if let modelName {ModelName(label).accessibilityLabel(modelName)}
                else {Text(label)}
            }.frame(maxWidth:.infinity,alignment:.leading)
            Group {
                if let c {
                    Text(c.callCount).tracking(dataTracking).accessibilityLabel(amount(c.calls)+" 次调用")
                } else {Text("次数")}
            }.frame(width:82,alignment:.trailing)
            Group {
                if let c {
                    if pictures || c.pictureOnly {Text(c.pictureCount+mediaSuffix).tracking(dataTracking)}
                    else {tokens(c,c.total)}
                }else{Text("用量")}
            }.frame(width:104,alignment:.trailing)
        }
        .font(.glimmer(c==nil ? 11:13,c==nil ? 500:400))
        .foregroundStyle(.primary.opacity(c==nil ? 0.58:c?.calls==0 ? 0.68:0.95))
        .monospacedDigit().lineLimit(1)
        .frame(height:c==nil ? 20 : 28)
        .accessibilityElement(children:.combine)
    }
}
