import Foundation
import Combine
import CryptoKit
import SQLite3
import class AppKit.NSWorkspace

// Input here excludes cache hits. Both Ollama and OpenAI include them in prompt tokens.
struct UsageCount: Codable, Equatable {
    var calls=0, reported=0, input=0, output=0, cache=0
    var timedTokens=0, seconds=0.0
    var estimated:Bool?
    // Optional for compatibility with rows created before image generation.
    var images:Int?
    var imageSeconds:Double?
    var estimatedImageTokens:Bool?
    // Legacy rows with reported tokens always included both counters.
    var missingInput:Int?, missingOutput:Int?, unassigned:Int?
    fileprivate var valid:Bool {
        calls>=reported && reported>=0 && input>=0 && output>=timedTokens && timedTokens>=0 &&
            cache>=0 && seconds>=0 && seconds.isFinite &&
            (0...reported).contains(missingInput ?? 0) && (0...reported).contains(missingOutput ?? 0) && (unassigned ?? 0)>=0 &&
            (images ?? 0)>=0 && (images ?? 0)<=calls && (imageSeconds ?? 0)>=0 && (imageSeconds ?? 0).isFinite
    }
    private static func sum(_ a:Int,_ b:Int)->Int {
        let (value,overflow)=a.addingReportingOverflow(b)
        return overflow ? Int.max:value
    }
    var total:Int { Self.sum(Self.sum(input,output),Self.sum(cache,unassigned ?? 0)) }
    var pictureOnly:Bool {(images ?? 0)>0 && reported==0}
    var pictureSpeed:Double? {
        guard let images,let imageSeconds,imageSeconds>0 else{return nil}
        let rate=Double(images)/imageSeconds
        return rate.isFinite ? rate:nil
    }
    var speed:Double? {
        guard seconds>0 else{return nil}
        let rate=Double(timedTokens)/seconds
        return rate.isFinite ? rate:nil
    }

    mutating func add(_ other:Self) {
        calls=Self.sum(calls,other.calls); reported=Self.sum(reported,other.reported)
        input=Self.sum(input,other.input); output=Self.sum(output,other.output); cache=Self.sum(cache,other.cache)
        if let n=other.missingInput {missingInput=Self.sum(missingInput ?? 0,n)}
        if let n=other.missingOutput {missingOutput=Self.sum(missingOutput ?? 0,n)}
        if let n=other.unassigned {unassigned=Self.sum(unassigned ?? 0,n)}
        timedTokens=Self.sum(timedTokens,other.timedTokens); seconds=min(seconds+other.seconds,.greatestFiniteMagnitude)
        if other.estimated==true {estimated=true}
        if let n=other.images {
            images=Self.sum(images ?? 0,n)
            imageSeconds=min((imageSeconds ?? 0)+(other.imageSeconds ?? 0),.greatestFiniteMagnitude)
            if other.estimatedImageTokens==true {estimatedImageTokens=true}
        }
    }

    static func response(_ obj:Object)->Self? {
        var reply=ReplyUsage()
        reply.update(obj)
        return reply.result
    }
}

// Strata and llama.cpp can send usage and timings in either order.
// Keep only numeric snapshots for one request, never add overlapping totals.
struct ReplyUsage {
    private var prompt:Int?,generated:Int?,total:Int?,detail:Int?,hits:Int?,misses:Int?
    private var mediaInput=[String:Int](),mediaOutput=[String:Int]()
    private static func pairedInput(_ detail:Int?,_ hit:Int?,_ miss:Int?)->Int? {
        guard let cached=detail ?? hit,let miss,hit==nil || hit==cached else{return nil}
        let input=cached+miss
        return input<=Int32.max ? input:nil
    }
    // Explicit details win. Validate a split hit/miss pair only once its input is known.
    private func cacheHits(_ input:Int?)->Int? {
        if let detail,detail<=(input ?? Int.max) {return detail}
        if let input,let hits,let misses,hits+misses != input {return nil}
        return hits
    }
    var explicitZeroCache:Bool {cacheHits(prompt)==0}
    var explicitTotal:Int? {total}
    private typealias Timing=(tokens:Int?,seconds:Double,rate:Double?)
    private var breakdown:UsageCount?,nextBreakdown:UsageCount?
    private var timing:Timing?,nextTiming:Timing?
    private var estimated=false
    private var first:TimeInterval?, last:TimeInterval?

    private func matchingBreakdown(_ input:Int?)->UsageCount? {
        func matches(_ t:UsageCount)->Bool {
            (input==nil || input==t.input+t.cache) && (generated==nil || generated==t.output) && (total==nil || total==t.total)
        }
        let latest=breakdown.flatMap{matches($0) ? $0:nil}
        guard let saved=nextBreakdown else{return latest}
        // A reported total can confirm a split only if that split is unambiguous.
        if total != nil,matches(saved) {
            if let latest,latest.output != saved.output {return nil}
            return latest ?? saved
        }
        // Without an explicit count, progress is cumulative only for the same prompt and cache.
        if total==nil,generated==nil,let latest,latest.input==saved.input,
           latest.cache==saved.cache,saved.output>latest.output {return saved}
        return latest
    }

    private var engineCounts:(input:Int?,output:Int?,cache:Int) {
        var input=prompt,output=generated,cache=0
        // An explicit hit/miss pair takes priority over the timing snapshot.
        if input==nil,let paired=Self.pairedInput(detail,hits,misses) {
            let fits=total.map { sum in output.map{paired+$0==sum} ?? (paired<=sum) } ?? true
            if fits {input=paired}
        }
        if let t=matchingBreakdown(input) {
            input=t.input+t.cache; output=t.output; cache=t.cache
        }
        return (input,output,cache)
    }

    private var counts:UsageCount? {
        var (input,output,cache)=engineCounts
        // Explicit totals and engine counters already include the media. Only
        // fill missing directions when their breakdown fits the reported total.
        let inputCount=input ?? (mediaInput.isEmpty ? nil:mediaInput.values.reduce(0,+))
        let outputCount=output ?? (mediaOutput.isEmpty ? nil:mediaOutput.values.reduce(0,+))
        if (inputCount ?? 0)+(outputCount ?? 0) <= (total ?? Int.max) {
            input=inputCount; output=outputCount
        }
        guard input != nil || output != nil || total != nil else{return nil}
        if let input,let cached=cacheHits(input),cached<=input {cache=cached}
        var c=UsageCount(calls:1,reported:1,input:(input ?? 0)-cache,output:output ?? 0,cache:cache)
        if input==nil {c.missingInput=1}
        if output==nil {c.missingOutput=1}
        if let total,total>c.total {c.unassigned=total-c.total}
        return c
    }

    static func failureEvent(_ event:String)->Bool {
        ["response.failed","response.cancelled","response.canceled","error"].contains(event)
    }
    // Some compatible servers return an error document under HTTP 200.
    // Inspect protocol envelopes only, never generated JSON, tool arguments or generic "code" fields.
    static func errorEnvelope(_ data:Object)->Bool {
        if data["object"] as? String=="error" {return true}
        if let status=data["status_code"] as? Int {return (400...599).contains(status)}
        return (data["status_code"] as? String)?.wholeMatch(of:#/[45][0-9]{2}/#) != nil
    }
    static func hasError(_ data:Object)->Bool {
        if errorEnvelope(data) {return true}
        guard let error=data["error"],!(error is NSNull) else{return false}
        // JSON booleans can bridge to NSNumber. Only an actual false clears the flag.
        return CFGetTypeID(error as CFTypeRef) != CFBooleanGetTypeID() || (error as? Bool) != false
    }
    static func failed(_ obj:Object)->Bool {
        let response=obj["response"] as? Object ?? [:]
        let choices=obj["choices"] as? [Object] ?? []
        let errors=["failed","cancelled","canceled","error"]
        return hasError(obj) || hasError(response) || errors.contains(obj["status"] as? String ?? "")
            || errors.contains(response["status"] as? String ?? "") || errors.contains(obj["done_reason"] as? String ?? "")
            || choices.contains{errors.contains($0["finish_reason"] as? String ?? "")}
            || failureEvent(obj["type"] as? String ?? "")
    }

    // Only visible text belongs in the transcript, never reasoning, tool arguments or media.
    private static func partText(_ value:Any)->String {
        if let text=value as? String {return text}
        guard let part=value as? Object else{return ""}
        if let type=part["type"],!["text","output_text","refusal"].contains(type as? String ?? "") {return ""}
        if let text=part["text"] as? String,!text.isEmpty {return text}
        return part["refusal"] as? String ?? ""
    }
    static func messageText(_ message:Object?)->String {
        let content=message?["content"]
        let body=content as? String ?? (content as? [Any])?.map(partText).joined() ?? ""
        if let refusal=message?["refusal"] as? String,!refusal.isEmpty,body.allSatisfy(\.isWhitespace) {return refusal}
        return body
    }
    private func hasOutput(_ obj:Object)->Bool {
        func text(_ value:Any?)->Bool {(value as? String)?.isEmpty==false}
        func hasDelta(_ value:Any?)->Bool {
            guard let delta=value as? Object else{return false}
            if text(delta["content"]) || text(delta["refusal"]) ||
                (delta["content"] as? [Any])?.contains(where:{!Self.partText($0).isEmpty})==true ||
                text(delta["reasoning_content"]) || text(delta["reasoning"]) ||
                text(delta["thinking"]) || text((delta["function_call"] as? Object)?["arguments"]) {return true}
            return (delta["tool_calls"] as? [Object])?.contains{text(($0["function"] as? Object)?["arguments"])}==true
        }
        if text(obj["response"]) || hasDelta(obj["message"]) {return true}
        if (obj["choices"] as? [Object])?.contains(where:{text($0["text"]) || hasDelta($0["delta"])})==true {return true}
        return text(obj["delta"]) && ["response.output_text.delta","response.refusal.delta","response.reasoning_text.delta",
                                      "response.function_call_arguments.delta"].contains(obj["type"] as? String ?? "")
    }

    private func number(_ value:Any?)->Int? {
        guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
              let value=Int(exactly:n),value>=0,value<=Int32.max else{return nil}
        return value
    }

    // Cache, predictions and reasoning are subsets, not additional modalities.
    private func mediaTokens(_ previous:[String:Int],_ sources:Any?...)->[String:Int]? {
        // Aliases in one event can be complementary. The inner response wins per channel.
        var changes=[String:Int]()
        source: for case let details as Object in sources {
            var updates=[String:Int]()
            for key in ["text_tokens","image_tokens","audio_tokens","video_tokens"] {
                guard let part=details[key],!(part is NSNull) else{continue}
                guard let count=number(part) else{continue source}
                updates[key]=count
            }
            changes.merge(updates){first,_ in first}
        }
        guard !changes.isEmpty else{return nil}
        let counts=previous.merging(changes){_,new in new}
        return counts.values.reduce(0,+)<=Int32.max ? counts:nil
    }

    // A Responses wrapper and its payload describe one event. Resolve aliases before comparing it to prior progress.
    private func replyMetrics(_ outer:Object?,_ inner:Object?)->Object? {
        guard let outer,let inner else{return inner ?? outer}
        let prompt=number(outer["prompt_tokens"]) ?? number(outer["input_tokens"])
        let output=number(outer["completion_tokens"]) ?? number(outer["output_tokens"])
        let input=number(inner["prompt_tokens"]) ?? number(inner["input_tokens"]) ?? prompt
        let generated=number(inner["completion_tokens"]) ?? number(inner["output_tokens"]) ?? output
        let sameInput=prompt==nil || prompt==input,sameOutput=output==nil || output==generated
        var merged=inner
        merged["prompt_tokens"]=input; merged["completion_tokens"]=generated
        if sameInput && sameOutput && number(inner["total_tokens"])==nil {merged["total_tokens"]=outer["total_tokens"]}
        if sameInput {
            let cached=[inner,outer].flatMap{usage in
                ["prompt_tokens_details","input_tokens_details"].compactMap{(usage[$0] as? Object)?["cached_tokens"]}
            }
            if let value=cached.first(where:{number($0) != nil}) ?? cached.first {
                merged["prompt_tokens_details"]=["cached_tokens":value]
            }
            for key in ["prompt_cache_hit_tokens","prompt_cache_miss_tokens"] where inner[key]==nil {merged[key]=outer[key]}
        }
        if sameOutput {
            for key in ["total_completion_time_sec","avg_compl_tok_per_sec"] where inner[key]==nil {merged[key]=outer[key]}
        }
        if let flag=outer["estimated"] as? NSNumber,CFGetTypeID(flag)==CFBooleanGetTypeID(),flag.boolValue {merged["estimated"]=true}
        return merged
    }

    // Keep the most advanced other sample until an explicit count or total disambiguates the two.
    private func retainPrior(_ active:Int?,_ saved:Int?,_ incoming:Int?)->Bool {
        guard let active,active != incoming else{return false}
        return saved==incoming || active>=(saved ?? 0)
    }

    // The return value classifies the frame for delivery. Counters can stay unchanged on a timing-only event.
    @discardableResult mutating func update(_ obj:Object,now:TimeInterval=ProcessInfo.processInfo.systemUptime)->Bool {
        func metric(_ value:Any?)->Double? {
            guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
                  n.doubleValue.isFinite,n.doubleValue>=0 else{return nil}
            return n.doubleValue
        }
        if hasOutput(obj) {
            if first==nil {first=now}
            last=now
        }
        let outer=obj["usage"] as? Object,inner=(obj["response"] as? Object)?["usage"] as? Object
        let usage=replyMetrics(outer,inner)
        let input=number(usage?["prompt_tokens"]) ?? number(usage?["input_tokens"]) ?? number(obj["prompt_eval_count"])
        let output=number(usage?["completion_tokens"]) ?? number(usage?["output_tokens"]) ?? number(obj["eval_count"])
        let sum=number(usage?["total_tokens"])
        // Keep raw fields for stream filtering even when a count is invalid.
        let details=(usage?["prompt_tokens_details"] as? Object)?["cached_tokens"]
        let alternate=(usage?["input_tokens_details"] as? Object)?["cached_tokens"]
        let native=obj["prompt_eval_cached_count"],direct=usage?["prompt_cache_hit_tokens"]
        let cached=number(details) ?? number(alternate) ?? number(native)
        let hit=number(direct),miss=number(usage?["prompt_cache_miss_tokens"])
        let pair=Self.pairedInput(cached,hit,miss)
        let replacesPair=pair != nil && Self.pairedInput(detail,hits,misses) != nil
        var reported=usage != nil
        if usage != nil || input != nil || output != nil {
            let incoming=mediaTokens(mediaInput,inner?["prompt_tokens_details"],inner?["input_tokens_details"],
                                     outer?["prompt_tokens_details"],outer?["input_tokens_details"])
            let outgoing=mediaTokens(mediaOutput,inner?["completion_tokens_details"],inner?["output_tokens_details"],
                                     outer?["completion_tokens_details"],outer?["output_tokens_details"])
            // Only retire a fully accounted subtotal. An explicit input outranks a cache pair.
            if let total,sum==nil,!mediaInput.isEmpty || !mediaOutput.isEmpty || replacesPair {
                let engine=engineCounts
                let oldInput=engine.input ?? mediaInput.values.reduce(0,+)
                let oldOutput=engine.output ?? mediaOutput.values.reduce(0,+)
                if oldInput+oldOutput==total {
                    let revised=input ?? prompt ?? pair
                    let newInput=revised ?? engine.input ?? incoming?.values.reduce(0,+) ?? oldInput
                    let newOutput=output ?? engine.output ?? outgoing?.values.reduce(0,+) ?? oldOutput
                    if newInput != oldInput || newOutput != oldOutput {self.total=nil}
                }
            }
            if let incoming {mediaInput=incoming}
            if let outgoing {mediaOutput=outgoing}
        }
        if let flag=usage?["estimated"] as? NSNumber,CFGetTypeID(flag)==CFBooleanGetTypeID(),flag.boolValue {estimated=true}
        let times=obj["timings"] as? Object
        let statsRate=(obj["stats"] as? Object)?["tokens_per_second"]
        if times != nil || statsRate != nil || obj["eval_duration"] != nil {reported=true}
        let predicted=number(times?["predicted_n"])
        let unconfirmed=generated==nil
        if input != nil || output != nil || sum != nil || details != nil || alternate != nil || native != nil || direct != nil || miss != nil {
            reported=true
            // A cache-only frame can precede the first prompt, but not carry across a revision.
            if let input,let prompt,input != prompt {total=nil;detail=nil;hits=nil;misses=nil}
            if let output,let generated,output != generated {total=nil}
            prompt=input ?? prompt; generated=output ?? generated; total=sum ?? total
            // Invalidate stale peers before writing either half of the new snapshot.
            if prompt==nil,let misses {
                if let miss,miss != misses || replacesPair {detail=nil;hits=nil}
                if let old=detail ?? hits,let new=cached ?? hit,old != new {self.misses=nil}
            }
            if let cached,cached<=(prompt ?? Int.max) {detail=cached}
            if let hit,hit<=(prompt ?? Int.max) {hits=hit}
            if let miss {misses=miss}
        }
        // Keep the highest unconfirmed cumulative count, even if earlier progress arrives late.
        if let output,nextBreakdown?.output==output {
            let prior=breakdown
            breakdown=nextBreakdown
            nextBreakdown=unconfirmed && prior?.output != output ? prior:nil
        }
        if let predicted,let fresh=number(times?["prompt_n"]),let cached=number(times?["cache_n"] ?? 0) {
            // llama.cpp prompt_n excludes reused tokens, unlike usage.prompt_tokens.
            let counts=UsageCount(calls:1,reported:1,input:fresh,output:predicted,cache:cached)
            if generated==nil || generated==predicted {
                if unconfirmed,retainPrior(breakdown?.output,nextBreakdown?.output,predicted) {nextBreakdown=breakdown}
                breakdown=counts
            } else if predicted>=(nextBreakdown?.output ?? 0) {nextBreakdown=counts}
        }
        let tokens=predicted ?? output
        let current=generated ?? (mediaOutput.isEmpty ? breakdown?.output:counts?.output)
        if let current,nextTiming?.tokens==current {
            let prior=timing
            timing=nextTiming
            nextTiming=unconfirmed && prior?.tokens != current ? prior:nil
        }
        // Bind an unnumbered duration once. A later output revision needs a new duration.
        if let current,current>0 {
            if timing?.tokens==nil {timing?.tokens=current}
            if timing?.tokens==current,tokens==nil {return reported}
        }
        if times?["predicted_n"] == nil || predicted != nil {
            let eval=metric(obj["eval_duration"]) ?? 0
            let ms=metric(times?["predicted_ms"]) ?? 0
            // mistral.rs reports prompt and completion timings separately.
            let seconds=eval>0 ? eval/1e9:ms>0 ? ms/1000:(metric(usage?["total_completion_time_sec"]) ?? 0)
            let rate=metric(times?["predicted_per_second"] ?? statsRate ?? usage?["avg_compl_tok_per_sec"])
            if seconds<86400,seconds>0 || (rate ?? 0)>0 {
                let sample:Timing=(tokens ?? current,seconds,eval>0 ? nil:rate)
                if current==nil || current==sample.tokens {
                    if unconfirmed,retainPrior(timing?.tokens,nextTiming?.tokens,sample.tokens) {nextTiming=timing}
                    timing=sample
                } else if let count=sample.tokens,count>=(nextTiming?.tokens ?? 0) {nextTiming=sample}
            }
        }
        return reported
    }

    var result:UsageCount? {
        guard var result=counts else{return nil}
        guard result.output>0 else{return result}
        let matched=timing?.tokens==result.output ? timing:nextTiming
        if let timing=matched,timing.tokens==result.output {
            // A single end token can have a placeholder duration and an explicit zero rate.
            if result.output==1 && timing.rate==0 {return result}
            var duration=timing.seconds
            if duration==0,let rate=timing.rate,rate>0 {duration=Double(result.output)/rate}
            if duration>0,duration<86400 {
                result.timedTokens=result.output; result.seconds=duration
                if estimated {result.estimated=true}
                return result
            }
        }
        // Exclude queueing, time to first token, buffered bursts and usage-only frames.
        if result.output>1,let first,let last,last-first>=0.02,last-first<86400 {
            result.timedTokens=result.output-1; result.seconds=last-first; result.estimated=true
        }
        return result
    }
}

// Keep at most one bounded SSE event, NDJSON row or non-streaming JSON reply.
// A client that didn't request usage must not receive an extra choices:[] event.
struct ReplyMeter {
    static let utf8BOM=Data([0xef,0xbb,0xbf])
    private var firstEvent=true
    var streaming=false, includeUsage=false, native=false, responses=false
    var publicID:String?
    var shared=false
    private var protectErrors:Bool {shared || publicID != nil}
    private static let backendError=Data(#"{"error":{"message":"本机模型服务不可用"}}"#.utf8)
    static let outputLimitMessage="输出上限不足 请提高输出上限"
    static let outputLimitError=Data(#"{"error":{"message":"\#(outputLimitMessage)","type":"invalid_request_error","code":"empty_output_limit"}}"#.utf8)
    var chatChoices:Int?
    private var skipLimit=false
    private var checkChatLimit:Bool {chatChoices==1 && !skipLimit}
    private(set) var emptyLimit=false
    var validateJSON=false
    var holdingJSON:Bool {!streaming && (validateJSON || shared || (checkChatLimit && !overflow))}
    private var buffer=Data(), overflow=false
    private var measured=ReplyUsage()
    private var finished=false, failed=false, sawOutput=false
    private var normalStop=false, incomplete=false, visible=false
    func acceptsEffort(_ count:UsageCount)->Bool {
        // An engine can emit only EOS. Require both a normal stop and an actual generated token in that case.
        finished && !failed && !incomplete && ((chatChoices==nil ? sawOutput:visible) || (normalStop && count.output>0))
    }
    var invalidDocument:Bool {validateJSON && !streaming && (failed || overflow)}
    private var usage:UsageCount? {
        guard finished,!failed else{return nil}
        if let counts=measured.result {return counts}
        // An empty HTTP 200, role-only delta or stop marker alone is not a generation.
        return sawOutput ? UsageCount(calls:1):nil
    }
    // A chat server may include a foreign "done" or "status" field before its final timing or error.
    var terminalUsage:UsageCount? {streamEnded ? usage:nil}
    private(set) var continuation:SHA256.Digest?
    private(set) var outputItems=Set<SHA256.Digest>()
    static func responseKey(_ value:Any?)->SHA256.Digest? {
        guard let id=value as? String,id.utf8.count<=1024,outputText(id) else{return nil}
        return SHA256.hash(data:Data(id.utf8))
    }
    private mutating func rememberItem(_ item:Object?) {
        if outputItems.count<256,let key=Self.responseKey(item?["id"]) {outputItems.insert(key)}
    }
    private var lineHasContent=false
    private var pendingCR=false
    private(set) var streamEnded=false
    // Responses terminal events can repeat the full output. Count UTF-8 wire
    // bytes, including separators, without raising the ordinary delta limit.
    var acceptsContext=false
    static let generateLimit=12*1024*1024 // up to 1M Int32 tokens on a final /api/generate row
    static let jsonLimit=4*1024*1024
    private static let deltaLimit=256*1024
    private var eventLimit:Int {
        if native && acceptsContext {return Self.generateLimit}
        return responses ? 1024*1024:Self.deltaLimit
    }
    static func tokenKey(_ value:Any?)->SHA256.Digest? {
        guard let list=value as? [NSNumber],(1...1048576).contains(list.count) else{return nil}
        var tokens=[Int32]()
        tokens.reserveCapacity(list.count)
        for n in list {
            guard CFGetTypeID(n) != CFBooleanGetTypeID(),let token=Int32(exactly:n),token>=0 else{return nil}
            tokens.append(token)
        }
        return tokens.withUnsafeBytes{SHA256.hash(data:$0)}
    }
    private mutating func validRow(_ obj:Object,bytes:Int,limit:Int)->Bool {
        guard bytes>limit else{return true}
        guard acceptsContext,obj["done"] as? Bool==true,let key=Self.tokenKey(obj["context"]) else{return false}
        var metadata=obj
        metadata["context"]=[Int]()
        guard let data=try? JSONSerialization.data(withJSONObject:metadata),data.count<=limit else{return false}
        continuation=key
        return true
    }

    // Foundation accepts trailing commas that strict Agent clients reject.
    // Check the wire document, ignoring commas and escaped quotes in strings.
    private static func replyJSON(_ data:Data)->Any? {
        let trailing=data.withUnsafeBytes { bytes -> Bool in
            var quoted=false,escaped=false,comma=false
            for byte in bytes {
                if quoted {
                    if escaped {escaped=false}
                    else if byte==92 {escaped=true}
                    else if byte==34 {quoted=false}
                }else {
                    switch byte {
                    case 9,10,13,32:continue
                    case 93,125:if comma {return true}
                    case 34:quoted=true
                    default:break
                    }
                    comma=byte==44
                }
            }
            return false
        }
        return trailing ? nil:try? JSONSerialization.jsonObject(with:data,options:.fragmentsAllowed)
    }

    mutating func receive(_ data:Data)->Data {
        guard !streamEnded else{return Data()}
        var output=Data()
        if !streaming {
            let limit=acceptsContext ? Self.generateLimit:Self.jsonLimit
            // Pass large plain replies through before the pending HTTP write reaches its 4 MiB limit.
            if holdingJSON && !validateJSON && !protectErrors && buffer.count+data.count>limit/2 {
                skipLimit=true
                output=buffer
                output.append(data)
            }
            if buffer.count+data.count>limit {overflow=true;buffer.removeAll()}
            if !overflow {
                buffer.append(data)
                // Some Ollama servers send streaming rows as application/json.
                // Inspect complete rows before a client disconnects at done:true.
                if native && data.contains(10) {
                    while let end=buffer.firstIndex(of:10) {
                        let line=buffer[..<end]
                        if !line.allSatisfy({$0==9 || $0==13 || $0==32}) {
                            guard let obj=Self.replyJSON(line) as? Object,
                                  obj["done"] is Bool || ReplyUsage.failed(obj) else {
                                native=false // Retain a pretty-printed document for finish().
                                break
                            }
                            guard validRow(obj,bytes:line.count,limit:Self.jsonLimit) else {
                                failed=true;streamEnded=true;buffer.removeAll()
                                return output+streamError
                            }
                            _=consume(obj)
                            if let publicID {
                                output.append(relabeled(obj,publicID))
                                output.append(10)
                            }
                        }
                        buffer.removeFirst(end-buffer.startIndex+1)
                        if streamEnded {break}
                    }
                }
            }
            return !protectErrors && !holdingJSON && output.isEmpty ? data:output
        }
        var remaining=data[...]
        while !remaining.isEmpty {
            // A trailing CR can be half a CRLF. If the next byte is not LF,
            // finish the previous line before consuming it. NDJSON uses LF only.
            let loneCR=pendingCR && remaining.first != 10
            let end:Int?
            if loneCR {end=remaining.startIndex}
            else if native {end=remaining.firstIndex(of:10).map{$0+1}}
            else {end=remaining.firstIndex{$0==10 || $0==13}.map{index in
                remaining[index]==13 && index+1<remaining.endIndex && remaining[index+1]==10 ? index+2:index+1
            }}
            let part=remaining[..<(end ?? remaining.endIndex)]
            if !native && !lineHasContent {lineHasContent=part.contains{$0 != 13 && $0 != 10}}
            // Two consecutive CRs already form a complete SSE event.
            pendingCR = !native && end==remaining.endIndex && part.last==13 && (part.count>1 || buffer.last != 13)
            let lineEnd=end != nil && !pendingCR
            let complete=lineEnd && (native || !lineHasContent)
            if lineEnd {lineHasContent=false}
            if overflow || buffer.count+part.count>eventLimit {
                if protectErrors {
                    failed=true;streamEnded=true
                    output.append(streamError)
                    buffer.removeAll()
                    return output
                }
                output.append(buffer);output.append(part)
                buffer.removeAll();overflow = !complete
            }else{
                buffer.append(part)
                if complete {
                    output.append(consumeFrame())
                    buffer.removeAll(keepingCapacity:true)
                    if streamEnded {break}
                }
            }
            remaining=remaining[part.endIndex...]
        }
        return output
    }

    private var streamError:Data {
        native ? Self.backendError+Data([10]):Data("data: ".utf8)+Self.backendError+Data([10,10])
    }

    // One and managed mistral.rs expose public IDs only in protocol metadata.
    private func relabeled(_ object:Object,_ id:String)->Data {
        var obj=object
        if obj["model"] != nil {obj["model"]=id}
        if var response=obj["response"] as? Object,response["model"] != nil {
            response["model"]=id
            obj["response"]=response
        }
        if !failed,let data=try? JSONSerialization.data(withJSONObject:obj,options:.withoutEscapingSlashes) {return data}
        return Self.backendError
    }

    private mutating func consumeFrame()->Data {
        var metadata=Data(),payload=Data()
        var event=""
        if native {
            guard !buffer.allSatisfy({$0==9 || $0==10 || $0==13 || $0==32}) else{return Data()}
            payload=buffer
        }else{
            // SSE ignores one initial UTF-8 BOM, including before an error event.
            if firstEvent {
                firstEvent=false
                if buffer.starts(with:Self.utf8BOM) {buffer.removeFirst(Self.utf8BOM.count)}
            }
            // Join data fields within one event. Preserve unmodified wire bytes for
            // named clients, and only safe event metadata when relabeling for One.
            var hasData=false
            for line in buffer.split(whereSeparator:{$0==10 || $0==13}) {
                if line.starts(with:"data:".utf8) || line.elementsEqual("data".utf8) {
                    hasData=true
                    if !payload.isEmpty {payload.append(10)}
                    payload.append(line.dropFirst(5))
                }else if line.elementsEqual("event".utf8) {
                    event=""
                    if publicID != nil {metadata.append(contentsOf:"event\n".utf8)}
                }else if publicID != nil || line.starts(with:"event:".utf8) {
                    let field=String(decoding:line,as:UTF8.self)
                    if field.hasPrefix("event:") {event=field.dropFirst(6).trimmingCharacters(in:.whitespaces)}
                    if publicID != nil,field.wholeMatch(of:#/(?:event|id|retry):[A-Za-z0-9_. \-]*/#) != nil {
                        metadata.append(contentsOf:field.utf8)
                        metadata.append(10)
                    }
                }
            }
            // Empty data still dispatches a failure. Metadata alone does not.
            if hasData && ReplyUsage.failureEvent(event) {
                failed=true;streamEnded=true
                guard protectErrors else{return buffer}
                return Data("event: \(event)\ndata: ".utf8)+Self.backendError+Data([10,10])
            }
            let first=payload.first{$0 != 32 && $0 != 9 && $0 != 13 && $0 != 10}
            if first==nil {
                if let start=buffer.first(where:{$0 != 32 && $0 != 9 && $0 != 13 && $0 != 10}),start==123 || start==91 {
                    failed=true;streamEnded=true
                    return streamError
                }
                return publicID==nil ? buffer:metadata+Data([10])
            }
            if first==91,String(decoding:payload,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)=="[DONE]" {
                streamEnded=true
                // A marker alone is not a generation. Responses has its own terminal events.
                if !responses {finished = finished || sawOutput || measured.result != nil}
                return publicID==nil ? buffer:metadata+Data("data: [DONE]\n\n".utf8)
            }
        }
        let value=Self.replyJSON(payload)
        guard let obj=value as? Object else{
            // Some local engines add valid non-object metadata between SSE events.
            if !protectErrors,value != nil {return buffer}
            failed=true;streamEnded=true
            return streamError
        }
        if native,!validRow(obj,bytes:buffer.count,limit:Self.deltaLimit) {
            failed=true;streamEnded=true
            return streamError
        }
        if consume(obj,event:event) {return Data()}
        if failed,shared || ReplyUsage.errorEnvelope(obj) || ReplyUsage.errorEnvelope(obj["response"] as? Object ?? [:]) {
            return streamError
        }
        if emptyLimit {
            emptyLimit=false
            return metadata+Data("data: ".utf8)+Self.outputLimitError+Data([10,10])
        }
        guard let publicID else{return buffer}
        if !native {metadata.append(contentsOf:"data: ".utf8)}
        metadata.append(relabeled(obj,publicID))
        metadata.append(10)
        if !native {metadata.append(10)}
        return metadata
    }

    private static func outputText(_ value:Any?)->Bool {
        (value as? String)?.contains(where:{!$0.isWhitespace})==true
    }
    private static func toolOutput(_ value:Any?)->Bool {
        guard let call=value as? Object else{return false}
        let detail=(call["function"] as? Object) ?? (call["custom"] as? Object) ?? call
        return outputText(call["id"]) || outputText(call["call_id"]) || outputText(detail["name"]) ||
            outputText(detail["arguments"]) || outputText(detail["input"])
    }
    // Check for a payload without fetching URLs or decoding a second copy of inline media.
    private static func mediaPayload(_ value:Any?)->Bool {
        guard let value=value as? String else{return false}
        let data=value.drop(while:{$0.isWhitespace})
        guard data.prefix(5).lowercased()=="data:" else{return !data.isEmpty}
        guard let comma=data.firstIndex(of:",") else{return false}
        return data[comma...].dropFirst().contains{!$0.isWhitespace}
    }
    private static func mediaOutput(_ part:Object,_ type:String)->Bool {
        let kind=type.wholeMatch(of:#/(?:output_)?(image|audio|video)(?:_url|_base64)?/#).map{String($0.1)}
        let audio=kind=="audio" ? part:part["audio"] as? Object
        if mediaPayload(audio?["data"]) || outputText(audio?["transcript"]) || outputText(audio?["id"]) {return true}
        guard let kind else{return false}
        let link=part[kind+"_url"],source=part["source"] as? Object
        return mediaPayload((link as? Object)?["url"] ?? link) || mediaPayload(part["url"]) ||
            mediaPayload(part[kind+"_base64"]) || mediaPayload(part["data"]) || mediaPayload(part["b64_json"]) ||
            mediaPayload(source?["data"]) || mediaPayload(source?["url"])
    }
    // An array of empty blocks or a tool index alone is not a usable answer.
    private static func outputPart(_ value:Any?,reasoning:Bool)->Bool {
        guard let part=value as? Object else{return outputText(value)}
        let kind=part["type"] as? String ?? ""
        if !reasoning,["reasoning","reasoning_text","thinking"].contains(kind) {return false}
        if outputText(part["text"]) || outputText(part["refusal"]) || mediaOutput(part,kind) || toolOutput(part["function_call"]) ||
            (part["tool_calls"] as? [Any])?.contains(where:toolOutput)==true {return true}
        if ["function_call","custom_tool_call","tool_call","tool_use"].contains(kind),toolOutput(part) {return true}
        return reasoning && (outputText(part["reasoning_content"]) || outputText(part["reasoning"]) || outputText(part["thinking"]))
    }
    private static func messageOutput(_ value:Any?,reasoning:Bool)->Bool {
        let content=(value as? Object)?["content"]
        return outputText(content) || outputPart(value,reasoning:reasoning) ||
            (content as? [Any])?.contains{outputPart($0,reasoning:reasoning)}==true
    }
    // Reasoning alone can be metered, but is not a visible answer at the output limit.
    private static func chatOutput(_ choice:Object,reasoning:Bool=false)->Bool {
        return outputText(choice["text"]) || messageOutput(choice["delta"],reasoning:reasoning)
            || messageOutput(choice["message"],reasoning:reasoning)
    }

    // Empty choices may be omitted or null. Preserve mixed events and unknown provider metadata.
    private static let metricFields:Set<String>=[
        "id","created","object","model","system_fingerprint","service_tier","usage","timings","stats",
        "eval_duration","prompt_eval_count","eval_count","prompt_eval_cached_count"
    ]
    private static func metricsOnly(_ obj:Object,event:String)->Bool {
        guard event.isEmpty || event=="message" || event=="usage" || event=="timings" else{return false}
        if let choices=obj["choices"],!(choices is NSNull),(choices as? [Any])?.isEmpty != true {return false}
        if let nested=obj["response"] {
            guard let response=nested as? Object,response.keys.allSatisfy(metricFields.contains) else{return false}
        }
        return obj.keys.allSatisfy{$0=="choices" || $0=="response" || metricFields.contains($0)}
    }

    private mutating func consume(_ obj:[String:Any],event:String="",now:TimeInterval=ProcessInfo.processInfo.systemUptime)->Bool {
        let response=obj["response"] as? [String:Any] ?? obj
        let status=response["status"] as? String ?? ""
        let type=obj["type"] as? String ?? ""
        if ReplyUsage.failed(obj) {failed=true}
        let choices=obj["choices"] as? [[String:Any]]
        if choices?.first?["finish_reason"] as? String=="stop" {normalStop=true}
        let completed=status=="completed" || type=="response.completed" || event=="response.completed"
        if responses,completed || !streaming || type=="response.created" || event=="response.created" {
            if let id=response["id"] {continuation=Self.responseKey(id)}
        }
        if responses,!failed {
            if ["response.output_item.added","response.output_item.done"].contains(where:{$0==type || $0==event}) {
                rememberItem(obj["item"] as? Object)
            }
            if let output=response["output"] as? [Object] {
                for item in output {
                    rememberItem(item)
                    if outputItems.count>=256 {break}
                }
            }
        }
        if acceptsContext,obj["done"] as? Bool==true,continuation==nil {continuation=Self.tokenKey(obj["context"])}
        if let choices {
            if choices.contains(where:{$0["finish_reason"] as? String=="content_filter"}) {incomplete=true}
            if !visible {visible=choices.contains{Self.chatOutput($0)}}
            if !sawOutput {sawOutput=visible || choices.contains{Self.chatOutput($0,reasoning:true)}}
        }
        if !sawOutput,responses {
            sawOutput=completed || Self.outputText(response["output_text"]) || Self.outputText(response["output"]) ||
                (response["output"] as? [Any])?.contains{Self.messageOutput($0,reasoning:true)}==true
        }
        if !sawOutput,chatChoices==nil,!responses {
            sawOutput=obj["done"] as? Bool==true || Self.outputText(obj["response"]) || Self.messageOutput(obj["message"],reasoning:true)
        }
        if checkChatLimit,let choices,let choice=choices.first {
            // A tool call, refusal or earlier visible delta can be the entire result.
            if choices.count != 1 || (choice["index"] as? Int ?? 0)>0 || visible {
                skipLimit=true
            }else if !failed,choice["finish_reason"] as? String=="length" {emptyLimit=true;incomplete=true}
        }
        let hasMetrics=measured.update(obj,now:now)
        let truncated=status=="incomplete" || type=="response.incomplete" || event=="response.incomplete"
        if truncated {
            incomplete=true
            continuation=nil
            outputItems.removeAll()
        }
        // Chat may send usage after finish_reason. Only [DONE] or EOF closes that stream.
        let chatStream=streaming && !native && !responses
        if chatStream {
            if Self.outputText(choices?.first?["finish_reason"]) {finished=true}
        }else if truncated {
            finished=measured.result != nil
        }else if responses && streaming {
            finished=completed
        }else if let done=obj["done"] as? Bool {
            // A successful preload is still a valid One response, but isn't a generation.
            finished=done && !["load","unload"].contains(obj["done_reason"] as? String ?? "")
        }else if !streaming {
            finished=status != "queued" && status != "in_progress"
        }
        if (native && obj["done"] as? Bool==true) || (responses && streaming && (completed || truncated)) || ((streaming || native) && failed) {
            streamEnded=true
        }
        return chatStream && hasMetrics && !failed && !includeUsage && Self.metricsOnly(obj,event:event)
    }

    private var needsRelabeling:Bool {
        // Native streams can already have emitted their last row before EOF.
        publicID != nil && (overflow || !native || !buffer.allSatisfy{$0==9 || $0==13 || $0==32})
    }

    mutating func finish()->(tail:Data,usage:UsageCount?) {
        var tail=Data()
        if streaming {
            if !buffer.isEmpty {tail=consumeFrame()}
            if !native && !finished && !streamEnded && !failed {
                // The HTTP headers are committed. End a truncated stream with an explicit error event.
                if !tail.isEmpty {tail.append(contentsOf:[10,10])}
                tail.append(streamError)
                failed=true
            }
        }else if holdingJSON || needsRelabeling {
            // Shared, unified and named documents follow the same validation path.
            if !overflow,let object=Self.replyJSON(buffer) as? Object,
               validRow(object,bytes:buffer.count,limit:Self.jsonLimit) {
                _=consume(object)
                if !failed {tail=publicID.map{relabeled(object,$0)} ?? buffer}
            }else{failed=true}
            if failed {tail=Self.backendError}
        }else if overflow {
            finished=true
        }else if let obj=Self.replyJSON(buffer) as? Object {
            _=consume(obj)
        }else if buffer.contains(10) {
            // A few engines label NDJSON as one JSON object. Recover usage only
            // from a complete stream, never estimate a speed from buffered lines.
            streaming=true
            var rest=buffer[...]
            while !rest.isEmpty {
                let end=rest.firstIndex(of:10) ?? rest.endIndex
                let line=rest[..<end]
                rest=rest[end...].dropFirst()
                if line.allSatisfy({$0==9 || $0==13 || $0==32}) {continue}
                guard let frame=Self.replyJSON(line) as? Object else{failed=true;break}
                _=consume(frame,now:0)
            }
        }
        buffer.removeAll()
        return (emptyLimit ? Self.outputLimitError:tail,usage)
    }
}

struct UsageRow: Codable, Equatable {
    let day:String, model:String, source:String
    var values:UsageCount
    var modelID:String?

    fileprivate var storageKey:String? {
        modelID.map{"usage.v2."+day+"."+source+"."+$0}
    }

    static func day(_ date:Date)->String {
        var calendar=Calendar(identifier:.gregorian)
        calendar.timeZone = .current
        let c=calendar.dateComponents([.year,.month,.day],from:date)
        return String(format:"%04d-%02d-%02d",c.year!,c.month!,c.day!)
    }
}

extension LocalModel {
    func readsOpenCode(in models:[LocalModel])->Bool {
        if separateService==true {return false}
        if backend == .external {return true}
        return backend == .ollama && !models.contains {
            $0.name==name && $0.id != id && ($0.backend == .ollama || $0.backend == .external)
        }
    }
}

struct UsageReport {
    var total=UsageCount(), local=UsageCount(), lan=UsageCount(), openCode=UsageCount()
    init(_ rows:[UsageRow],period:Int,selected:LocalModel?,models:[LocalModel],now:Date=Date()) {
        guard let selected else{return}
        let id=selected.usageID
        let external=selected.readsOpenCode(in:models)
        // Older local rows only have a name. Never charge them to two same-named models.
        let unique = !models.contains{$0.name==selected.name && $0.id != selected.id}
        let day=UsageRow.day(now)
        let prefix=day.prefix(period==0 ? 10:period==1 ? 7:0)
        for row in rows where row.day.hasPrefix(prefix) {
            if row.source=="opencode" {
                guard external,row.model==selected.name else{continue}
                openCode.add(row.values)
            } else if let modelID=row.modelID {
                guard modelID==id else{continue}
            } else if !unique || row.model != selected.name {continue}
            total.add(row.values)
            if row.source=="lan" {lan.add(row.values)} else {local.add(row.values)}
        }
    }
}

struct UsageSchedule:Equatable {
    let name:String?
    let visible:Bool
    var interval:Duration {visible ? .seconds(3):.seconds(60)}
}

extension LocalModel {
    // Usage follows a stable model ID. Routing must also follow the weights behind it.
    var routingKey:String {
        let kind=isVideo ? "video.":isImage ? "image.":"text."
        var fields=[usageID,String(size),imagePipeline ?? "",manifestDigest ?? ""]
        // A refresh can add labels to the same weights. Only use precision as a fallback.
        if manifestDigest?.isEmpty != false {
            let quant=notes.first{$0 != "DFlash2"} ?? (detectedTags ?? []).compactMap{Self.quantization($0,exact:true)}.sorted().joined(separator:",")
            fields.append(quant)
            fields.append(contentsOf:layerPrecisions ?? [])
        }
        let signature=fields.map{"\($0.utf8.count):"+$0}.joined()
        return "v2."+kind+Data(SHA256.hash(data:Data(signature.utf8))).base64EncodedString()
    }
}

// Both listeners read this on their own queues. Only the main actor writes samples.
final class RoutingPerformance:@unchecked Sendable {
    fileprivate static let prefix="usage.speed."
    private static let lifetime:TimeInterval=30*86400
    private struct Sample:Codable {
        let date:Date,rate:Double
        var current:Bool {
            let age = -date.timeIntervalSinceNow
            return age>=0 && age<=lifetime && rate.isFinite && rate>0 && rate<=100_000
        }
    }
    private let lock=NSLock()
    private var recent=[String:[Sample]]()
    fileprivate func restore(_ value:Any,key:String) {
        guard key.hasPrefix(Self.prefix+"v2."),let data=value as? Data,data.count<=2048,
              let samples=try? JSONDecoder().decode([Sample].self,from:data),samples.count<=9 else{return}
        let valid=samples.filter(\.current)
        if !valid.isEmpty {lock.withLock {recent[key]=valid}}
    }
    fileprivate func reset() {lock.withLock {recent.removeAll()}}

    fileprivate func record(_ count:UsageCount,model:LocalModel,now:Date,defaults:UserDefaults) {
        // A media worker may also return token counts. Compare finished outputs, never those tokens.
        guard count.calls==1,model.isImage ? count.images==1 && (count.imageSeconds ?? 0)>=0.02 :
                count.estimated != true && count.reported==1 && count.timedTokens==count.output &&
                count.timedTokens>=8 && count.seconds>=0.02 && (count.images ?? 0)==0,
              let rate=model.isImage ? count.pictureSpeed:count.speed else{return}
        let sample=Sample(date:now,rate:rate)
        guard sample.current else{return}
        let key=Self.prefix+model.routingKey
        let window=lock.withLock {
            let next=Array((recent[key] ?? []).suffix(8))+[sample]
            recent[key]=next
            return next
        }
        if let data=try? JSONEncoder().encode(window) {defaults.set(data,forKey:key)}
    }

    func speed(for model:LocalModel)->Double? {
        let key=Self.prefix+model.routingKey
        guard let window=lock.withLock({recent[key]}),window.count>=3 else{return nil}
        let rates=window.filter(\.current).map(\.rate).sorted()
        guard rates.count>=3 else{return nil}
        return (rates[(rates.count-1)/2]+rates[rates.count/2])/2
    }
}

@MainActor final class UsageBook:ObservableObject {
    private let defaults:UserDefaults
    nonisolated let performance=RoutingPerformance()
    // Keep usage.v1 read-only until reset. Each v2 entry holds one day, model and source.
    private var slots=[String:(index:Int,delta:UsageCount)]()
    private var damaged=Set<String>()
    private(set) var rows=[UsageRow]()
    @Published private(set) var failed=false
    @Published private(set) var external=OpenCodeUsage.Snapshot()
    @Published private(set) var refreshing=false
    private var reader:OpenCodeUsage?
    private var schedule=UsageSchedule(name:nil,visible:false)
    private var polling:Task<Void,Never>?
    private var dateChanges:AnyCancellable?

    init(_ defaults:UserDefaults,reader:OpenCodeUsage?=nil) {
        self.defaults=defaults
        // Freeze the legacy OpenCode import before the first metered request.
        let before=(defaults.object(forKey:"legacyBefore") as? NSNumber)?.int64Value ?? Int64(Date().timeIntervalSince1970*1000)
        defaults.set(before,forKey:"legacyBefore")
        self.reader=before>0 ? (reader ?? OpenCodeUsage(before:before)):nil
        let decoder=JSONDecoder()
        if let value=defaults.object(forKey:"usage.v1") {
            if let data=value as? Data,let baseline=try? decoder.decode([LegacyRow].self,from:data) {
                for entry in baseline {
                    guard let row=entry.row,row.values.valid else{failed=true;continue}
                    if let key=row.storageKey {slots[key]=(rows.count,UsageCount())}
                    rows.append(row)
                }
            }else{failed=true}
        }
        for (key,value) in defaults.dictionaryRepresentation() {
            if key.hasPrefix(RoutingPerformance.prefix) {performance.restore(value,key:key);continue}
            guard key.hasPrefix("usage.v2.") else{continue}
            guard let data=value as? Data,let row=try? decoder.decode(UsageRow.self,from:data),
                  let base=row.storageKey,key==base || key==base+".recovered",
                  row.values.valid,row.source=="chat" || row.source=="lan" else{
                damaged.insert(key)
                failed=true
                continue
            }
            merge(row,key:key)
        }
    }
    deinit {polling?.cancel()}

    private struct LegacyRow:Decodable {
        let row:UsageRow?
        init(from decoder:Decoder) {row=try? UsageRow(from:decoder)}
    }

    func refresh() {watch(schedule,manual:true)}

    func reset() {
        // A zero cutoff permanently retires the legacy import without touching the client's database.
        defaults.set(0,forKey:"legacyBefore")
        reader=nil
        defaults.removeObject(forKey:"usage.v1")
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("usage.v2.") || key.hasPrefix(RoutingPerformance.prefix) {
            defaults.removeObject(forKey:key)
        }
        performance.reset()
        slots.removeAll()
        damaged.removeAll()
        rows.removeAll()
        if failed {failed=false}
        external=OpenCodeUsage.Snapshot()
        watch(schedule)
    }

    func watch(_ plan:UsageSchedule,manual:Bool=false) {
        polling?.cancel()
        // The day can change without a request or an OpenCode import.
        if plan.visible != schedule.visible {
            dateChanges=nil
            if plan.visible {
                let center=NotificationCenter.default
                dateChanges=Publishers.Merge4(
                    center.publisher(for:.NSCalendarDayChanged),
                    center.publisher(for:.NSSystemClockDidChange),
                    center.publisher(for:.NSSystemTimeZoneDidChange),
                    NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.didWakeNotification)
                ).receive(on:DispatchQueue.main).sink { [weak self] _ in self?.objectWillChange.send() }
                objectWillChange.send()
            }
        }
        if plan.name != schedule.name && (external.unavailable || !external.rows.isEmpty) {
            external=OpenCodeUsage.Snapshot()
        }
        schedule=plan
        // Glimmer's own counters publish on each request. Only the legacy import needs a timer.
        guard let reader,let name=plan.name else{
            polling=nil
            if refreshing {refreshing=false}
            if manual {objectWillChange.send()}
            return
        }
        if refreshing != manual {refreshing=manual}
        polling=Task(priority:.utility) { [weak self,reader] in
            var force=manual
            var delay:Duration = plan.visible || force ? .zero : plan.interval
            while !Task.isCancelled {
                if delay > .zero {
                    do {try await Task.sleep(for:delay)} catch {return}
                }
                let result=await reader.load(name,force:force)
                guard !Task.isCancelled,let self else{return}
                if self.external != result {self.external=result}
                if force {self.refreshing=false;force=false}
                delay=result.unavailable ? .seconds(60):plan.interval
            }
        }
    }

    @discardableResult private func merge(_ row:UsageRow,key:String)->UsageCount {
        if var slot=slots[key] {
            rows[slot.index].values.add(row.values)
            slot.delta.add(row.values)
            slots[key]=slot
            return slot.delta
        }else{
            slots[key]=(rows.count,row.values)
            rows.append(row)
            return row.values
        }
    }

    func record(_ count:UsageCount,model:LocalModel,lan:Bool=false,now:Date=Date()) {
        var row=UsageRow(day:UsageRow.day(now),model:model.name,source:lan ? "lan":"chat",values:count,modelID:model.usageID)
        guard let base=row.storageKey,count.valid else{failed=true;return}
        // Leave unreadable data untouched. A separate delta keeps the rest of the day usable.
        let key=damaged.contains(base) ? base+".recovered":base
        // Notify once per request without making @Published copy the whole array on each mutation.
        objectWillChange.send()
        performance.record(count,model:model,now:now,defaults:defaults)
        row.values=merge(row,key:key)
        guard !damaged.contains(key) else{return}
        do {defaults.set(try JSONEncoder().encode(row),forKey:key)}
        catch {failed=true}
    }
}

// Only query numeric aggregates. Never merge OpenCode totals into persisted counters.
actor OpenCodeUsage {
    struct Snapshot:Equatable {
        var rows=[UsageRow]()
        var unavailable=false
    }
    private struct Stamp:Equatable {
        let file:UInt64, size:Int64, seconds:Int, nanoseconds:Int
        init?(_ path:String) {
            var info=stat()
            guard stat(path,&info)==0 else{return nil}
            file=info.st_ino; size=info.st_size
            seconds=info.st_mtimespec.tv_sec; nanoseconds=info.st_mtimespec.tv_nsec
        }
    }
    private let database:String
    private var cached:(name:String,files:[Stamp?],zone:TimeZone,rows:[UsageRow])?
    private let before:Int64
    init(path:String=OpenCodeUsage.path,before:Int64=Int64.max) {database=path;self.before=before}

    func load(_ name:String?,force:Bool=false)->Snapshot {
        var result=Snapshot()
        guard let name,!Task.isCancelled else{return result}
        // A commit can change only the WAL. Stamp before reading so writes during
        // a query are still picked up at the next check.
        let files=[Stamp(database),Stamp(database+"-wal")]
        let zone=TimeZone.current
        if !force,let cached,cached.name==name,cached.files==files,cached.zone==zone {
            result.rows=cached.rows
            return result
        }
        do {
            result.rows=try Self.read(name,path:database,before:before)
            cached=(name,files,zone,result.rows)
        } catch {
            if cached?.name==name {
                result.rows=cached?.rows ?? []
                cached?.files=[] // Retry even if a manual read failed with the same stamps.
            }
            result.unavailable=true
        }
        return result
    }

    enum Failure:Error {case unavailable}
    static var path:String {
        let env=ProcessInfo.processInfo.environment
        let root=env["XDG_DATA_HOME"] ?? FileManager.default.homeDirectoryForCurrentUser.path+"/.local/share"
        return env["OPENCODE_DB"] ?? root+"/opencode/opencode.db"
    }
    static func read(_ model:String,path:String=path,before:Int64=Int64.max) throws->[UsageRow] {
        guard !model.isEmpty,path.hasPrefix("/"),FileManager.default.fileExists(atPath:path) else{return []}
        var db:OpaquePointer?, stmt:OpaquePointer?
        defer {sqlite3_finalize(stmt);sqlite3_close(db)}
        guard sqlite3_open_v2(path,&db,SQLITE_OPEN_READONLY,nil)==SQLITE_OK else{throw Failure.unavailable}
        sqlite3_busy_timeout(db,250)
        sqlite3_progress_handler(db,10000,{_ in Task.isCancelled ? 1:0},nil)
        sqlite3_exec(db,"PRAGMA trusted_schema=OFF",nil,nil,nil)
        let sql="""
        WITH samples AS (
            SELECT date(time_created/1000,'unixepoch','localtime') day,
                json_extract(data,'$.tokens.input') prompt,json_extract(data,'$.tokens.output') generated,
                coalesce(json_extract(data,'$.tokens.cache.read'),0) cached,
                CASE WHEN json_type(data,'$.time.firstToken') IN ('integer','real')
                    AND json_type(data,'$.time.streamed') IN ('integer','real')
                    AND json_extract(data,'$.time.firstToken')>=0
                    THEN json_extract(data,'$.time.streamed')-json_extract(data,'$.time.firstToken') END ms
            FROM session_message
            WHERE type IN ('assistant','compaction') AND time_created<? AND json_valid(data)
              AND json_extract(data,'$.model.providerID')='ollama' AND json_extract(data,'$.model.id')=?
              AND json_type(data,'$.tokens.input')='integer' AND json_type(data,'$.tokens.output')='integer'
              AND coalesce(json_type(data,'$.tokens.cache.read'),'null') IN ('integer','null')
        )
        SELECT day,count(*) calls,sum(prompt) input,sum(generated) output,sum(cached) cache,
            sum(CASE WHEN generated>1 AND ms>=1 AND ms<86400000 THEN generated-1 ELSE 0 END) timedTokens,
            sum(CASE WHEN generated>1 AND ms>=1 AND ms<86400000 THEN ms ELSE 0 END) elapsed
        FROM samples
        WHERE prompt BETWEEN 0 AND 2147483647 AND generated BETWEEN 0 AND 2147483647
          AND cached BETWEEN 0 AND 2147483647 AND prompt+generated+cached>0
        GROUP BY day
        """
        guard sqlite3_prepare_v2(db,sql,-1,&stmt,nil)==SQLITE_OK else{throw Failure.unavailable}
        let copy=unsafeBitCast(-1,to:sqlite3_destructor_type.self)
        guard sqlite3_bind_int64(stmt,1,before)==SQLITE_OK,sqlite3_bind_text(stmt,2,model,-1,copy)==SQLITE_OK else{throw Failure.unavailable}
        var result=[UsageRow]()
        while true {
            let rc=sqlite3_step(stmt)
            if rc==SQLITE_DONE {return result}
            guard rc==SQLITE_ROW else{throw Failure.unavailable}
            guard let date=sqlite3_column_text(stmt,0) else{continue}
            let values=(1...5).map{Int(sqlite3_column_int64(stmt,Int32($0)))}
            let elapsed=sqlite3_column_double(stmt,6)
            guard elapsed>=0,elapsed<1e12,values.allSatisfy({$0>=0 && $0<1_000_000_000_000}) else{continue}
            let count=UsageCount(calls:values[0],reported:values[0],input:values[1],output:values[2],cache:values[3],timedTokens:values[4],seconds:elapsed/1000)
            result.append(UsageRow(day:String(cString:date),model:model,source:"opencode",values:count))
        }
    }
}
