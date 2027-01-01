private func checkPDFInput() throws {
    typealias JSON=[String:Any]
    let chat="/v1/chat/completions",responses="/v1/responses"
    func file(_ data:Data)->JSON {
        ["type":"file","file":["filename":"test.pdf","file_data":"data:application/pdf;base64,"+data.base64EncodedString()]]
    }
    func request(_ parts:[JSON],role:String="user")->JSON {
        ["messages":[["role":role,"content":parts] as JSON]]
    }
    let source=pdfSample("Glimmer 中文",pages:2)
    let body=request([["type":"text","text":"概括"],file(source),["type":"image_url","image_url":["url":"data:image/png;base64,AA=="]],file(pdfSample("Second"))])
    precondition(PDFInput.contains(body,route:chat) && !PDFInput.contains(body,route:"/api/chat"))
    let expanded=try PDFInput.expand(body,route:chat)
    let parts=(expanded["messages"] as! [JSON])[0]["content"] as! [JSON]
    precondition(parts[0]["text"] as? String=="概括" && parts[2]["type"] as? String=="image_url")
    precondition(parts[1]["text"] as? String=="[PDF 1 · 第 1 页]\nGlimmer 中文\n[PDF 1 · 第 2 页]\nGlimmer 中文\n")
    precondition(parts[3]["text"] as? String=="[PDF 2 · 第 1 页]\nSecond\n")
    let encoded=try JSONSerialization.data(withJSONObject:expanded)
    precondition(!String(decoding:encoded,as:UTF8.self).contains("test.pdf"))
    let item:JSON=["type":"input_file","file_data":source.base64EncodedString()]
    let response=try PDFInput.expand(["input":[item,["role":"user","content":[item]] as JSON]],route:responses)
    for row in response["input"] as! [JSON] {
        precondition(row["role"] as? String=="user" && (row["content"] as! [JSON])[0]["type"] as? String=="input_text")
    }
    let attachment:JSON=["type":"input_file","file_url":"data:application/octet-stream;base64,"+source.base64EncodedString()]
    let tool:JSON=["type":"function_call_output","call_id":"a","output":[attachment]]
    let prompt:JSON=["id":"p","variables":["doc":attachment]]
    precondition(PDFInput.contains(["prompt":prompt],route:responses))
    precondition(PDFInput.contains(["input":[tool]],route:responses))
    let agent=try PDFInput.expand(["prompt":prompt,"input":[tool]],route:responses)
    let content=((agent["input"] as! [JSON])[0]["output"] as! [JSON])[0]
    precondition(content["type"] as? String=="input_text" && (content["text"] as! String).contains("PDF 2"))
    precondition((((agent["prompt"] as! JSON)["variables"] as! JSON)["doc"] as! JSON)["type"] as? String=="input_text")
    precondition(!PDFInput.contains(["input":[["type":"input_file","file_url":"data:video/mp4;base64,AQ=="]]],route:responses))
    func reject(_ body:JSON,_ code:String) throws {
        do {
            _=try PDFInput.expand(body,route:chat)
            fatalError("expected \(code)")
        }catch let error as PDFInput.Failure {precondition(error.code==code)}
    }
    for url in ["https://example.invalid/doc.pdf?x=1","file:///private/test.pdf","/tmp/test.pdf"] {
        try reject(request([["type":"input_file","file_url":url]]),"invalid_pdf_input")
    }
    try reject(request([file(source)],role:"system"),"invalid_pdf_input")
    try reject(request([file(source).merging(["file_url":"file:///tmp/a.pdf"]){_,v in v}]),"invalid_pdf_input")
    try reject(request([["type":"file","file":["filename":"test.pdf","file_data":"bad%"]]]),"invalid_pdf_input")
    try reject(request([file(Data("not a PDF".utf8))]),"invalid_pdf")
    try reject(request([file(pdfSample("secret",password:"test"))]),"invalid_pdf")
    try reject(request([file(pdfSample())]),"pdf_no_text")
    try reject(request([file(pdfSample(pages:101))]),"pdf_too_large")
    try reject(request(Array(repeating:file(source),count:5)),"pdf_too_large")
    print("PDF chat, responses, mixed inputs, Chinese, encrypted, blank, damaged and bounded documents OK")
}
try checkPDFInput()
