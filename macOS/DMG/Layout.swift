import AppKit
let bg=NSImage(contentsOfFile:"DMG/Dawn.png")!
let gold=NSColor(srgbRed:1,green:0.77,blue:0.48,alpha:1)
for scale in [1,2] {
 let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:480*scale,pixelsHigh:328*scale,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
 rep.size=NSSize(width:480,height:328)
 let gc=NSGraphicsContext(bitmapImageRep:rep)!
 NSGraphicsContext.current=gc
 gc.imageInterpolation = .high
 bg.draw(in:NSRect(x:0,y:0,width:480,height:328))
 func label(_ text:String,_ top:CGFloat,_ size:CGFloat,_ weight:NSFont.Weight,_ color:NSColor,_ kern:CGFloat){
  let style:[NSAttributedString.Key:Any]=[.font:NSFont.systemFont(ofSize:size,weight:weight),.foregroundColor:color,.kern:kern]
  let t=text as NSString
  let d=t.size(withAttributes:style)
  t.draw(at:NSPoint(x:round((480-d.width+kern)/2),y:round(328-top-d.height/2)),withAttributes:style)
 }
 label("Glimmer",47,25,.semibold,NSColor(white:0.16,alpha:1),0.4)
 label("将 Glimmer 拖入右侧的应用程序文件夹",81,13,.regular,NSColor(white:0.38,alpha:1),0.2)
 let y:CGFloat=328-155
 let p=NSBezierPath();p.lineWidth=2.2;p.lineJoinStyle = .round;p.lineCapStyle = .round
 p.move(to:NSPoint(x:211,y:y));p.line(to:NSPoint(x:269,y:y))
 p.move(to:NSPoint(x:261,y:y+8));p.line(to:NSPoint(x:269,y:y));p.line(to:NSPoint(x:261,y:y-8))
 NSColor(srgbRed:0.66,green:0.45,blue:0.29,alpha:1).setStroke();p.stroke()
 gc.flushGraphics()
 try! rep.representation(using:.tiff,properties:[:])!.write(to:URL(fileURLWithPath:"DMG/bg\(scale).tiff"))
}
