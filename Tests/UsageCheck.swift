// cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
import class AppKit.NSWorkspace
func checkMediaDetails() throws {
    let data=try Data(contentsOf:URL(fileURLWithPath:"Tests/media-usage.json"))
    for row in try JSONSerialization.jsonObject(with:data) as! [[Any]] {
        var meter=ReplyUsage()
        for frame in row[1] as! [Object] {meter.update(frame)}
        precondition(meter.result==UsageCount.response(["usage":row[2]]),row[0] as! String)
    }
}
try checkMediaDetails()

func checkTimingCounts() {
    let audio:Object=["output_tokens_details":["audio_tokens":40]]
    for time:Object in [["total_completion_time_sec":2],["avg_compl_tok_per_sec":20]] {
        for frames in [[audio,time],[time,audio],[audio.merging(time){_,new in new}]] {
            var meter=ReplyUsage()
            for frame in frames {meter.update(["usage":frame])}
            precondition(meter.result?.timedTokens==40 && meter.result?.speed==20)
            meter.update(["usage":["output_tokens_details":["audio_tokens":60]]])
            precondition(meter.result?.output==60 && meter.result?.speed==nil)
            meter.update(["usage":["output_tokens":70]])
            precondition(meter.result?.output==70 && meter.result?.speed==nil)
        }
    }
    let counts:Object=["prompt_tokens":32,"completion_tokens":10,"avg_tok_per_sec":14,"total_time_sec":3]
    precondition(UsageCount.response(["usage":counts])?.speed==nil)
    for timing:Object in [["avg_compl_tok_per_sec":20],["total_completion_time_sec":0.5,"avg_compl_tok_per_sec":19.999]] {
        precondition(UsageCount.response(["usage":counts.merging(timing){_,new in new}])?.speed==20)
        var split=ReplyUsage()
        split.update(["usage":timing])
        split.update(["usage":counts])
        precondition(split.result?.speed==20)
    }
    let timing:Object=["prompt_n":1,"cache_n":6,"predicted_n":2,"predicted_ms":250.0]
    let reported=UsageCount.response(["timings":timing])
    precondition(reported==UsageCount(calls:1,reported:1,input:1,output:2,cache:6,timedTokens:2,seconds:0.25))
    let ollama:Object=["prompt_eval_count":12,"eval_count":7],duration:Object=["eval_duration":350000000]
    for frames in [[ollama,duration],[duration,ollama],[duration,["timings":Object()],ollama]] {
        var meter=ReplyUsage()
        for frame in frames {meter.update(frame)}
        precondition(meter.result?.speed==20 && meter.result?.timedTokens==7)
    }
    let usage:Object=["prompt_tokens":10,"completion_tokens":3,"prompt_tokens_details":["cached_tokens":2]]
    let actual=UsageCount.response(["timings":timing,"usage":usage])
    precondition(actual?.input==8 && actual?.output==3 && actual?.cache==2 && actual?.speed==nil)
    for bad:Object in [["prompt_n":true],["predicted_n":-1],["cache_n":9.5]] {
        precondition(UsageCount.response(["timings":timing.merging(bad){_,new in new}])==nil)
    }
}
checkTimingCounts()
func checkPartialCounts() throws {
    let input=UsageCount.response(["usage":["input_tokens":12,"output_tokens":true,"input_tokens_details":["cached_tokens":3]] as Object])!
    precondition(input.input==9 && input.cache==3 && input.missingOutput==1 && input.speed==nil)
    let output=UsageCount.response(["response":["usage":["prompt_tokens":-1,"output_tokens":8,"total_tokens":20]]])!
    precondition(output.missingInput==1 && output.output==8 && output.unassigned==12 && output.total==20)
    let only=UsageCount.response(["usage":["total_tokens":9]])!
    precondition(only.missingInput==1 && only.missingOutput==1 && only.total==9 && only.speed==nil)
    precondition(UsageCount.response(["usage":["total_tokens":0]])?.reported==1)
    for usage:Object in [[:],["total_tokens":true],["prompt_tokens":"7","completion_tokens":-1,"total_tokens":0.1]] {
        precondition(UsageCount.response(["usage":usage])==nil)
    }
    for frames in [[["input_tokens":12],["total_tokens":20],["output_tokens":8]],
                   [["input_tokens":13,"total_tokens":99],["input_tokens":12,"output_tokens":8]],
                   [["total_tokens":20],["completion_tokens":4],["completion_tokens":8],["prompt_tokens":12]]] {
        var meter=ReplyUsage()
        for usage in frames {meter.update(["usage":usage])}
        precondition(meter.result==UsageCount(calls:1,reported:1,input:12,output:8))
    }
    var mixed=UsageCount(calls:1,images:1,imageSeconds:5)
    for count in [input,output,only] {mixed.add(count)}
    let stored=try JSONDecoder().decode(UsageCount.self,from:JSONEncoder().encode(mixed))
    precondition(!stored.pictureOnly && stored.total==41 && stored.calls==4 && stored.reported==3)
    precondition(stored.missingInput==2 && stored.missingOutput==2 && stored.speed==nil)
}
try checkPartialCounts()
func checkSplitCacheHits() {
    let counts:Object=["usage":["prompt_tokens":12,"completion_tokens":8]]
    func detail(_ hits:Any)->Object {["choices":[],"usage":["prompt_tokens_details":["cached_tokens":hits]]]}
    func result(_ frames:[Object])->UsageCount? {
        var meter=ReplyUsage()
        for frame in frames {precondition(meter.update(frame))}
        return meter.result
    }
    let hits=detail(10),expected=UsageCount(calls:1,reported:1,input:2,output:8,cache:10)
    precondition(result([hits])==nil)
    let partial:Object=["usage":["completion_tokens":8,"total_tokens":20]]
    precondition(result([hits,partial])==UsageCount.response(partial))
    let split:Object=["completion_tokens":8,"total_tokens":20,"prompt_cache_hit_tokens":10,"prompt_cache_miss_tokens":2]
    precondition(result([["usage":split],["usage":split]])==expected)
    precondition(result([["response":["usage":split]]])==expected)
    let mismatch:Object=["completion_tokens":8,"prompt_cache_hit_tokens":10,"prompt_cache_miss_tokens":2,
                         "prompt_tokens_details":["cached_tokens":0]]
    precondition(result([["usage":mismatch]])==UsageCount.response(["usage":["completion_tokens":8]]))
    let hit:Object=["usage":["prompt_cache_hit_tokens":10]],miss:Object=["usage":["prompt_cache_miss_tokens":2]]
    let stale:Object=["timings":["prompt_n":16,"cache_n":4,"predicted_n":8]]
    let output:Object=["usage":["completion_tokens":8]]
    for frames in [[hit,miss,stale,output],[stale,output,miss,hit],[output,hit,miss,stale]] {
        precondition(result(frames)==expected)
    }
    // A cache pair must match the same prompt regardless of event boundaries.
    let pairFields=["prompt_cache_hit_tokens":10,"prompt_cache_miss_tokens":2]
    let pair:Object=["usage":pairFields]
    for prompt in [12,15] {
        let fields=["prompt_tokens":prompt,"completion_tokens":8]
        let input:Object=["usage":fields]
        let want=prompt==12 ? expected:UsageCount.response(input)
        let sequences:[[Object]]=[
            [hit,miss,input],[miss,hit,input],[hit,input,miss],[miss,input,hit],
            [input,hit,miss],[input,miss,hit],[input,pair],[pair,input],[["usage":fields.merging(pairFields){_,new in new}]],
            [["usage":fields,"response":pair]],[["usage":pairFields,"response":input]]
        ]
        for frames in sequences {precondition(result(frames)==want)}
        for frames in [[input,detail(0),pair],[pair,detail(0),input],[detail(0),input,hit,miss]] {
            precondition(result(frames)==UsageCount.response(input))
        }
    }
    precondition(result([counts,pair,["usage":["prompt_tokens":15]],hit])==UsageCount(calls:1,reported:1,input:5,output:8,cache:10))
    for frames in [[hit,miss],[miss,hit,hit],[["usage":["prompt_cache_hit_tokens":10,"prompt_cache_miss_tokens":2]]]] {
        let input=UsageCount(calls:1,reported:1,input:2,cache:10,missingOutput:1)
        precondition(result(frames)==input)
        var withTotal=input
        withTotal.unassigned=8
        precondition(result(frames+[["usage":["total_tokens":20]]])==withTotal)
    }
    precondition(result([hit,miss,["usage":["total_tokens":5]]])?.missingInput==1)
    precondition(result([miss])==nil && result([hit,["usage":["prompt_cache_miss_tokens":2147483647]]])==nil)
    for frames in [[hit,miss,partial],[partial,miss,hit],[miss,partial,hit,miss,hit]] {
        precondition(result(frames)==expected)
    }
    precondition(result([hit,miss,["usage":["prompt_cache_hit_tokens":9]],partial])==UsageCount.response(partial))
    precondition(result([partial,hit,miss,["usage":["prompt_cache_miss_tokens":1]]])==UsageCount.response(partial))
    for invalid:Any in [3,-1,true,2.5,"2",2147483647] {
        var bad=split
        bad["prompt_cache_miss_tokens"]=invalid
        precondition(result([["usage":bad]])==UsageCount.response(partial))
    }
    let nested:Object=["usage":["input_tokens":12,"output_tokens":8]]
    precondition(result([["usage":["prompt_cache_hit_tokens":10,"prompt_cache_miss_tokens":2],"response":nested]])==expected)
    precondition(result([["usage":["total_tokens":20],"response":["usage":["output_tokens":8]]]])==UsageCount.response(partial))
    precondition(result([["usage":split,"response":["usage":split]]])==expected)
    for frame:Object in [hits,["response":["usage":["input_tokens_details":["cached_tokens":10]]]],
                         ["usage":["prompt_cache_hit_tokens":10]],["response":["usage":["prompt_cache_hit_tokens":10]]],
                         ["prompt_eval_cached_count":10]] {
        for frames in [[frame,counts],[counts,frame],[frame,partial,counts,frame,counts]] {
            precondition(result(frames)==expected)
        }
    }
    let timing:Object=["timings":["prompt_n":2,"cache_n":10,"predicted_n":8]]
    precondition(result([hit,miss,timing])==expected)
    for frames in [[detail(0),timing],[timing,detail(0)],[detail(0),timing,counts],[counts,hits,timing,detail(0)]] {
        precondition(result(frames)==UsageCount.response(counts))
    }
    let changed:Object=["usage":["prompt_tokens":15,"completion_tokens":8]]
    let both:Object=["prompt_tokens":12,"completion_tokens":8,"prompt_cache_hit_tokens":10,"prompt_tokens_details":["cached_tokens":0]]
    precondition(result([["usage":both]])==UsageCount.response(counts))
    precondition(result([counts,["usage":["prompt_cache_hit_tokens":13]]])==UsageCount.response(counts))
    precondition(result([counts,hits,changed])==UsageCount.response(changed))
    precondition(result([counts,hits,["usage":["completion_tokens":9]]])?.cache==10)
    for invalid:Any in [13,-1,true,3.5,"4"] {
        var meter=ReplyUsage()
        precondition(meter.update(detail(invalid)))
        meter.update(counts)
        precondition(meter.result==UsageCount.response(counts))
        meter.update(hits)
        meter.update(detail(invalid))
        precondition(meter.result==expected)
    }
    for include in [true,false] {
        var stream=ReplyMeter(streaming:true,includeUsage:include)
        let event=Data("data: {\"choices\":[],\"usage\":{\"prompt_tokens_details\":{\"cached_tokens\":10}}}\n\n".utf8)
        precondition(String(decoding:stream.receive(event),as:UTF8.self).contains("cached_tokens")==include)
        _=stream.receive(Data("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":8}}\n\ndata: [DONE]\n\n".utf8))
        precondition(stream.finish().usage==expected)
    }
}
checkSplitCacheHits()
do {
    let partial:Object=["usage":["completion_tokens":5]],final:Object=["usage":["completion_tokens":10]]
    let old:Object=["timings":["predicted_ms":200]],latest:Object=["timings":["predicted_ms":500]]
    for frames in [[partial,old],[old,partial],[partial.merging(old){_,new in new}]] {
        var meter=ReplyUsage()
        for frame in frames {meter.update(frame)}
        precondition(meter.result?.seconds==0.2)
        meter.update(final)
        precondition(meter.result?.timedTokens==0)
        meter.update(latest)
        meter.update(final)
        meter.update(["usage":["completion_tokens":10],"timings":["predicted_ms":86400000]])
        precondition(meter.result?.timedTokens==10 && meter.result?.seconds==0.5)
    }
    for obj:Object in [["status":"cancelled","response":["status":"completed"]],
                       ["status":"completed","response":["status":"failed"]],
                       ["done_reason":"error","choices":[["finish_reason":"stop"]]],
                       ["choices":[["finish_reason":"stop"],["finish_reason":"error"]]]] {
        precondition(ReplyUsage.failed(obj))
        var meter=ReplyMeter()
        _=meter.receive(try JSONSerialization.data(withJSONObject:obj))
        precondition(meter.finish().usage==nil)
    }
    precondition(!ReplyUsage.failed(["error":NSNull(),"choices":[["finish_reason":"stop"],["finish_reason":"length"]]]))
}
func checkReplyUsage() throws {
    let counts:Object=["usage":["prompt_tokens":30,"completion_tokens":15,"prompt_tokens_details":["cached_tokens":18]]]
    let times:Object=["timings":["prompt_n":14,"cache_n":16,"predicted_n":15,"predicted_ms":250]]
    let exact=UsageCount(calls:1,reported:1,input:12,output:15,cache:18,timedTokens:15,seconds:0.25)
    let sequences:[[Object]]=[
        [times,counts],[counts,times],[times,counts,counts],
        [["timings":["predicted_n":15,"predicted_ms":250]],counts],
        [["timings":["predicted_n":15,"predicted_per_second":60]],counts],
        [["timings":["predicted_ms":250]],counts],[counts,["stats":["tokens_per_second":60]]]
    ]
    for frames in sequences {
        var meter=ReplyUsage()
        for frame in frames {meter.update(frame)}
        precondition(meter.result==exact)
    }
    let totals:Object=["usage":["prompt_tokens":30,"completion_tokens":15]]
    let split=UsageCount(calls:1,reported:1,input:14,output:15,cache:16,timedTokens:15,seconds:0.25)
    precondition(UsageCount.response(totals.merging(times){_,new in new})==split)
    let stale:Object=["timings":["predicted_n":2,"predicted_ms":25]]
    for frames in [[times,totals],[totals,times],[totals,times,totals,stale]] {
        var meter=ReplyUsage()
        for frame in frames {meter.update(frame)}
        precondition(meter.result==split)
    }
    for usage:Object in [["prompt_tokens":31,"completion_tokens":15],["prompt_tokens":30,"completion_tokens":16],
                         ["prompt_tokens":30,"completion_tokens":15,"prompt_tokens_details":["cached_tokens":0]]] {
        for frames in [[times,["usage":usage]],[["usage":usage],times]] {
            var meter=ReplyUsage()
            for frame in frames {meter.update(frame)}
            precondition(meter.result?.cache==0)
        }
    }
    for invalid:Object in [["predicted_ms":true],["predicted_ms":250,"predicted_n":16],
                           ["predicted_ms":250,"predicted_n":false],["predicted_per_second":-1]] {
        var meter=ReplyUsage()
        meter.update(["timings":invalid])
        meter.update(counts)
        precondition(meter.result?.speed==nil && meter.result?.total==45)
    }
    precondition(UsageCount.response(["timings":["prompt_n":7,"predicted_n":1,"predicted_ms":0.001,"predicted_per_second":0]])?.speed==nil)
    var meter=ReplyUsage()
    meter.update(["choices":[["delta":["role":"assistant"]]]],now:0)
    meter.update(["choices":[["delta":["reasoning_content":"thinking"]]]],now:2)
    meter.update(["choices":[["delta":["content":"ok"]]]],now:2.25)
    meter.update(counts,now:5)
    let estimate=try JSONDecoder().decode(UsageCount.self,from:JSONEncoder().encode(meter.result))
    precondition(estimate.estimated==true && estimate.speed==56 && estimate.output==15)
    for delta:Object in [["content":"ok"],["function_call":["arguments":"{}"]],["refusal":"拒绝"],
                          ["content":[NSNull(),["type":"output_text","text":"正文"]] as [Any]],
                          ["content":[["type":"refusal","refusal":"拒绝"]]],
                          ["tool_calls":[["id":"a"],["function":["arguments":"{}"]]] as [Object]]] {
        var multiple=ReplyUsage()
        let empty:Object=["tool_calls":[["id":"x"]],"content":[NSNull(),["type":"text","text":""]] as [Any]]
        multiple.update(["choices":[["delta":empty]]],now:0)
        for t in [2.0,2.25] {multiple.update(["choices":[["delta":[:]],["delta":delta]] as [Object]],now:t)}
        multiple.update(counts,now:5)
        precondition(multiple.result==estimate)
    }
    var total=exact
    total.add(estimate)
    precondition(total.estimated==true && total.calls==2 && total.speed==58)
    meter.update(times,now:6)
    precondition(meter.result==exact)
    for type in ["response.output_text.delta","response.refusal.delta"] {
        var responses=ReplyUsage()
        for t in [2.0,2.25] {responses.update(["type":type,"delta":"x"],now:t)}
        responses.update(counts,now:5)
        precondition(responses.result==estimate)
    }
    var burst=ReplyUsage()
    for t in [2.0,2.001] {burst.update(["type":"response.output_text.delta","delta":"x"],now:t)}
    burst.update(counts,now:4)
    precondition(burst.result?.speed==nil)
}
try checkReplyUsage()
func checkBufferedNDJSON() {
    let first="{\"choices\":[{\"delta\":{\"content\":\"part\"}}]}\r\n"
    let stop="{\"choices\":[{\"finish_reason\":\"stop\"}]}\n"
    let usage="{\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":2}}"
    for (text,complete) in [(first+stop+usage,true),(first+usage,false),(first+stop+"broken",false)] {
        var meter=ReplyMeter()
        // Mimic a server declaring application/json. Relay bytes must be unchanged.
        for byte in text.utf8 {precondition(meter.receive(Data([byte]))==Data([byte]))}
        let result=meter.finish()
        precondition(result.tail.isEmpty)
        precondition(result.usage==(complete ? UsageCount(calls:1,reported:1,input:7,output:2):nil))
    }
}
checkBufferedNDJSON()
func checkOllamaJSON() {
    let partial="{\"done\":false,\"message\":{\"content\":\"片段\"}}"
    let final="{\"done\":true,\"prompt_eval_count\":4,\"eval_count\":2}"
    let expected=UsageCount(calls:1,reported:1,input:4,output:2)
    for text in [partial,partial+"\r\n",partial+"\n"+partial+"\n"] {
        var meter=ReplyMeter()
        meter.native=true
        _=meter.receive(Data(text.utf8))
        precondition(meter.terminalUsage==nil && meter.finish().usage==nil)
    }
    for text in [final+"\n","\n"+partial+"\r\n"+final+"\n"] {
        var meter=ReplyMeter()
        meter.native=true
        for byte in text.utf8 {precondition(meter.receive(Data([byte]))==Data([byte]))}
        // A local client may close as soon as it sees done, before HTTP EOF.
        precondition(meter.terminalUsage==expected)
        let result=meter.finish()
        precondition(result.tail.isEmpty && result.usage==expected)
    }
    var pretty=ReplyMeter()
    pretty.native=true
    let data=Data("{\n  \"done\":true,\n  \"prompt_eval_count\":4,\"eval_count\":2\n}\n".utf8)
    precondition(pretty.receive(data)==data && pretty.finish().usage==expected)
}
checkOllamaJSON()
func checkPrivateID() throws {
    let partial=#"{"model":"engine","message":{"content":"engine"},"done":false}"#
    let final=#"{"model":"engine","done":true,"prompt_eval_count":4,"eval_count":2}"#
    for streaming in [false,true] {
        for suffix in ["","\n"] {
            var native=ReplyMeter(),wire=Data()
            native.native=true
            native.streaming=streaming
            native.publicID="Glimmer One"
            for byte in (partial+"\r\n"+final+suffix).utf8 {wire+=native.receive(Data([byte]))}
            if !suffix.isEmpty {precondition(native.terminalUsage?.total==6 && !wire.isEmpty)}
            let result=native.finish()
            let rows=try (wire+result.tail).split(separator:10).map{try JSONSerialization.jsonObject(with:Data($0)) as! Object}
            precondition(rows.count==2 && rows.allSatisfy{$0["model"] as? String=="Glimmer One"})
            precondition((rows[0]["message"] as? Object)?["content"] as? String=="engine" && result.usage?.total==6)
        }
    }
    let json=#"{"model":"/private/user/model","response":{"model":"/private/user/model","status":"completed","usage":{"input_tokens":2,"output_tokens":3}},"text":"保留 /private/user/model"}"#
    for streaming in [true,false] {
        var meter=ReplyMeter()
        meter.publicID="Glimmer One"
        meter.streaming=streaming
        var wire=Data()
        let text=streaming ? "data: "+json+"\r\n\r\ndata: [DONE]\n\n":json
        for byte in text.utf8 {wire+=meter.receive(Data([byte]))}
        let result=meter.finish()
        wire+=result.tail
        precondition(result.usage?.total==5)
        if streaming {
            precondition(String(decoding:wire,as:UTF8.self).contains("data: [DONE]"))
            wire=Data(wire.dropFirst(6).prefix(while:{$0 != 10}))
        }
        let data=try JSONSerialization.jsonObject(with:wire) as! Object
        precondition(data["model"] as? String=="Glimmer One" && (data["response"] as? Object)?["model"] as? String=="Glimmer One")
        precondition(data["text"] as? String=="保留 /private/user/model")
        for body in [#"{"error":{"message":"/private/user/model"}}"#,"/private/user/model",json+String(repeating:" ",count:streaming ? 262145:4194305)] {
            var bad=ReplyMeter()
            bad.publicID="test"
            bad.streaming=streaming
            let bytes=bad.receive(Data((streaming ? "data: "+body+"\n\ndata: [DONE]\n\n":body).utf8))
            let result=bad.finish()
            precondition(result.usage==nil && !String(decoding:bytes+result.tail,as:UTF8.self).contains("/private/user/model"))
        }
    }
}
try checkPrivateID()
func checkReplyEvents() throws {
    let bytes=try Data(contentsOf:URL(fileURLWithPath:"Tests/reply-events.json"))
    let cases=try JSONSerialization.jsonObject(with:bytes) as! [String:[Object]]
    for item in cases["success"]! {precondition(!ReplyUsage.failed(item))}
    for item in cases["failure"]! {precondition(ReplyUsage.failed(item))}
    // Some chat engines add native or Responses fields before their final timing/error event.
    for marker in [#""status":"completed""#,#""status":"incomplete""#,#""done":true"#] {
        var meter=ReplyMeter(streaming:true)
        let first="data: {\(marker),\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":10}}\n\n"
        _=meter.receive(Data(first.utf8))
        precondition(!meter.streamEnded && meter.terminalUsage==nil,"premature accounting \(marker)")
        var rejected=meter
        _=rejected.receive(Data("data: {\"status_code\":503}\n\ndata: [DONE]\n\n".utf8))
        precondition(rejected.terminalUsage==nil && rejected.finish().usage==nil)
        let timing=Data("data: {\"choices\":[],\"usage\":{\"total_completion_time_sec\":0.5}}\n\n".utf8)
        precondition(meter.receive(timing).isEmpty)
        _=meter.receive(Data("data: [DONE]\n\n".utf8))
        precondition(meter.terminalUsage?.total==22 && meter.terminalUsage?.seconds==0.5)
    }
    let revisions=cases["timingRevisions"]!
    for order in [[0,1],[0,1,2],[0,2,1],[0,1,0,2],[0,1,2,1],[1,0,2],[0,1,3,2]] {
        var meter=ReplyUsage()
        for index in order {meter.update(revisions[index])}
        let expected=order.contains(2) ? UsageCount(calls:1,reported:1,input:12,output:10,cache:10,timedTokens:10,seconds:0.5):
            UsageCount(calls:1,reported:1,output:5,timedTokens:5,seconds:0.2,missingInput:1)
        precondition(meter.result==expected,"timing revisions \(order)")
    }
    for item in cases["usageStreams"]! {
        let frames=item["frames"] as! [Object],responses=item["responses"] as! Bool
        let expected=try JSONDecoder().decode(UsageCount.self,from:JSONSerialization.data(withJSONObject:item["expected"]!))
        let alternate=responses ? [frames.last!]:[frames[1],frames[0]]+frames.dropFirst(2)
        var orders=[frames,alternate]
        if item["cumulative"] as? Bool==true {orders += [Array(frames.reversed()),frames+frames]}
        for order in orders {
            var meter=ReplyMeter(streaming:true,includeUsage:true,responses:responses)
            for frame in order {
                let payload=try JSONSerialization.data(withJSONObject:frame)
                let bytes=Data("data: ".utf8)+payload+Data("\n\n".utf8)
                for byte in bytes {_=meter.receive(Data([byte]))}
            }
            _=meter.receive(Data("data: [DONE]\n\n".utf8))
            precondition(meter.streamEnded && meter.finish().usage==expected,"usage stream \(order)")
        }
    }
    let wrapper:Object=["prompt_tokens":15,"completion_tokens":5,"total_tokens":20,"prompt_cache_hit_tokens":9,"total_completion_time_sec":0.1]
    let nested:Object=["usage":["input_tokens":22,"output_tokens":10]]
    precondition(UsageCount.response(["usage":wrapper,"response":nested])==UsageCount.response(nested))
    precondition(UsageCount.response(["usage":wrapper,"response":["usage":["output_tokens":10]]]) ==
                 UsageCount(calls:1,reported:1,input:6,output:10,cache:9))
    for item in cases["documents"]! {
        let body=item["body"] as! Object
        let json=try JSONSerialization.data(withJSONObject:body)
        let input=item["bom"] as? Bool==true ? ReplyMeter.utf8BOM+json:json
        for mode in ["local","shared","one"] {
            var meter=ReplyMeter()
            meter.chatChoices=1
            meter.shared=mode=="shared"
            if mode=="one" {meter.publicID="Glimmer One"}
            var wire=Data()
            for byte in input {wire.append(meter.receive(Data([byte])))}
            let result=meter.finish()
            let output=try JSONSerialization.jsonObject(with:wire+result.tail) as! NSDictionary
            precondition(output.isEqual(to:body))
            precondition((result.usage != nil)==(item["count"] as! Bool),"\(mode) \(body)")
            if let usage=body["usage"] as? Object,let tokens=usage["prompt_tokens"] as? Int {
                precondition(result.usage?.input==tokens && result.usage?.output==usage["completion_tokens"] as? Int)
            }
        }
    }
    for item in cases["structured"]! {
        let message=item["message"] as! Object,counts=item["usage"] as? Object
        let usage=counts ?? [:]
        let visible=item["visible"] as! Bool
        for stream in [false,true] {
            var meter=ReplyMeter(streaming:stream,publicID:"Glimmer One",shared:true)
            meter.chatChoices=1
            let frames:[Object]=stream ? [["choices":[["delta":message]]],["choices":[["delta":Object(),"finish_reason":"length"]]],["choices":[],"usage":usage]] :
                [["choices":[["message":message,"finish_reason":"length"]],"usage":usage]]
            let payload=try frames.map{String(decoding:try JSONSerialization.data(withJSONObject:$0),as:UTF8.self)}
            let input=stream ? payload.map{"data: "+$0+"\n\n"}.joined()+"data: [DONE]\n\n":payload[0]
            let wire=meter.receive(Data(input.utf8))
            let result=meter.finish()
            precondition(String(decoding:wire+result.tail,as:UTF8.self).contains("empty_output_limit") != visible,"\(item)")
            precondition((result.usage != nil)==(item["count"] as! Bool),"\(item)")
            if let output=counts?["completion_tokens"] as? Int {precondition(result.usage?.output==output)}
        }
    }
    for item in cases["textRoutes"]! {
        var meter=ReplyMeter(responses:item["route"] as? String=="responses")
        let data=try JSONSerialization.data(withJSONObject:item["body"]!)
        let wire=meter.receive(data)
        let result=meter.finish()
        precondition(wire+result.tail==data && (result.usage != nil)==(item["count"] as! Bool),"\(item)")
    }
    for item in cases["chatDeltas"]! {
        let events:[Object]=[["choices":[["delta":item["delta"]!]]],
            ["choices":[["delta":Object(),"finish_reason":"stop"]]],["choices":[],"usage":item["usage"] ?? NSNull()]]
        let frames=try events.map { "data: "+String(decoding:try JSONSerialization.data(withJSONObject:$0),as:UTF8.self)+"\n\n" }
        for one in [false,true] {
            var meter=ReplyMeter(streaming:true)
            meter.chatChoices=1
            if one {meter.publicID="Glimmer One"}
            _=meter.receive(Data((frames.joined()+"data: [DONE]\n\n").utf8))
            precondition((meter.terminalUsage != nil)==(item["count"] as! Bool),"\(item)")
        }
    }
    for item in cases["streams"]! {
        let eol=item["separator"] as! String,event=item["event"] as! String
        let prefix="data: {\"choices\":[{\"delta\":{\"content\":\"正文\"}}],\"usage\":{\"completion_tokens\":8}}"+eol+eol
        let input=prefix+event+"data: [DONE]"+eol+eol
        for mode in ["local","shared","one","shared-one"] {
            let direct=mode=="local"
            let success=(item["success"] as! Bool) || (direct && item["localTokens"] != nil)
            var meter=ReplyMeter(streaming:true,includeUsage:direct)
            meter.shared=mode.hasPrefix("shared")
            if mode.hasSuffix("one") {meter.publicID="Glimmer One"}
            var wire=Data()
            for byte in input.utf8 {wire.append(meter.receive(Data([byte])))}
            let output=String(decoding:wire,as:UTF8.self)
            precondition(meter.streamEnded && output.contains("正文") && output.contains("[DONE]")==success)
            if mode=="local" {precondition(output==(success ? input:prefix+event))}
            else {precondition(output.contains("本机模型服务不可用") != success)}
            let counted=item["localTokens"] as? Int ?? 8
            precondition(meter.finish().usage?.total==(success ? counted:nil))
        }
    }
    for item in cases["events"]! {
        let responses=item["responses"] as! Bool,success=item["success"] as! Bool
        let prefix=responses ? "event: response.completed\r\ndata: {\"response\":{":"data: {"
        let suffix=responses ? "}}\r\n\r\n":",\"choices\":[{\"finish_reason\":\"stop\"}]}\r\n\r\n"
        let start=prefix+"\"error\":false,\"model\":\"private-path\",\"usage\":{\"input_tokens\":100,\"output_tokens\":50000},\"text\":\""
        let size=item["bytes"] as! Int
        let count=size-start.utf8.count-suffix.utf8.count-1
        let text=String(repeating:"文",count:count/3)+String(repeating:"a",count:count%3)
        let input=Data((start+text+"\""+suffix+"data: [DONE]\n\n").utf8)
        var meter=ReplyMeter(streaming:true,responses:responses,publicID:"Glimmer One")
        var wire=Data()
        // Split UTF-8 characters and the CRLF terminator across reads.
        for offset in stride(from:0,to:size-1,by:4093) {
            wire.append(meter.receive(input[offset..<(size-1)].prefix(4093)))
        }
        precondition(!meter.streamEnded && wire.isEmpty)
        wire.append(meter.receive(input[(size-1)...]))
        precondition(meter.receive(Data("data: [DONE]\n\n".utf8)).isEmpty)
        let reply=String(decoding:wire,as:UTF8.self)
        precondition(meter.streamEnded && !reply.contains("private-path"))
        precondition(reply.contains("本机模型服务不可用") == !success)
        if success {precondition(reply.contains("Glimmer One") && reply.contains(text))}
        precondition(meter.finish().usage?.total==(success ? 50100:nil))
    }
}
try checkReplyEvents()
for one in [false,true] {
    var meter=ReplyMeter(streaming:true)
    meter.shared=true
    if one {meter.publicID="Glimmer One"}
    let first="\u{feff}data: {\"choices\":[{\"delta\":{\"content\":\"开头\"}}],\"usage\":{\"completion_tokens\":2}}\n\ndata: [DONE]\n\n"
    let failure="\u{feff}event: error\ndata: {\"message\":\"private-path\"}\n\n"
    var wire=Data()
    for byte in (one ? first:failure).utf8 {wire+=meter.receive(Data([byte]))}
    let result=String(decoding:wire,as:UTF8.self)
    precondition(meter.streamEnded && !result.contains("private-path") && result.contains(one ? "开头":"event: error"))
    precondition(meter.finish().usage?.total==(one ? 2:nil))
}
for one in [false,true] {
    var meter=ReplyMeter(streaming:true)
    if one {meter.publicID="Glimmer One"}
    let text="data: {\"choices\":[{\"delta\":{\"content\":\"part\"}}],\"usage\":{\"completion_tokens\":8}}\n\n" +
        "event: error\r\ndata: {\"message\":\"private-path\"}\r\n\r\ndata: [DONE]\n\n"
    var wire=Data()
    for byte in text.utf8 {wire+=meter.receive(Data([byte]))}
    precondition(meter.streamEnded && meter.finish().usage==nil)
    if one {precondition(!String(decoding:wire,as:UTF8.self).contains("private-path"))}
}
for stream in [true,false] {
    for one in [false,true] {
        var meter=ReplyMeter(streaming:stream,native:true)
        if one {meter.publicID="Glimmer One"}
        let error=Data("{\"error\":\"private-path\",\"eval_count\":8}\n".utf8)
        let wire=String(decoding:meter.receive(error),as:UTF8.self)
        precondition(meter.streamEnded && wire.contains("error") && (one != wire.contains("private-path")))
        precondition(meter.terminalUsage==nil && meter.finish().usage==nil)
    }
}
for kind in ["completed","incomplete","failed","cancelled"] {
    var meter=ReplyMeter(streaming:true,responses:true)
    let event=Data("event: response.\(kind)\r\ndata: {\"response\":{\"usage\":{\"input_tokens\":7,\"output_tokens\":2}}}\r\n\r\n".utf8)
    precondition(meter.receive(event)==event && meter.streamEnded)
    precondition(meter.terminalUsage?.total==(["completed","incomplete"].contains(kind) ? 9:nil))
}
for outer in ["{}", #"{"total_tokens":20}"#, #"{"completion_tokens":true}"#] {
    var meter=ReplyMeter(streaming:true,responses:true)
    let event=Data("""
        event: response.completed
        data: {"usage":\(outer),"response":{"usage":{"input_tokens":12,"output_tokens":8,"input_tokens_details":{"cached_tokens":10}}}}


        """.utf8)
    precondition(meter.receive(event)==event)
    precondition(meter.terminalUsage==UsageCount(calls:1,reported:1,input:2,output:8,cache:10))
}
// Hold only bounded chat replies. Never lose a prefix or charge the event twice.
for stream in [false,true] {
    for one in [false,true] {
        var meter=ReplyMeter(streaming:stream)
        meter.chatChoices=1
        if one {meter.publicID="Glimmer One"}
        let json=#"{"choices":[{"message":{"content":"","reasoning_content":"hidden"},"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":8}}"#
        let wire=stream ? "data: "+json+"\n\ndata: [DONE]\n\n":json
        var output=Data()
        for byte in wire.utf8 {output.append(meter.receive(Data([byte])))}
        let result=meter.finish()
        let text=String(decoding:output+result.tail,as:UTF8.self)
        precondition(text.contains("empty_output_limit") && !text.contains("hidden"))
        precondition(result.usage==UsageCount(calls:1,reported:1,input:3,output:8))
    }
}
do {
    var meter=ReplyMeter()
    meter.chatChoices=1
    let prefix=Data(repeating:32,count:2*1024*1024)
    let tail=Data(#"{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}"#.utf8)
    precondition(meter.receive(prefix).isEmpty)
    let sent=meter.receive(tail.prefix(16))+meter.receive(tail.dropFirst(16))
    let result=meter.finish()
    precondition(sent==prefix+tail && result.tail.isEmpty && result.usage?.output==1)
}
for stream in [false,true] {
    for reason in ["load","unload","stop"] {
        var meter=ReplyMeter()
        meter.native=stream
        meter.streaming=stream
        let bytes=Data("{\"done\":true,\"done_reason\":\"\(reason)\"}\n".utf8)
        precondition(meter.receive(bytes)==bytes)
        if stream {precondition(meter.terminalUsage?.calls == (reason=="stop" ? 1:nil))}
        precondition(meter.finish().usage?.calls == (reason=="stop" ? 1:nil))
        var one=ReplyMeter()
        one.publicID="Glimmer One"
        one.native=true
        one.streaming=stream
        let wire=one.receive(bytes),result=one.finish()
        let event=try JSONSerialization.jsonObject(with:wire+result.tail) as! Object
        precondition(event["done_reason"] as? String==reason && result.usage?.calls == (reason=="stop" ? 1:nil))
    }
}
@MainActor func checkHistoricalUsage() async throws {
    let path=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
    var db:OpaquePointer?
    defer {sqlite3_close(db);try? FileManager.default.removeItem(atPath:path)}
    precondition(sqlite3_open(path,&db)==SQLITE_OK)
    precondition(sqlite3_exec(db,"CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)",nil,nil,nil)==SQLITE_OK)
    let cutoff:Int64=1767441600000
    func add(_ tokens:String,at time:Int64?=nil) {
        let data=#"{"model":{"id":"local","providerID":"ollama"},"tokens":\#(tokens),"time":{"firstToken":100,"streamed":300.25}}"#
        precondition(sqlite3_exec(db,"INSERT INTO session_message VALUES ('assistant',\(time ?? cutoff-1),'\(data)')",nil,nil,nil)==SQLITE_OK)
    }
    add(#"{"input":10,"output":3,"cache":{"read":4}}"#)
    add(#"{"input":2,"output":1}"#)
    for time in [#""firstToken":"bad","streamed":5"#,#""firstToken":0,"streamed":true"#,
                 #""firstToken":-1,"streamed":3"#,#""firstToken":0,"streamed":86400000"#] {
        let data=#"{"model":{"id":"local","providerID":"ollama"},"tokens":{"input":1,"output":2},"time":{\#(time)}}"#
        precondition(sqlite3_exec(db,"INSERT INTO session_message VALUES ('assistant',\(cutoff-1),'\(data)')",nil,nil,nil)==SQLITE_OK)
    }
    add(#"{"input":20,"output":30}"#,at:cutoff)
    add(#"{"input":-1,"output":3}"#)
    add(#"{"input":3,"output":-1}"#)
    for read in ["-1","2147483648",#""4""#,"true"] {
        add(#"{"input":1,"output":1,"cache":{"read":\#(read)}}"#)
    }
    add("{broken")
    let rows=try OpenCodeUsage.read("local",path:path,before:cutoff)
    precondition(rows.map(\.values)==[UsageCount(calls:6,reported:6,input:16,output:12,cache:4,timedTokens:2,seconds:0.20025)])

    let domain="local.mooebing.glimmer.usage-import."+UUID().uuidString
    let prefs=UserDefaults(suiteName:domain)!
    defer {prefs.removePersistentDomain(forName:domain)}
    let reader=OpenCodeUsage(path:path,before:cutoff)
    func refresh(_ book:UsageBook) async throws {
        book.watch(UsageSchedule(name:"local",visible:true),manual:true)
        for _ in 0..<200 where book.refreshing {try await Task.sleep(for:.milliseconds(10))}
        precondition(!book.refreshing && !book.external.unavailable)
    }
    let book=UsageBook(prefs,reader:reader)
    try await refresh(book)
    precondition(book.external.rows==rows)
    book.refresh()
    book.reset()
    precondition(!book.refreshing && book.external.rows.isEmpty)
    try await refresh(book)
    let reopened=UsageBook(prefs,reader:reader)
    try await refresh(reopened)
    precondition(book.external.rows.isEmpty && reopened.external.rows.isEmpty)
    let unchanged=try OpenCodeUsage.read("local",path:path,before:cutoff)
    precondition(unchanged==rows)
}
do {try await checkHistoricalUsage()} catch {print("历史用量读取失败",error);exit(1)}

@MainActor func checkIncrementalUsage() throws {
    let domain="local.mooebing.glimmer.usage-test."+UUID().uuidString
    let prefs=UserDefaults(suiteName:domain)!
    defer {prefs.removePersistentDomain(forName:domain)}
    let a=LocalModel(backend:.gguf,name:"local",path:"/a/model")
    let b=LocalModel(backend:.gguf,name:"local",path:"/b/model")
    let day=Date(timeIntervalSince1970:1767441600),later=day.addingTimeInterval(86400)
    let sample=UsageCount(calls:1,reported:1,input:12,output:2,cache:4,timedTokens:1,seconds:0.25,estimated:true)
    let old=UsageRow(day:UsageRow.day(day),model:a.name,source:"chat",values:sample,modelID:a.usageID)
    let legacy=UsageRow(day:old.day,model:a.name,source:"chat",values:sample)
    let baseline=try JSONEncoder().encode([old,legacy])
    prefs.set(baseline,forKey:"usage.v1")
    let book=UsageBook(prefs)
    var notifications=0
    let subscription=book.objectWillChange.sink{notifications+=1}
    func records()->[String:Data] {
        prefs.dictionaryRepresentation().filter{$0.key.hasPrefix("usage.v2.")}.compactMapValues{$0 as? Data}
    }
    book.record(sample,model:a,now:day)
    let first=records()
    precondition(first.count==1 && prefs.data(forKey:"usage.v1")==baseline)
    book.record(sample,model:b,now:day)
    book.record(sample,model:a,lan:true,now:day)
    book.record(sample,model:a,now:later)
    let all=records()
    let key=first.keys.first!
    subscription.cancel()
    precondition(notifications==4 && all.count==4 && all[key]==first[key])
    let restored=UsageBook(prefs)
    restored.record(sample,model:a,now:day)
    precondition(records().filter{all[$0.key] != $0.value}.map(\.key)==[key])
    let reopened=UsageBook(prefs)
    precondition(!reopened.failed && reopened.rows.count==5 && prefs.data(forKey:"usage.v1")==baseline)
    let today=UsageReport(reopened.rows,period:0,selected:a,models:[a,b],now:day)
    precondition(today.local.calls==3 && today.lan.calls==1 && today.total.total==sample.total*4)
    precondition(today.total.estimated==true && today.total.speed==4)
    precondition(UsageReport(reopened.rows,period:2,selected:a,models:[a,b]).total.calls==5)
    precondition(UsageReport(reopened.rows,period:2,selected:b,models:[a,b]).total.calls==1)
    precondition(UsageReport(reopened.rows,period:2,selected:a,models:[a]).total.calls==6)
    let linked=LocalModel(backend:.external,name:"renamed",diskUsageID:a.usageID)
    let linkedReport=UsageReport(reopened.rows,period:2,selected:linked,models:[linked])
    precondition(linkedReport.local.calls==4 && linkedReport.lan.calls==1)
    let bad=Data("broken".utf8)
    prefs.set(bad,forKey:key)
    let damaged=UsageBook(prefs)
    precondition(damaged.failed)
    damaged.record(sample,model:a,now:day)
    damaged.record(sample,model:b,now:day)
    precondition(prefs.data(forKey:key)==bad)
    precondition(UsageReport(damaged.rows,period:0,selected:a,models:[a,b],now:day).local.calls==2)
    let recovered=UsageBook(prefs)
    recovered.record(sample,model:a,now:day)
    precondition(prefs.data(forKey:key)==bad)
    precondition(UsageReport(UsageBook(prefs).rows,period:0,selected:a,models:[a,b],now:day).local.calls==3)
    prefs.set(bad,forKey:"usage.v1")
    let partial=UsageBook(prefs)
    precondition(partial.failed && prefs.data(forKey:"usage.v1")==bad)
    precondition(UsageReport(partial.rows,period:2,selected:b,models:[a,b]).total.calls==2)
    precondition(UsageReport(partial.rows,period:0,selected:a,models:[a,b],now:day).local.calls==2)
    var invalid=legacy
    invalid.values.input = -1
    prefs.set(try JSONEncoder().encode([old,invalid]),forKey:"usage.v1")
    let mixed=UsageBook(prefs)
    precondition(mixed.failed && UsageReport(mixed.rows,period:0,selected:a,models:[a],now:day).local.calls==3)
    let valid=try JSONSerialization.jsonObject(with:JSONEncoder().encode(old))
    let malformed=try JSONSerialization.data(withJSONObject:[["day":old.day],valid,NSNull()])
    prefs.set(malformed,forKey:"usage.v1")
    let isolated=UsageBook(prefs)
    precondition(isolated.failed && isolated.rows.count==mixed.rows.count && prefs.data(forKey:"usage.v1")==malformed)
    precondition(UsageReport(isolated.rows,period:0,selected:a,models:[a],now:day).local.calls==3)
    prefs.set("keep",forKey:a.contextKey)
    isolated.record(UsageCount(calls:1,images:1,imageSeconds:3),model:LocalModel(backend:.image,name:"picture"))
    isolated.reset()
    precondition(!isolated.failed && isolated.rows.isEmpty && records().isEmpty)
    precondition(prefs.object(forKey:"usage.v1")==nil && prefs.string(forKey:a.contextKey)=="keep")
    precondition(UsageBook(prefs).rows.isEmpty)
    isolated.record(sample,model:a,now:day)
    isolated.record(sample,model:a,now:day)
    let fresh=UsageBook(prefs)
    precondition(!fresh.failed && records().count==1 && records()[key] != nil)
    precondition(fresh.rows.count==1 && fresh.rows[0].values.calls==2 && fresh.rows[0].values.total==2*sample.total)
    var extreme=UsageCount(calls:1,reported:1,input:Int.max,output:1)
    extreme.add(sample)
    precondition(extreme.total==Int.max && extreme.input==Int.max)
    print("Incremental usage, legacy totals, reset, restarts, isolated damage and model separation OK")
}
try checkIncrementalUsage()

@MainActor func checkRoutingPerformance() async {
    let domain="local.mooebing.glimmer.performance."+UUID().uuidString
    let prefs=UserDefaults(suiteName:domain)!
    defer {prefs.removePersistentDomain(forName:domain)}
    let book=UsageBook(prefs),a=LocalModel(backend:.gguf,name:"same",path:"/a")
    let b=LocalModel(backend:.gguf,name:"same",path:"/b")
    func timed(_ n:Int,_ seconds:Double=1)->UsageCount {
        UsageCount(calls:1,reported:1,output:n,timedTokens:n,seconds:seconds)
    }
    for _ in 0..<3 {book.record(timed(100),model:a,now:Date().addingTimeInterval(-31*86400))}
    for sample in [UsageCount(calls:1),timed(1),timed(31,0),timed(50,0.001),timed(20),timed(40)] {
        book.record(sample,model:a)
    }
    precondition(book.performance.speed(for:a)==nil)
    book.record(timed(1000),model:a,lan:true)
    let speed=await Task.detached {book.performance.speed(for:a)}.value
    precondition(speed==40 && book.performance.speed(for:b)==nil)
    precondition(book.performance.speed(for:LocalModel(backend:.external,name:"live",diskUsageID:a.usageID))==40)
    let reopened=UsageBook(prefs)
    precondition(reopened.performance.speed(for:a)==40)
    for i in 10...18 {reopened.record(timed(i),model:a)}
    precondition(reopened.performance.speed(for:a)==14)
    let picture=LocalModel(backend:.image,name:"same",diskUsageID:b.usageID)
    var video=picture
    video.imagePipeline="ltx-mlx"
    var result=timed(100)
    result.images=1;result.imageSeconds=4;result.estimated=true
    for _ in 0..<3 {reopened.record(result,model:picture,lan:true)}
    precondition(reopened.performance.speed(for:picture)==0.25)
    precondition(reopened.performance.speed(for:video)==nil && reopened.performance.speed(for:b)==nil)
    for _ in 0..<3 {reopened.record(UsageCount(calls:1,images:1,imageSeconds:8),model:video)}
    precondition(reopened.performance.speed(for:video)==0.125)
    reopened.reset()
    precondition(reopened.performance.speed(for:a)==nil && UsageBook(prefs).performance.speed(for:video)==nil)
    print("Local/LAN rolling speed, background read, stale or noisy timing, media, restart and reset OK")
}
await checkRoutingPerformance()

@MainActor func checkReplacedWeights() throws {
    let domain="local.mooebing.glimmer.weights."+UUID().uuidString
    let prefs=UserDefaults(suiteName:domain)!
    defer {prefs.removePersistentDomain(forName:domain)}
    let book=UsageBook(prefs)
    let disk=LocalModel(backend:.ollama,name:"local",size:100,manifestDigest:"first")
    let live=LocalModel(backend:.external,name:"local",size:100,diskUsageID:disk.usageID,manifestDigest:"first")
    var next=live
    next.manifestDigest="next"
    let file=LocalModel(backend:.gguf,name:"file",notes:["Q4_K_M"],size:20)
    let timed=UsageCount.response(["eval_count":90,"eval_duration":1e9])!
    for _ in 0..<3 {
        book.record(timed,model:disk)
        book.record(timed,model:file)
    }
    precondition(book.performance.speed(for:live)==90 && book.performance.speed(for:next)==nil)
    var labeled=live
    labeled.notes=["Q8_0"]
    precondition(book.performance.speed(for:labeled)==90)
    labeled=file
    labeled.detectedTags=["gguf","abliterated"]
    precondition(book.performance.speed(for:labeled)==90)
    labeled.notes=[]
    labeled.detectedTags=["gguf","q4_k_m"]
    precondition(book.performance.speed(for:labeled)==90)
    var changed=file
    changed.size=30
    precondition(book.performance.speed(for:changed)==nil)
    changed=file
    changed.notes=["Q8_0"]
    precondition(book.performance.speed(for:changed)==nil)
    var meter=ReplyUsage()
    meter.update(["response":"a"],now:1)
    meter.update(["response":"b","eval_count":100],now:1.03)
    let burst=meter.result!
    precondition(burst.estimated==true)
    let estimate=UsageCount.response(["usage":["estimated":true,"output_tokens":20,"total_completion_time_sec":0.04] as Object])!
    precondition(estimate.estimated==true)
    for _ in 0..<3 {
        book.record(burst,model:next,lan:true)
        book.record(estimate,model:next)
    }
    let stale=["date":Date().timeIntervalSinceReferenceDate,"rate":3300]
    prefs.set(try JSONEncoder().encode(Array(repeating:stale,count:3)),forKey:"usage.speed.text."+disk.usageID)
    let reopened=UsageBook(prefs)
    precondition(reopened.performance.speed(for:live)==90 && reopened.performance.speed(for:next)==nil)
    precondition(reopened.performance.speed(for:LocalModel(backend:.ollama,name:"local"))==nil)
    let total=UsageReport(reopened.rows,period:2,selected:next,models:[next,file]).total
    precondition(total.calls==9 && total.output==630 && total.timedTokens==627)
    for _ in 0..<3 {reopened.record(UsageCount.response(["eval_count":20,"eval_duration":1e9])!,model:next,lan:true)}
    precondition(reopened.performance.speed(for:next)==20 && reopened.performance.speed(for:live)==90)
    print("Routing separates revisions, excludes estimated bursts and preserves accumulated usage OK")
}
try checkReplacedWeights()

@MainActor func checkUsageRollover() async {
    let domain="local.mooebing.glimmer.usage-day."+UUID().uuidString
    let prefs=UserDefaults(suiteName:domain)!
    defer {prefs.removePersistentDomain(forName:domain)}
    let book=UsageBook(prefs)
    let model=LocalModel(backend:.gguf,name:"local")
    let visible=UsageSchedule(name:nil,visible:true)
    let calendar=Calendar(identifier:.gregorian)
    let midnight=calendar.date(from:DateComponents(year:2027,month:1,day:1))!
    var now=midnight.addingTimeInterval(-1)
    book.record(UsageCount(calls:1),model:model,now:now)
    book.watch(visible)
    func totals()->[Int] {
        [0,1,2].map{UsageReport(book.rows,period:$0,selected:model,models:[model],now:now).total.calls}
    }
    var shown=totals(),updates=0
    let subscription=book.objectWillChange.sink{shown=totals();updates+=1}
    defer {subscription.cancel()}
    func notify(_ name:Notification.Name,_ center:NotificationCenter = .default) async {
        center.post(name:name,object:nil)
        await withCheckedContinuation { done in DispatchQueue.main.async {done.resume()} }
    }
    precondition(shown==[1,1,1])
    now=midnight
    await notify(.NSCalendarDayChanged)
    precondition(shown==[0,0,1],"跨年后应立即刷新今日和本月，保留累计")
    now=midnight.addingTimeInterval(-86401)
    await notify(.NSSystemClockDidChange)
    precondition(shown==[0,1,1])
    now=midnight.addingTimeInterval(-1)
    await notify(.NSSystemTimeZoneDidChange)
    precondition(shown==[1,1,1])
    now=midnight
    await notify(NSWorkspace.didWakeNotification,NSWorkspace.shared.notificationCenter)
    precondition(shown==[0,0,1])
    book.watch(UsageSchedule(name:nil,visible:false))
    now=midnight.addingTimeInterval(-1)
    await notify(.NSCalendarDayChanged)
    precondition(shown==[0,0,1])
    book.watch(visible)
    precondition(shown==[1,1,1] && !book.refreshing)
    book.reset()
    let noImport=UsageSchedule(name:"local",visible:true)
    book.watch(noImport)
    book.watch(noImport)
    let before=updates
    await notify(.NSCalendarDayChanged)
    precondition(updates==before+1 && shown==[0,0,0] && !book.refreshing)
    book.watch(UsageSchedule(name:"local",visible:false))
    await notify(.NSCalendarDayChanged)
    await notify(NSWorkspace.didWakeNotification,NSWorkspace.shared.notificationCenter)
    precondition(updates==before+1)
    print("Usage day/month rollover, clock, time zone, wake and reshow without polling OK")
}
await checkUsageRollover()
