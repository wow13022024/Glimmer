import Foundation
import ImageIO
import CryptoKit

// Only the generation parameters below cross the API boundary. No filename, URL,
// executable, arbitrary pipeline argument or client header reaches the worker.
struct ImageOptions:Sendable {
    static let video="/v1/videos/generations"
    static let videoSizes=LocalModel.defaultVideoSizes
    let availableVideoSizes:[String]
    static func isMedia(_ route:String)->Bool {route==generate || route==edit || route==video}
    static let sizes=["512x512","1024x1024","1536x1536","768x1024","1024x768","1344x768",
                      "768x1344","1024x1536","1536x1024"]
    static let h3Sizes=["1024x1024","1536x1536","2048x2048","768x1024","1536x2048","768x1344",
                        "1024x768","2048x1536","1344x768","1280x1280","1152x2048","2048x1152"]
    static func preferredSize(_ saved:String?,h3:Bool)->String {
        let choices=h3 ? h3Sizes:sizes
        if let saved,choices.contains(saved) {return saved}
        func pixels(_ size:String)->Int {size.split(separator:"x").compactMap{Int($0)}.reduce(1,*)}
        return choices.max{pixels($0)<pixels($1)} ?? choices[0]
    }
    let defaultSize:String
    let isVideo:Bool
    let seconds:Int
    let referenceLimit:Int
    let requiresInput:Bool
    let strength:Bool
    let steps:Int
    let h3:Bool
    init?(_ model:LocalModel,preferences:UserDefaults?=nil) {
        guard model.isImage else{return nil}
        referenceLimit=model.referenceLimit
        requiresInput=model.requiresImage
        strength=model.canSetStrength
        steps=model.defaultImageSteps
        h3=model.isH3Image
        let saved=preferences?.dictionary(forKey:"imageOptions."+model.usageID)
        isVideo=model.isVideo
        let duration=saved?["seconds"] as? Int ?? 3
        seconds=(1...5).contains(duration) ? duration:3
        let size=saved?["size"] as? String
        let sizes=model.videoSizes ?? Self.videoSizes
        availableVideoSizes=sizes
        if isVideo {
            guard let first=sizes.first else{return nil}
            defaultSize=size.flatMap{sizes.contains($0) ? $0:nil} ?? (sizes.contains("704x448") ? "704x448":first)
        }else{defaultSize=Self.preferredSize(size,h3:h3)}
    }
    static let generate="/v1/images/generations",edit="/v1/images/edits"

    // Extract only the parameters we need. Quoted filenames may include a semicolon.
    private static func parameters(_ value:String,for type:String)throws->[String:String] {
        let invalid=Issue("请检查图片参数和模型 ID")
        let kind=value.prefix{$0 != ";"}
        guard kind.trimmingCharacters(in:.whitespaces).lowercased()==type else{throw invalid}
        var rest=value[kind.endIndex...],fields=[String:String]()
        while !rest.isEmpty {
            guard let pair=rest.prefixMatch(of:#/;[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*(?:"((?:[^"\\\r\n]|\\.)*)"|([^ \t;"\r\n]+))[ \t]*/#),
                  let field=pair.2 ?? pair.3,fields.updateValue(String(field),forKey:pair.1.lowercased())==nil
            else{throw invalid}
            rest=rest[pair.range.upperBound...]
        }
        return fields
    }

    // Keep image bytes binary until the complete form has
    // passed field, type and size checks. Neither names nor paths reach the worker.
    static func multipart(_ data:Data,contentType:String)throws->Object {
        let invalid=Issue("请检查图片参数和模型 ID")
        let form=try parameters(contentType,for:"multipart/form-data")
        guard form.count==1,let token=form["boundary"],token.last != " ",
              token.wholeMatch(of:#/[A-Za-z0-9'()+_,.\/:=? -]{1,70}/#) != nil else{throw invalid}
        let boundary=Data("\r\n--\(token)".utf8),crlf=Data("\r\n".utf8),separator=Data("\r\n\r\n".utf8)
        let close=Data("--".utf8),closeLine=Data("--\r\n".utf8)
        guard data.starts(with:boundary.dropFirst(2)) else{throw invalid}
        var rest=data.dropFirst(boundary.count-2),fields=Object(),images=[Data](),imageField:String?,total=0
        while rest.starts(with:crlf) {
            rest=rest.dropFirst(2)
            guard let end=rest.prefix(8192).range(of:separator),
                  let header=String(data:rest[..<end.lowerBound],encoding:.utf8),!header.contains("\0") else{throw invalid}
            var headers=[String:String]()
            for line in header.components(separatedBy:"\r\n") {
                guard let colon=line.firstIndex(of:":"),!line.contains("\r"),!line.contains("\n") else{throw invalid}
                let key=line[..<colon].lowercased(),value=line[line.index(after:colon)...].trimmingCharacters(in:.whitespaces)
                guard ["content-disposition","content-type"].contains(key),headers.updateValue(value,forKey:key)==nil else{throw invalid}
            }
            let part=try parameters(headers["content-disposition"] ?? "",for:"form-data")
            guard let name=part["name"],part.keys.allSatisfy({$0=="name" || $0=="filename"}) else{throw invalid}
            let type=headers["content-type"]?.components(separatedBy:";").first?.trimmingCharacters(in:.whitespaces).lowercased()
            let file=["image","image[]","images","images[]"].contains(name)
            let limit=file ? ImageStore.maxInput:16384
            let body=rest[end.upperBound...]
            // A boundary prefix inside text or a binary file is not a delimiter.
            var scan=body.prefix(limit+boundary.count)
            while true {
                guard let mark=scan.range(of:boundary) else{throw invalid}
                rest=body[mark.upperBound...]
                if rest.starts(with:crlf) || rest==close || rest==closeLine {break}
                scan=scan[mark.upperBound...]
            }
            let bytes=body[..<(rest.startIndex-boundary.count)]
            if file {
                total+=bytes.count
                guard part["filename"]?.isEmpty==false,imageField==nil || imageField==name,
                      images.count<32,total<=ImageStore.maxBatch,
                      type==nil || type=="application/octet-stream" || type=="text/plain" ||
                          type=="image/png" && bytes.first==137 || type=="image/jpeg" && bytes.first==255,
                      ImageStore.validInput(bytes) else{throw invalid}
                imageField=name
                images.append(bytes)
            }else {
                guard part["filename"]==nil,fields[name]==nil,type==nil || type=="text/plain",
                      let value=String(data:bytes,encoding:.utf8),!value.contains("\0") else{throw invalid}
                switch name {
                case "model","image_model","prompt","size","response_format":fields[name]=value
                case "n","steps":
                    guard let n=Int(value),n>=0,String(n)==value else{throw invalid}
                    fields[name]=n
                case "strength":
                    guard bytes.count<=32,value.wholeMatch(of:#/(?:0|[1-9][0-9]*)(?:\.[0-9]+)?/#) != nil,
                          let n=Double(value),n.isFinite else{throw invalid}
                    fields[name]=n
                default:throw invalid
                }
            }
        }
        guard rest==close || rest==closeLine,let first=images.first else{throw invalid}
        if images.count==1 {fields["image"]=first.base64EncodedString()}
        else {fields["images"]=images.map{$0.base64EncodedString()}}
        return fields
    }

    // OpenCode converts aspect ratios to multiples of 16. Only One
    // accepts those sizes. Never round an out-of-range request into range.
    static func oneSize(_ size:String)->String? {
        if size=="auto" {return nil}
        let parts=size.split(separator:"x",omittingEmptySubsequences:false)
        guard parts.count==2 else{return size}
        var result=[String]()
        for part in parts {
            guard let n=Int(part),String(n)==part,(512...2048).contains(n),n.isMultiple(of:16) else{return size}
            result.append(String((n+32)/64*64))
        }
        return result.joined(separator:"x")
    }

    // Select a compatible worker before validating and decoding the request once.
    func supports(_ body:Object,route:String)->Bool {
        if isVideo || route==Self.video {
            return isVideo && route==Self.video && (body["image"]==nil || referenceLimit>0) &&
                   (body["size"]==nil || availableVideoSizes.contains(body["size"] as? String ?? ""))
        }
        if route==Self.edit {
            guard referenceLimit>0,((body["images"] as? [Any])?.count ?? 1)<=referenceLimit,
                  strength || body["strength"]==nil else{return false}
        }else if requiresInput {return false}
        if let size=body["size"] as? String,!Self.validSize(size,h3:h3) {return false}
        if h3,let count=body["steps"] as? Int,count != steps {return false}
        return true
    }
    static func validSize(_ size:String,h3:Bool=false)->Bool {
        let parts=size.split(separator:"x",omittingEmptySubsequences:false)
        return parts.count==2 && parts.allSatisfy{part in
            guard let n=Int(part),String(n)==part else{return false}
            return (512...(h3 ? 2048:1536)).contains(n) && n.isMultiple(of:64)
        }
    }
    func payload(_ data:Data,route:String,publicID:String,engineID:String,local:Bool=false)throws->Data {
        guard let obj=try JSONSerialization.jsonObject(with:data) as? Object else{throw Issue("请检查图片参数和模型 ID")}
        return try payload(obj,route:route,publicID:publicID,engineID:engineID,local:local)
    }
    func payload(_ obj:Object,route:String,publicID:String,engineID:String,local:Bool=false)throws->Data {
        let invalid=Issue(isVideo ? "请检查视频参数和模型 ID":"请检查图片参数和模型 ID")
        let editing=route==Self.edit || (isVideo && obj["image"] != nil)
        var allowed:Set<String>=["model","prompt","size","image","response_format","n"]
        if isVideo {allowed.insert("seconds")}else{allowed.formUnion(["steps","strength","images"])}
        guard Self.isMedia(route),isVideo == (route==Self.video),
              editing ? referenceLimit>0 : !requiresInput,
              Set(obj.keys).isSubset(of:allowed),obj["model"] as? String==publicID,
              let prompt=obj["prompt"] as? String,!prompt.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
              prompt.unicodeScalars.count<=4096,!prompt.contains("\0"),
              let size=(obj["size"] ?? defaultSize) as? String,
              let count=(obj["n"] ?? 1) as? NSNumber,CFGetTypeID(count) != CFBooleanGetTypeID(),count==1,
              (obj["response_format"] ?? "b64_json") as? String=="b64_json",
              editing || (obj["image"]==nil && obj["images"]==nil), (editing && strength) || obj["strength"]==nil
        else{throw invalid}
        var out:Object=["model":engineID,"prompt":prompt,"size":size]
        if isVideo {
            guard availableVideoSizes.contains(size),let duration=(obj["seconds"] ?? seconds) as? NSNumber,
                  CFGetTypeID(duration) != CFBooleanGetTypeID(),let n=Int(exactly:duration),(1...5).contains(n)
            else{throw invalid}
            out["seconds"]=n
        }else{
            guard Self.validSize(size,h3:h3),
                  let steps=(obj["steps"] ?? self.steps) as? NSNumber,CFGetTypeID(steps) != CFBooleanGetTypeID(),
                  let n=Int(exactly:steps),(1...80).contains(n),!h3 || n==self.steps else{throw invalid}
            out["steps"]=n
            out["response_format"]="b64_json"
        }
        if editing {
            let sources:[String]
            if let image=obj["image"] as? String,obj["images"]==nil {
                sources=[image]
            }else if local,obj["image"]==nil,let images=obj["images"] as? [String],
                     images.count>=2,images.count<=referenceLimit {
                sources=images
            }else{throw invalid}
            var total=0
            let encoded=try sources.map {source -> String in
                var image=source
                for prefix in ["data:image/png;base64,","data:image/jpeg;base64,"] where image.hasPrefix(prefix) {
                    image=String(image.dropFirst(prefix.count))
                    break
                }
                guard image.utf8.count<=4*((ImageStore.maxInput+2)/3),let bytes=Data(base64Encoded:image),
                      ImageStore.validInput(bytes) else{throw invalid}
                total+=bytes.count
                guard total<=ImageStore.maxBatch else{throw invalid}
                return image
            }
            if encoded.count==1 {out["image"]=encoded[0]}else{out["images"]=encoded}
            if strength {
                guard let v=(obj["strength"] ?? 0.7) as? NSNumber,CFGetTypeID(v) != CFBooleanGetTypeID(),
                      (0.1...1).contains(v.doubleValue) else{throw invalid}
                out["strength"]=v
            }
        }
        return try JSONSerialization.data(withJSONObject:out,options:.withoutEscapingSlashes)
    }
}

struct ImageResult {
    // A noisy 2048² RGB PNG can take just over 12 MiB before base64 encoding.
    static let maxPNG=13*1024*1024
    static let maxResponse=18*1024*1024
    static let maxVideo=32*1024*1024
    static let maxVideoResponse=4*((maxVideo+2)/3)+16_384
    let bytes:Data
    let usage:UsageCount
    private let explicitZeroCache:Bool,explicitTotal:Bool
    init?(_ data:Data,elapsed:TimeInterval,video:Bool=false) {
        guard data.count<=(video ? Self.maxVideoResponse:Self.maxResponse),let result=(try? JSONSerialization.jsonObject(with:data)) as? Object,
              !ReplyUsage.failed(result),let outputs=result["data"] as? [Object],outputs.count==1,
              let encoded=outputs[0]["b64_json"] as? String,let bytes=Data(base64Encoded:encoded),
              video ? Self.mp4(bytes) : (bytes.starts(with:[137,80,78,71]) && ImageStore.validInput(bytes,limit:Self.maxPNG)) else{return nil}
        let source=result["usage"] as? Object
        let metric=source?["generation_seconds"] as? NSNumber
        let seconds=metric.flatMap{CFGetTypeID($0)==CFBooleanGetTypeID() ? nil:$0.doubleValue} ?? 0
        let measured=seconds>0 && seconds<86400
        let duration=measured ? seconds:(elapsed>0 && elapsed<86400 ? elapsed:0)
        var meter=ReplyUsage()
        meter.update(result)
        var count=meter.result ?? UsageCount(calls:1)
        explicitZeroCache=meter.explicitZeroCache
        explicitTotal=meter.explicitTotal==count.total
        count.images=1
        count.imageSeconds=duration
        count.estimatedImageTokens=count.reported>0 && source?["estimated"] as? Bool == true
        if count.output>0 && duration>0 && (measured || count.seconds==0) {
            count.timedTokens=count.output
            count.seconds=duration
            count.estimated = !measured
        }
        if count.timedTokens>0 && count.estimatedImageTokens==true {count.estimated=true}
        usage=count
        self.bytes=bytes
    }

    // Match the Windows API. Never forward worker paths, embedded diagnostics or extra fields.
    func publicResponse()throws->Data {
        var metrics:Object=["generation_seconds":usage.imageSeconds ?? 0,"estimated":usage.estimatedImageTokens==true]
        if usage.reported>0 {
            if usage.missingInput==nil {
                metrics["prompt_tokens"]=usage.input+usage.cache
                if usage.cache>0 || explicitZeroCache {metrics["prompt_tokens_details"]=["cached_tokens":usage.cache]}
            }
            if usage.missingOutput==nil {metrics["completion_tokens"]=usage.output}
            if usage.missingInput==nil && usage.missingOutput==nil || usage.unassigned != nil || explicitTotal {
                metrics["total_tokens"]=usage.total
            }
        }
        // A 32 MiB clip expands to nearly 43 MiB. Encode complete triples straight into
        // the response in small blocks instead of allocating another full-size string.
        var data=Data(capacity:4*((bytes.count+2)/3)+512)
        data.append(contentsOf:#"{"created":\#(Int(Date().timeIntervalSince1970)),"data":[{"b64_json":""#.utf8)
        let block=3*65536
        for start in stride(from:0,to:bytes.count,by:block) {
            data.append(bytes[start..<min(start+block,bytes.count)].base64EncodedData())
        }
        data.append(contentsOf:#""}],"usage":"#.utf8)
        data.append(try JSONSerialization.data(withJSONObject:metrics))
        data.append(125)
        return data
    }
    // The worker produces ordinary, bounded MP4 files. Reject truncated boxes
    // and incomplete encodes before recording usage or committing the turn.
    static func mp4(_ data:Data)->Bool {
        guard data.startIndex==0,data.count<=maxVideo,data.count>=24,data[4..<8].elementsEqual("ftyp".utf8) else{return false}
        var position=0,moov=false,mdat=false
        while position<data.count {
            guard data.count-position>=8 else{return false}
            var length=data[position..<position+4].reduce(0){$0*256+Int($1)}
            let header=length==1 ? 16:8
            // AVFoundation may use an extended (64-bit) mdat length even for small files.
            if header==16 {
                guard data.count-position>=16,data[position+8..<position+12].allSatisfy({$0==0}) else{return false}
                length=data[position+12..<position+16].reduce(0){$0*256+Int($1)}
            }
            guard length>=header,length<=data.count-position else{return false}
            let type=data[position+4..<position+8]
            if position==0 && length<=header {return false}
            if length>header {
                if type.elementsEqual("moov".utf8) {moov=true}
                if type.elementsEqual("mdat".utf8) {mdat=true}
            }
            position+=length
        }
        return moov && mdat
    }
}

// Only the current application session owns these copies. The conversation
// and prompts live in memory; no input path is used as a destination.
struct ImageStore:Sendable {
    static let maxInput=10*1024*1024, maxBatch=64*1024*1024
    static func validInput(_ data:Data,limit:Int=maxInput)->Bool {
        guard data.count<=limit,
              data.starts(with:[137,80,78,71,13,10,26,10]) || data.starts(with:[255,216,255]),
              let src=CGImageSourceCreateWithData(data as CFData,nil),CGImageSourceGetCount(src)==1,
              let meta=CGImageSourceCopyPropertiesAtIndex(src,0,nil) as? [CFString:Any],
              let w=meta[kCGImagePropertyPixelWidth] as? Int,let h=meta[kCGImagePropertyPixelHeight] as? Int,
              (1...4096).contains(w),(1...4096).contains(h) else{return false}
        return CGImageSourceGetStatus(src) == .statusComplete
    }
    let video:Bool
    let directory:URL
    let legacyDirectory:URL
    let workRoot:URL
    init(root:URL,session:URL,model:LocalModel) {
        video=model.isVideo
        let key=SHA256.hash(data:Data(model.id.utf8)).map{String(format:"%02x",$0)}.joined()
        directory=session.appendingPathComponent(key,isDirectory:true)
        legacyDirectory=root.appendingPathComponent(key,isDirectory:true)
        workRoot=root.appendingPathComponent(key+".work",isDirectory:true)
    }
    static func removeAbandonedSessions(in parent:URL) {
        guard (try? fm.attributesOfItem(atPath:parent.path)[.type] as? FileAttributeType) == .typeDirectory,
              let urls=try? fm.contentsOfDirectory(at:parent,includingPropertiesForKeys:nil) else{return}
        for url in urls {
            let parts=url.lastPathComponent.split(separator:"-",maxSplits:1)
            guard parts.count==2,let pid=pid_t(parts[0]),pid>0,UUID(uuidString:String(parts[1])) != nil,
                  kill(pid,0) != 0,errno==ESRCH,
                  (try? fm.attributesOfItem(atPath:url.path)[.type] as? FileAttributeType) == .typeDirectory else{continue}
            try? fm.removeItem(at:url)
        }
    }
    private func copy(_ bytes:Data,movie:Bool=false)throws->URL {
        try fm.createDirectory(at:directory,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        let url=directory.appendingPathComponent(UUID().uuidString).appendingPathExtension(movie ? "mp4":bytes.first==255 ? "jpg":"png")
        do {try bytes.write(to:url,options:.atomic)}
        catch {_=rmdir(directory.path);throw error}
        return url
    }
    func result(_ bytes:Data)throws->[String:String] {
        ["role":"assistant","content":"","image":try copy(bytes,movie:video).path]
    }
    // Decode and validate large responses off the UI actor. The caller owns
    // the returned file until it is committed to a conversation.
    func saveResponse(_ data:Data) async throws->[String:String] {
        try Task.checkCancellation()
        guard let result=ImageResult(data,elapsed:0,video:video) else{throw Issue("生成失败 请检查模型组件和可用内存")}
        try Task.checkCancellation()
        do {return try self.result(result.bytes)}
        catch {throw Issue(video ? "视频未保存 请检查磁盘空间和权限":"图片未保存 请检查磁盘空间和权限")}
    }
    func references(_ images:[Data])throws->[String:String] {
        var urls=[URL]()
        do {
            for data in images {urls.append(try copy(data))}
        } catch {
            for url in urls {try? fm.removeItem(at:url)}
            _=rmdir(directory.path)
            throw error
        }
        // Absolute URL strings escape newlines, including in the application path.
        return ["role":"user","content":"","references":urls.map(\.absoluteString).joined(separator:"\n")]
    }
    static func sources(_ encoded:String)->[URL] {
        encoded.split(separator:"\n").compactMap{URL(string:String($0))}.filter(\.isFileURL)
    }
    func discard(_ turn:[String:String]) {
        var files=Self.sources(turn["references"] ?? "")
        if let path=turn["image"] {files.append(URL(fileURLWithPath:path))}
        for url in files where url.deletingLastPathComponent().path==directory.path {
            try? fm.removeItem(at:url)
        }
        // An aborted first turn must not look like a saved conversation.
        // rmdir cannot remove a directory that still owns other messages.
        if !files.isEmpty {_=rmdir(directory.path)}
    }
    // The API and the chat share a worker. Its live requests must survive a chat clear.
    private static func abandonedJobs(in root:URL)throws->[URL] {
        guard fm.fileExists(atPath:root.path) else{return []}
        guard try fm.attributesOfItem(atPath:root.path)[.type] as? FileAttributeType == .typeDirectory
        else{throw CocoaError(.fileReadInvalidFileName)}
        return try fm.contentsOfDirectory(at:root,includingPropertiesForKeys:nil).filter {url in
            let parts=url.lastPathComponent.split(separator:"-",maxSplits:3,omittingEmptySubsequences:false)
            guard parts.count==4,parts[0]=="glimmer",parts[1]=="image",let pid=pid_t(parts[2]),pid>0,!parts[3].isEmpty,
                  (try? fm.attributesOfItem(atPath:url.path)[.type] as? FileAttributeType) == .typeDirectory else{return false}
            return kill(pid,0) != 0 && errno==ESRCH
        }
    }
    static func removeAbandonedWork(in root:URL) {
        guard (try? fm.attributesOfItem(atPath:root.path)[.type] as? FileAttributeType) == .typeDirectory,
              let dirs=try? fm.contentsOfDirectory(at:root,includingPropertiesForKeys:nil) else{return}
        for dir in dirs where dir.lastPathComponent.wholeMatch(of:#/[0-9a-f]{64}\.work/#) != nil {
            for job in (try? abandonedJobs(in:dir)) ?? [] {try? fm.removeItem(at:job)}
        }
    }
    var hasResidualFiles:Bool {
        fm.fileExists(atPath:directory.path) || fm.fileExists(atPath:legacyDirectory.path) || (try? Self.abandonedJobs(in:workRoot).isEmpty) != true
    }
    func cleanWork(workerRunning:Bool=false)throws {
        for job in try Self.abandonedJobs(in:workRoot) {try fm.removeItem(at:job)}
        if !workerRunning {_=rmdir(workRoot.path)}
    }
    func clear(workerRunning:Bool=false)throws {
        try cleanWork(workerRunning:workerRunning)
        for url in [directory,legacyDirectory] {
            do {try fm.removeItem(at:url)}
            catch {
                let failure=error as NSError
                guard failure.domain==NSCocoaErrorDomain && failure.code==NSFileNoSuchFileError else{throw error}
            }
        }
    }
}
