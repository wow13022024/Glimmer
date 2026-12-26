// cat macOS/Catalog.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
func checkTimingCounts() {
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
    var total=exact
    total.add(estimate)
    precondition(total.estimated==true && total.calls==2 && total.speed==58)
    meter.update(times,now:6)
    precondition(meter.result==exact)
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
for stream in [false,true] {
    for reason in ["load","unload","stop"] {
        var meter=ReplyMeter()
        meter.native=stream
        meter.streaming=stream
        let bytes=Data("{\"done\":true,\"done_reason\":\"\(reason)\"}\n".utf8)
        precondition(meter.receive(bytes)==bytes)
        if stream {precondition(meter.terminalUsage?.calls == (reason=="stop" ? 1:nil))}
        precondition(meter.finish().usage?.calls == (reason=="stop" ? 1:nil))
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
    add(#"{"input":20,"output":30}"#,at:cutoff)
    add(#"{"input":-1,"output":3}"#)
    add(#"{"input":3,"output":-1}"#)
    for read in ["-1","2147483648",#""4""#,"true"] {
        add(#"{"input":1,"output":1,"cache":{"read":\#(read)}}"#)
    }
    add("{broken")
    let rows=try OpenCodeUsage.read("local",path:path,before:cutoff)
    precondition(rows.map(\.values)==[UsageCount(calls:2,reported:2,input:12,output:4,cache:4,timedTokens:2,seconds:0.20025)])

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
