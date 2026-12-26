import AppKit

// Exercise the actual TextKit renderer without opening or activating a window.
@main @MainActor struct ChatLayoutTests {
    static func equal(_ a:NSRect,_ b:NSRect)->Bool {
        // TextKit can sum the same glyph advances in a different order.
        a.origin==b.origin && a.height==b.height && abs(a.width-b.width)<1e-7 && ceil(a.maxX)==ceil(b.maxX)
    }
    static func compare(_ view:ChatText.MessageView,_ text:String,mine:Bool=false) {
        let message=ChatText(text:text,mine:mine)
        message.render(in:view)
        let full=ChatText.makeView()
        message.render(in:full)
        precondition(view.string.utf8.elementsEqual(text.utf8))
        precondition(view.textStorage!.isEqual(to:full.textStorage!),"Changed spacing or paragraph style at \(text.utf16.count)")
        // An empty text view uses its previous typing font for the insertion point.
        if text.isEmpty {return}
        let layout=view.layoutManager!,reference=full.layoutManager!
        let size=layout.usedRect(for:view.textContainer!),target=reference.usedRect(for:full.textContainer!)
        precondition(equal(size,target),"\(text.utf16.count) \(size) vs \(target) at \(text.suffix(40).debugDescription)")
        precondition(layout.numberOfGlyphs==reference.numberOfGlyphs)
        var glyph=0
        while glyph<layout.numberOfGlyphs {
            var a=NSRange(),b=NSRange()
            let rect=layout.lineFragmentUsedRect(forGlyphAt:glyph,effectiveRange:&a)
            let expected=reference.lineFragmentUsedRect(forGlyphAt:glyph,effectiveRange:&b)
            precondition(equal(rect,expected) && a==b,"\(glyph)/\(text.utf16.count) \(rect) \(a) vs \(expected) \(b) at \(text.suffix(40).debugDescription)")
            glyph=NSMaxRange(a)
        }
        var i=0
        while i<view.textStorage!.length {
            var a=NSRange(),b=NSRange()
            let color=layout.temporaryAttribute(.foregroundColor,atCharacterIndex:i,effectiveRange:&a) as? NSColor
            let expected=reference.temporaryAttribute(.foregroundColor,atCharacterIndex:i,effectiveRange:&b) as? NSColor
            precondition(color==expected,"Changed split-word color at \(i)/\(text.utf16.count)")
            i=min(NSMaxRange(a),NSMaxRange(b))
        }
    }

    static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let view=ChatText.makeView()
        let word=String(repeating:"GlimmerOne",count:18)
        let fragments=["示例 ",word,"...", " 结束。","\r","\n","\n","中文标点，真的能对齐吗？",
                       "\u{2028}换行","\u{2029}新段落","\n    func run() {"," return true }",
                       "\n你好 👨","\u{200D}👩","\u{200D}👧","\u{200D}👦"," é cafe","\u{301}","  https://",word,".com/a?q=1"]
        var text=""
        for chunk in fragments {
            text+=chunk
            compare(view,text)
        }
        let selection=NSRange(location:4,length:12)
        view.setSelectedRange(selection)
        compare(view,text+"\n续写")
        precondition(view.selectedRange()==selection)
        compare(view,text,mine:true)
        compare(view,text)
        compare(view,"短消息")
        compare(view,"")
        // Replace a long answer with a shorter one, then reuse the view for a new stream.
        compare(view,word+word+word)
        compare(view,"重新开始")
        let pieces=["中文","abc","  ","变体\u{fe0f}","  🏳️","\u{200D}🌈","\t","\r","\n",
                    "e","\u{301}","。","https://","example.com/test?arg=1",word,"，","结束"]
        text=""
        for i in 0..<320 {
            text+=pieces[(i*13+i/13)%pieces.count]
            if i%17==0 || i==319 {compare(view,text)}
            else {ChatText(text:text,mine:false).render(in:view)}
        }
        let chinese=String(repeating:"测试连续中文排版和标点，",count:30)
        for prefix in [chinese,String(repeating:"英文 mixed words  ",count:35),String(repeating:"字",count:450)] {
            text=prefix
            for fragment in ["", " A", "B",word,"!","\n",word," 结尾"] {
                text+=fragment
                compare(view,text)
            }
        }
        print("Streaming paragraphs, line breaks, role changes, colors, emoji and selection OK")
        let paragraph="下面把这段配置分开说明。Glimmer One 会保留本机的设置，模型名称为 Qwen4-35B-A3B，示例代码 let result = await model.generate(prompt)。"
        for separator in ["\n"," "] {
            text=String(String(repeating:paragraph+separator,count:400).prefix(32000))
            ChatText(text:text,mine:false).render(in:view)
            view.setSelectedRange(selection)
            var samples=[Double]()
            for i in 0..<200 {
                autoreleasepool {
                    text+=i%21==0 ? " 单词":"内容"
                    let start=ProcessInfo.processInfo.systemUptime
                    ChatText(text:text,mine:false).render(in:view)
                    samples.append((ProcessInfo.processInfo.systemUptime-start)*1000)
                    precondition(view.selectedRange()==selection)
                }
            }
            compare(view,text)
            print(separator==" " ? "Single paragraph":"Multiple paragraphs","32K characters, 200 appends, median ms",samples.sorted()[100])
        }
    }
}
