// cat macOS/Catalog.swift macOS/Strata.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
func checkTimingCounts() {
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
func checkHistoricalUsage() throws {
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
}
do {try checkHistoricalUsage()} catch {print("历史用量读取失败",error);exit(1)}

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
    var extreme=UsageCount(calls:1,reported:1,input:Int.max,output:1)
    extreme.add(sample)
    precondition(extreme.total==Int.max && extreme.input==Int.max)
    print("Incremental usage, legacy totals, restarts, isolated damage and model separation OK")
}
try MainActor.assumeIsolated {try checkIncrementalUsage()}
