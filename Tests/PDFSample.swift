import Foundation
import CoreGraphics
import CoreText

func pdfSample(_ text:String="",pages:Int=1,password:String?=nil)->Data {
    let data=NSMutableData()
    let consumer=CGDataConsumer(data:data)!
    var box=CGRect(x:0,y:0,width:400,height:200)
    let options=password.map{[kCGPDFContextUserPassword:$0,kCGPDFContextOwnerPassword:$0] as CFDictionary}
    let context=CGContext(consumer:consumer,mediaBox:&box,options)!
    let font=CTFontCreateWithName("PingFangSC-Regular" as CFString,14,nil)
    for _ in 0..<pages {
        context.beginPDFPage(nil)
        if !text.isEmpty {
            let line=NSAttributedString(string:text,attributes:[NSAttributedString.Key(kCTFontAttributeName as String):font])
            context.textPosition=CGPoint(x:14,y:140)
            CTLineDraw(CTLineCreateWithAttributedString(line),context)
        }
        context.endPDFPage()
    }
    context.closePDF()
    return data as Data
}
