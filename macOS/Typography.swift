import SwiftUI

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

let dataTracking:CGFloat = 0.5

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

// Apply spacing only between adjacent non-space characters. Keep model IDs and queries unchanged.
func spacedText(_ value:String)->Text {
    if !value.contains(where:\.isWhitespace) {return Text(value).tracking(dataTracking)}
    var label=AttributedString(value)
    label.tracking=0
    for word in label.characters.split(whereSeparator:\.isWhitespace) where word.count>1 {
        label[word.startIndex..<word.index(before:word.endIndex)].tracking=dataTracking
    }
    return Text(label)
}

func applyTextTracking(_ text:NSMutableAttributedString){
    text.beginEditing()
    text.removeAttribute(.kern,range:NSRange(location:0,length:text.length))
    let value=text.string
    for word in value.split(whereSeparator:\.isWhitespace) where word.count>1 {
        let range=NSRange(word.startIndex..<word.index(before:word.endIndex),in:value)
        text.addAttribute(.kern,value:dataTracking,range:range)
    }
    text.endEditing()
}

// Measure the same glyphs we draw. Temporary attributes never add line breaks
// or change the text a user selects and copies.
struct ChatText:NSViewRepresentable {
    let text:String
    let mine:Bool
    private static let word=try! NSRegularExpression(pattern:#"[\p{Latin}\p{N}_@#~./\\+-][\p{Latin}\p{M}\p{N}_./:?#&%=+~@\\'-]+"#)
    private static let endings=NSCharacterSet(charactersIn:".:?#&=+@'-")
    private static let breaks=CharacterSet.whitespaces
        .union(CharacterSet(charactersIn:"，。！？；、"))
        .union(CharacterSet(charactersIn:"\u{4e00}"..."\u{9fff}"))
    // 390 pt minus the panel margins, avatar, gap, opposite inset and bubble padding.
    private static let maxWidth:CGFloat=390-46-32-8-22-22
    final class MessageView:NSTextView {
        var mine:Bool?
    }
    func makeNSView(context:Context)->MessageView {Self.makeView()}
    func updateNSView(_ view:MessageView,context:Context) {render(in:view)}

    static func makeView()->MessageView {
        let view=MessageView(usingTextLayoutManager:false)
        view.isEditable=false
        view.isSelectable=true
        view.drawsBackground=false
        view.isVerticallyResizable=false
        view.isHorizontallyResizable=false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding=0
        view.textContainer?.widthTracksTextView=false
        view.textContainer?.containerSize=NSSize(width:Self.maxWidth,height:.greatestFiniteMagnitude)
        return view
    }

    // Earlier lines are stable unless the first Latin word changes the wrapping
    // mode of the paragraph. Never start inside a word, URL or composed character.
    private func tailStart(_ full:NSString,_ storage:NSTextStorage,_ layout:NSLayoutManager)->(Int,Bool) {
        let end=storage.length
        let paragraph=full.paragraphRange(for:NSRange(location:end,length:0)).location
        guard end>paragraph else{return (paragraph,false)}
        var line=NSRange()
        _=layout.lineFragmentRect(forGlyphAt:layout.glyphIndexForCharacter(at:end-1),effectiveRange:&line)
        let offset=layout.characterIndexForGlyph(at:line.location)
        guard offset>paragraph && offset<end else{return (paragraph,false)}
        let start=full.rangeOfCharacter(from:Self.breaks,options:.backwards,
            range:NSRange(location:paragraph,length:offset-paragraph)).location
        guard start != NSNotFound,full.rangeOfComposedCharacterSequence(at:start).location==start
        else{return (paragraph,false)}
        let style=storage.attribute(.paragraphStyle,at:paragraph,effectiveRange:nil) as? NSParagraphStyle
        if style?.lineBreakMode == .byCharWrapping {return (start,true)}
        let range=NSRange(location:start,length:full.length-start)
        return (Self.word.firstMatch(in:text,range:range)==nil ? start:paragraph,false)
    }

    func render(in view:MessageView) {
        guard let storage=view.textStorage,let container=view.textContainer,let layout=view.layoutManager else{return}
        let full=text as NSString
        let oldLength=storage.length
        let appending=view.mine==mine && full.length>=oldLength && text.utf8.starts(with:storage.string.utf8)
        if appending && oldLength==full.length {return}
        let (start,continued)=appending ? tailStart(full,storage,layout):(0,false)
        let tail=start==0 ? text:full.substring(from:start)
        let paragraph=NSMutableParagraphStyle()
        paragraph.alignment = .justified
        paragraph.lineSpacing=1
        let message=NSMutableAttributedString(string:tail,attributes:[
            .font:NSFont.glimmer(13),.foregroundColor:NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle:paragraph
        ])
        // Preserve Chinese punctuation rules where no word needs splitting.
        let splitting=paragraph.mutableCopy() as! NSMutableParagraphStyle
        splitting.lineBreakMode = .byCharWrapping
        let string=tail as NSString
        string.enumerateSubstrings(in:NSRange(location:0,length:string.length),options:[.byParagraphs,.substringNotRequired]) {_,range,_,_ in
            if (continued && range.location==0) || Self.word.firstMatch(in:tail,range:range) != nil {
                message.addAttribute(.paragraphStyle,value:splitting,range:range)
            }
        }
        applyTextTracking(message)
        let selection=view.selectedRange()
        storage.replaceCharacters(in:NSRange(location:start,length:oldLength-start),with:message)
        view.mine=mine
        if appending,selection.length>0,view.selectedRange() != selection {view.setSelectedRange(selection)}
        layout.ensureLayout(for:container)
        let range=NSRange(location:start,length:full.length-start)
        layout.removeTemporaryAttribute(.foregroundColor,forCharacterRange:range)
        let tint=mine ? NSColor(srgbRed:0.655,green:0.851,blue:1,alpha:1)
                      : NSColor(srgbRed:1,green:0.82,blue:0.54,alpha:1)
        Self.word.enumerateMatches(in:text,range:range){match,_,_ in
            guard var token=match?.range else{return}
            while token.length>1,Self.endings.characterIsMember(full.character(at:NSMaxRange(token)-1)) {token.length-=1}
            guard token.length>1 else{return}
            let glyphs=layout.glyphRange(forCharacterRange:token,actualCharacterRange:nil)
            guard glyphs.length>1 else{return}
            var line=NSRange()
            _=layout.lineFragmentRect(forGlyphAt:glyphs.location,effectiveRange:&line)
            if NSMaxRange(glyphs)>NSMaxRange(line) {
                layout.addTemporaryAttribute(.foregroundColor,value:tint,forCharacterRange:token)
            }
        }
        view.invalidateIntrinsicContentSize()
    }
    func sizeThatFits(_ proposal:ProposedViewSize,nsView view:MessageView,context:Context)->CGSize? {
        guard let container=view.textContainer,let layout=view.layoutManager else{return nil}
        let used=layout.usedRect(for:container)
        return CGSize(width:min(Self.maxWidth,ceil(used.maxX)),height:ceil(used.maxY))
    }
}
