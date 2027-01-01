import Foundation
import PDFKit

// Expand only inline input documents. Never resolve URLs, paths or file IDs.
enum PDFInput {
    typealias JSON = [String:Any]
    struct Failure:LocalizedError {
        let status:Int
        let code:String
        let message:String
        var errorDescription:String? {message}
    }
    private static let invalid=Failure(status:400,code:"invalid_pdf_input",message:"请内嵌完整的 PDF 数据")
    private static let limit=Failure(status:413,code:"pdf_too_large",message:"PDF 超出处理上限 请拆分后重试")
    private static let unreadable=Failure(status:422,code:"invalid_pdf",message:"PDF 已损坏或加密")
    private static let noText=Failure(status:422,code:"pdf_no_text",message:"PDF 没有可读取的文字 请先进行文字识别")
    private static let bytes=8*1024*1024, textBytes=256*1024

    private static func candidate(_ value:Any)->Bool {
        guard let part=value as? JSON,let type=part["type"] as? String,type=="file" || type=="input_file" else{return false}
        let file=part["file"] as? JSON ?? part
        for field in [part,file] {
            if (field["filename"] as? String)?.lowercased().hasSuffix(".pdf")==true {return true}
            for name in ["mime_type","media_type"] where (field[name] as? String)?.lowercased()=="application/pdf" {return true}
            for key in ["file_data","file_url","url","path","file_id"] {
                guard let data=field[key] as? String else{continue}
                let binary="data:application/octet-stream;base64,"
                let prefix=data.prefix(binary.count).lowercased()
                if data.hasPrefix("JVBERi0") || prefix.hasPrefix("data:application/pdf") ||
                    (prefix==binary && data.dropFirst(binary.count).hasPrefix("JVBERi0")) {return true}
                if !data.hasPrefix("data:") && data.prefix(4096).prefix(while:{$0 != "?" && $0 != "#"}).lowercased().hasSuffix(".pdf") {return true}
            }
        }
        return false
    }

    private static func key(_ route:String)->String? {
        switch route {
        case "/v1/chat/completions":return "messages"
        case "/v1/responses":return "input"
        default:return nil
        }
    }

    private static func partsKey(_ item:JSON,responses:Bool)->String {
        if responses,let type=item["type"] as? String,type=="function_call_output" || type=="custom_tool_call_output" {return "output"}
        return "content"
    }

    static func contains(_ body:JSON,route:String)->Bool {
        guard let field=key(route) else{return false}
        let responses=field=="input"
        if responses,let variables=(body["prompt"] as? JSON)?["variables"] as? JSON,
           variables.values.contains(where:candidate) {return true}
        guard let items=body[field] as? [Any] else{return false}
        return items.contains { item in
            guard let message=item as? JSON else{return false}
            return candidate(message) || (message[partsKey(message,responses:responses)] as? [Any])?.contains(where:candidate)==true
        }
    }

    private struct Budget {
        var remaining=bytes, pages=100, files=0, text=textBytes
        mutating func decode(_ part:JSON)throws -> Data {
            let file=part["file"] as? JSON ?? part
            guard ["url","path","file_id"].allSatisfy({part[$0]==nil && file[$0]==nil}),
                  part["file"]==nil || (part["file_data"]==nil && part["file_url"]==nil),
                  file["file_data"]==nil || file["file_url"]==nil,
                  let data=(file["file_data"] ?? file["file_url"]) as? String else{throw invalid}
            files+=1
            guard files<=4,data.utf8.count<=((remaining+2)/3)*4+64 else{throw limit}
            let encoded:String
            if data.prefix(5).lowercased()=="data:" {
                guard let comma=data.prefix(64).firstIndex(of:","),
                      ["data:application/pdf;base64","data:application/octet-stream;base64"].contains(data[..<comma].lowercased()) else{throw invalid}
                encoded=String(data[data.index(after:comma)...])
            } else {
                guard file["file_data"] != nil else{throw invalid}
                encoded=data
            }
            guard let decoded=Data(base64Encoded:encoded),decoded.base64EncodedString()==encoded else{throw invalid}
            guard decoded.count<=remaining else{throw limit}
            remaining-=decoded.count
            guard decoded.starts(with:"%PDF-".utf8),decoded.suffix(1024).range(of:Data("%%EOF".utf8)) != nil else{throw unreadable}
            return decoded
        }

        mutating func extract(_ part:JSON)throws -> String {
            let data=try decode(part)
            guard let pdf=PDFDocument(data:data),!pdf.isEncrypted,!pdf.isLocked,pdf.pageCount>0 else{throw unreadable}
            guard pdf.pageCount<=pages else{throw limit}
            pages-=pdf.pageCount
            var result=""
            for index in 0..<pdf.pageCount {
                try autoreleasepool {
                    guard let page=pdf.page(at:index) else{throw unreadable}
                    guard page.numberOfCharacters<=text else{throw limit}
                    let content=(page.string ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
                    guard !content.isEmpty else{return}
                    let line="[PDF \(files) · 第 \(index+1) 页]\n\(content)\n"
                    text-=line.utf8.count
                    guard text>=0 else{throw limit}
                    result+=line
                }
            }
            guard !result.isEmpty else{throw noText}
            return result
        }
    }

    static func expand(_ body:JSON,route:String)throws -> JSON {
        guard let field=key(route) else{return body}
        var budget=Budget(),result=body
        let responses=field=="input"
        func replace(_ part:JSON)throws -> JSON {
            ["type":responses ? "input_text":"text","text":try budget.extract(part)]
        }
        if responses,var prompt=body["prompt"] as? JSON,var variables=prompt["variables"] as? JSON {
            for name in variables.keys.sorted() {
                if let file=variables[name] as? JSON,candidate(file) {variables[name]=try replace(file)}
            }
            prompt["variables"]=variables
            result["prompt"]=prompt
        }
        guard let items=body[field] as? [Any] else{return result}
        result[field]=try items.map { item -> Any in
            guard var message=item as? JSON else{return item}
            if candidate(message) {
                guard responses,message["role"]==nil || message["role"] as? String=="user" else{throw invalid}
                return ["type":"message","role":"user","content":[try replace(message)]] as JSON
            }
            let slot=partsKey(message,responses:responses)
            guard let parts=message[slot] as? [Any],parts.contains(where:candidate) else{return item}
            guard slot=="output" || message["role"] as? String=="user" else{throw invalid}
            message[slot]=try parts.map { part -> Any in
                guard let file=part as? JSON,candidate(file) else{return part}
                return try replace(file)
            }
            return message
        }
        return result
    }
}
