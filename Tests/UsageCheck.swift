// cat macOS/Catalog.swift macOS/Strata.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
func checkTimingCounts() {
    let timing:Object=["prompt_n":1,"cache_n":6,"predicted_n":2,"predicted_ms":250.0]
    let reported=UsageCount.response(["timings":timing])
    precondition(reported==UsageCount(calls:1,reported:1,input:1,output:2,cache:6,timedTokens:2,seconds:0.25))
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
