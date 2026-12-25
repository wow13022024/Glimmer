// cat macOS/Catalog.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
func checkTimingCounts() {
    let timing:Object=["prompt_n":1,"cache_n":6,"predicted_n":2,"predicted_ms":250.0]
    let reported=UsageCount.response(["timings":timing])
    precondition(reported==UsageCount(calls:1,reported:1,input:1,output:2,cache:6,timedTokens:2,seconds:0.25))
    let usage:Object=["prompt_tokens":10,"completion_tokens":3,"prompt_tokens_details":["cached_tokens":2]]
    let actual=UsageCount.response(["timings":timing,"usage":usage])
    precondition(actual?.input==8 && actual?.output==3 && actual?.cache==2)
    for bad:Object in [["prompt_n":true],["predicted_n":-1],["cache_n":9.5]] {
        precondition(UsageCount.response(["timings":timing.merging(bad){_,new in new}])==nil)
    }
}
checkTimingCounts()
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
