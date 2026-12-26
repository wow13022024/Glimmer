import AppKit

// Glass changes brightness when another app gains focus. Compare the shape
// of the title and launch label separately from the material underneath.
func pixels(_ name:String)->NSBitmapImageRep {
    let folder=CommandLine.arguments.dropFirst().first ?? NSTemporaryDirectory()
    let path=URL(fileURLWithPath:folder).appendingPathComponent(name+".png")
    return NSBitmapImageRep(data:try! Data(contentsOf:path))!
}
let chatTest=ProcessInfo.processInfo.environment["CHAT_TEST"] ?? ""
let checkingShare=chatTest=="share"
if !chatTest.isEmpty && !checkingShare {
    let main=pixels("ChatMain"),draft=pixels("ChatAgain")
    let reply=pixels(chatTest=="live" ? "ChatAnswer":"ChatMessages")
    let scale=main.pixelsWide/390
    precondition(scale>0 && main.pixelsWide==draft.pixelsWide && reply.pixelsWide==draft.pixelsWide)
    precondition(main.pixelsHigh==367*scale && draft.pixelsHigh==679*scale && reply.pixelsHigh==draft.pixelsHigh)
    for image in [draft,reply] {
        precondition(image.colorAt(x:195*scale,y:373*scale)!.alphaComponent<0.1,"Gap between panels must stay transparent")
    }
    // Both fixture messages fit at normal height. A live answer may scroll the user offscreen.
    if chatTest != "live" {
        for (left,mine) in [(23,false),(335,true)] {
            var ink=0
            for y in (379+52)*scale..<(reply.pixelsHigh-73*scale) {
                for x in left*scale..<(left+32)*scale {
                    let c=reply.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!
                    let tint=c.blueComponent-c.redComponent
                    if mine ? tint>0.18 : tint < -0.35 {ink+=1}
                }
            }
            precondition(ink>40*scale*scale,mine ? "Missing user avatar":"Missing Glimmer avatar")
        }
    }
    print("Fixed panels, transparent gap and chat avatars OK")
    exit(0)
}
let before=pixels(checkingShare ? "HaloBeforeStart" : "HaloMain")
let after=pixels(checkingShare ? "HaloStarting" : "HaloRefresh")
precondition(before.pixelsWide==after.pixelsWide && before.pixelsHigh==after.pixelsHigh)
let scale=before.pixelsWide/390
precondition(scale>0)
func check(_ label:String,_ bounds:NSRect,light:Bool,comparedTo target:NSBitmapImageRep=after,reference:NSBitmapImageRep=before) {
    precondition(reference.pixelsWide==target.pixelsWide && reference.pixelsHigh==target.pixelsHigh)
    var ink=0,delta=0
    for y in Int(bounds.minY)*scale..<Int(bounds.maxY)*scale {
        for x in Int(bounds.minX)*scale..<Int(bounds.maxX)*scale {
            func foreground(_ rep:NSBitmapImageRep)->Bool {
                let color=rep.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!
                return light ? color.greenComponent>0.76 : color.redComponent<0.45
            }
            let a=foreground(reference),b=foreground(target)
            if a {ink+=1}
            if a != b {delta+=1}
        }
    }
    print(label,"changed",delta,"of",ink)
    precondition(ink>10 && delta*20<ink)
}
if checkingShare {
    let loading=pixels("HaloLoading")
    for frame in [after,loading] {
        check("model during start",NSRect(x:40,y:116,width:263,height:32),light:true,comparedTo:frame)
        check("context during start",NSRect(x:273,y:211,width:72,height:22),light:true,comparedTo:frame)
    }
    check("loading action",NSRect(x:96,y:307,width:48,height:32),light:false,comparedTo:loading,reference:after)
    // Only sample the spinner slot, so text or timer updates cannot count as motion.
    func arc(_ image:NSBitmapImageRep)->Set<Int> {
        var points=Set<Int>()
        let midY=image.pixelsHigh-45*scale
        for y in (midY-9*scale)..<(midY+9*scale) {
            for x in (73*scale)..<(93*scale) {
                if image.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!.redComponent<0.55 {
                    points.insert(y*image.pixelsWide+x)
                }
            }
        }
        return points
    }
    let startArc=arc(after),loadingArc=arc(loading)
    precondition(min(startArc.count,loadingArc.count)>8*scale*scale)
    precondition(startArc.symmetricDifference(loadingArc).count>8*scale*scale)
    for name in ["HaloStopAction","HaloStopping","HaloDisconnect"] {
        let image=pixels(name)
        let c=image.colorAt(x:31*scale,y:image.pixelsHigh-45*scale)!.usingColorSpace(.sRGB)!
        let red=c.redComponent-c.greenComponent
        precondition(name=="HaloDisconnect" ? abs(red)<0.1 : red>0.3,name)
    }
    print("Rotating arc, coral stop and neutral disconnect OK")
    let active=pixels("HaloShare")
    let inactive=pixels("HaloClosedShare")
    for name in ["HaloShareOff","HaloShareOne","HaloClosingShare","HaloClosedShare","HaloOpeningShare"] {
        let frame=pixels(name)
        check(name+" toggle label",NSRect(x:70,y:99,width:98,height:22),light:true,comparedTo:frame,reference:active)
        for y in [169,212,255,298] {
            check(name+" field \(y)",NSRect(x:38,y:y,width:57,height:24),light:true,comparedTo:frame,reference:active)
        }
        // Four 42 pt rows and three dividers end at 331 pt. Compare the visible text to both edges.
        let cardBottom=331*scale
        let statusRows=(cardBottom..<frame.pixelsHigh).filter { y in
            (75*scale..<315*scale).contains { x in
                frame.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!.greenComponent>0.52
            }
        }
        guard let top=statusRows.first,let bottom=statusRows.last else{fatalError("缺少共享状态文字")}
        precondition(abs((top-cardBottom)-(frame.pixelsHigh-bottom-1))<=2*scale,"共享状态上下留白不一致")
    }
    // The switch can still be moving, but the values must already be a single, legible layer.
    let values=NSRect(x:104,y:165,width:248,height:161)
    check("closed fields",values,light:true,comparedTo:pixels("HaloClosingShare"),reference:inactive)
    check("opened fields",values,light:true,comparedTo:pixels("HaloOpeningShare"),reference:active)
    exit(0)
}
for (name,rect) in [("GlimmerPages",NSRect(x:40,y:115,width:159,height:195)),
                    ("GlimmerSettings",NSRect(x:86,y:85,width:154,height:249))] {
    check(name+" fully visible on open",rect,light:true,comparedTo:pixels(name+"Open"),reference:pixels(name))
}
check("model title",NSRect(x:40,y:116,width:263,height:32),light:true)
check("launch label",NSRect(x:55,y:307,width:104,height:32),light:false)
check("model held down",NSRect(x:40,y:116,width:263,height:32),light:true,comparedTo:pixels("HaloPressed"))

// Measure the ink, since a centered text frame can still have a low baseline.
func checkCenter(_ image:NSBitmapImageRep,_ name:String,_ columns:Range<Int>) {
    var ink=CGRect.null
    for y in (44*scale)..<(62*scale) {
        for x in (columns.lowerBound*scale)..<(columns.upperBound*scale) {
            if image.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!.redComponent>0.58 {
                ink=ink.union(CGRect(x:x,y:y,width:1,height:1))
            }
        }
    }
    let dy=ink.midY/CGFloat(scale)-53
    print(name,"vertical offset",dy)
    precondition(!ink.isNull && abs(dy)<=1/CGFloat(scale))
}
// Compare the visible strokes, including the leading bearing of the digit 1.
for name in ["Empty","Estimated","Exact"] {
    let image=pixels("HaloSpeed"+name)
    var groups=[CGRect]()
    for x in 39*scale..<178*scale {
        for y in 141*scale..<160*scale {
            guard image.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!.greenComponent>0.54 else{continue}
            let pixel=CGRect(x:x,y:y,width:1,height:1)
            if let last=groups.last, pixel.minX-last.maxX<=CGFloat(scale)*3 {
                groups[groups.count-1]=last.union(pixel)
            }else{groups.append(pixel)}
        }
    }
    precondition(groups.count>=3,"Missing speed elements: "+name)
    let centers=groups.map(\.midY)
    precondition(centers.max()!-centers.min()!<=CGFloat(scale),"Speed vertical alignment: "+name)
    if name != "Exact" {
        let left=groups[1].minX-groups[0].maxX,right=groups[2].minX-groups[1].maxX
        print(name,"symbol gaps",left,right)
        precondition(abs(left-right)<=CGFloat(scale),"Speed symbol position: "+name)
    }
}
let usage=pixels("HaloUsage")
for center in [187,231,276] {
    checkCenter(usage,"usage period "+String(center),(center-15)..<(center+15))
}
checkCenter(pixels("HaloPicker"),"model count",117..<180)

// Check that the value is centered in the whole capsule with no arrow.
// The 80 × 26 pt control occupies x 269…349, y 209…235 in the panel.
for n in [8,16,32,64] {
    let image=pixels("HaloContext"+String(n))
    var box=CGRect.null, arrow=CGRect.null
    for y in (212*scale)..<(232*scale) {
        for x in (278*scale)..<(344*scale) {
            let green=image.colorAt(x:x,y:y)!.usingColorSpace(.sRGB)!.greenComponent
            let pixel=CGRect(x:x,y:y,width:1,height:1)
            if x < 325*scale && green>0.8 {box=box.union(pixel)}
            if x >= 325*scale && green>0.53 {arrow=arrow.union(pixel)}
        }
    }
    let left=box.minX/CGFloat(scale)-269
    let right=349-box.maxX/CGFloat(scale)
    let dy=box.midY/CGFloat(scale)-222
    print("context",n,"left/right space",left,right,"vertical offset",dy)
    precondition(!box.isNull && arrow.isNull && abs(left-right)<=1.5 && abs(dy)<=1)
}
