import Foundation
import Combine
import SQLite3
@main struct Services {
    @MainActor static func checkUsageRefresh(_ path:String,defaults:UserDefaults) async throws {
        var db:OpaquePointer?
        precondition(sqlite3_open(path,&db)==SQLITE_OK)
        defer {sqlite3_close(db)}
        func sql(_ text:String) {precondition(sqlite3_exec(db,text,nil,nil,nil)==SQLITE_OK)}
        // Open the journal on the writer before Glimmer connects read-only.
        sql("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; SELECT count(*) FROM session_message")
        let visible=UsageSchedule(name:"local",visible:true)
        let hidden=UsageSchedule(name:"local",visible:false)
        precondition(visible.interval == .seconds(3) && hidden.interval == .seconds(60))
        let book=UsageBook(defaults,reader:OpenCodeUsage(path:path))
        @MainActor func wait(_ calls:Int,failed:Bool=false) async throws {
            for _ in 0..<120 {
                if !book.refreshing && book.external.unavailable==failed &&
                   book.external.rows.reduce(0,{$0+$1.values.calls})==calls {return}
                try await Task.sleep(for:.milliseconds(50))
            }
            let actual=book.external.rows.reduce(0){$0+$1.values.calls}
            throw Issue("Expected \(calls) calls (error \(failed)), got \(actual) (error \(book.external.unavailable))")
        }
        book.watch(visible)
        try await wait(2)
        let insert="INSERT INTO session_message SELECT * FROM session_message WHERE type='assistant' LIMIT 1"
        sql(insert)
        try await wait(3)
        book.watch(hidden)
        sql(insert)
        try await Task.sleep(for:.milliseconds(3200))
        precondition(book.external.rows.first?.values.calls==3)
        book.watch(visible)
        try await wait(4)
        sql("ALTER TABLE session_message RENAME TO paused")
        book.refresh()
        try await wait(4,failed:true)
        sql("ALTER TABLE paused RENAME TO session_message")
        book.refresh()
        try await wait(4)
        book.watch(UsageSchedule(name:"elsewhere",visible:true))
        try await wait(1)
        precondition(book.external.rows.first?.model=="elsewhere" && book.rows.isEmpty)
        book.watch(UsageSchedule(name:nil,visible:false))
        print("Usage refresh, idle, resume, WAL, read failure, retry and model switch OK")
    }

    static func checkCatalog(in root:URL)throws {
        let dir=root.appendingPathComponent("manifests/registry.ollama.ai/library/local")
        try fm.createDirectory(at:dir,withIntermediateDirectories:true)
        let digest=String(repeating:"a",count:64)
        let blobs=root.appendingPathComponent("blobs")
        try fm.createDirectory(at:blobs,withIntermediateDirectories:true)
        try Data(#"{"max_position_embeddings":4096,"text_config":{"max_position_embeddings":1048576}}"#.utf8).write(to:blobs.appendingPathComponent("sha256-"+digest))
        for tag in ["a","b"] {
            let manifest:Object=["config":["size":409],"layers":[["name":"draft/config.json","size":10],
                ["name":"config.json","digest":"sha256:"+digest,"size":990]]]
            try JSONSerialization.data(withJSONObject:manifest).write(to:dir.appendingPathComponent(tag))
        }
        let disk=Catalog.files([root.path],defaults:false)
        let api:Object=["models":[["name":"local:a","size":Int64(1409)],["name":"local:b","size":Int64(1500)],
                                   ["name":"local:a","size":Int64(1409)],["name":"hosted:latest","size":Int64(1000),"remote_model":"hosted"]]]
        let lm:Object=["key":"studio","type":"llm","quantization":["name":"q4_k_m"],
                       "capabilities":["vision":true,"trained_for_tool_use":true,"reasoning":["options":["on","off"]]]]
        precondition(Catalog.features(["capabilities":["tools","completion","thinking","vision","tools","audio"]]) == ["文本","视觉","工具","思考","音频"])
        precondition(Catalog.features(["capabilities":["vision":false,"trained_for_tool_use":false]])==nil)
        let merged=Catalog.merge(disk,api,["models":[lm,lm]])
        precondition(merged.filter{$0.name=="local:a"}.map{$0.backend} == [.external])
        precondition(merged.first{$0.name=="local:a"}?.usageID==disk.first{$0.name=="local:a"}?.usageID)
        precondition(merged.first{$0.name=="local:a"}?.contexts==[8,16,32,64,128,256,512,1024])
        precondition(Catalog.contextLimit(["max_position_embeddings":true])==nil)
        precondition(Catalog.contextLimit(["max_position_embeddings":Int.max])==nil)
        precondition(Catalog.contextLimit(["max_position_embeddings":123.5])==nil)
        precondition(merged.filter{$0.name=="local:b"}.map{$0.size}.sorted() == [1409,1500])
        precondition(merged.first{$0.backend == .studio}?.badges == ["LM Studio","Q4_K_M"])
        precondition(merged.first{$0.backend == .studio}?.capabilities == ["文本","视觉","工具","思考"])
        precondition(merged.count==4 && Set(merged.map{$0.id}).count==4)
        print("Ollama catalog sizes, distinct copies and service deduplication OK")
    }
    @MainActor static func main()async throws {
        let m=Model()
        m.base=URL(fileURLWithPath:ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"]!)
        m.folders=[CommandLine.arguments[1]]
        let signals=URL(fileURLWithPath:CommandLine.arguments[2])
        try checkCatalog(in:signals)
        let external=try OpenCodeUsage.read("local",path:signals.appendingPathComponent("test.db").path)
        let local=LocalModel(backend:.ollama,name:"local",path:"/a")
        let other=LocalModel(backend:.ollama,name:"local",path:"/b")
        let live=LocalModel(backend:.external,name:"local")
        let direct=UsageReport(external,period:2,selected:local,models:[local])
        precondition(direct.openCode.calls==2 && direct.local.total==90 && direct.total.speed==20)
        let copies=[local,other,live]
        let sameName=external+[
            UsageRow(day:"2026-01-01",model:"local",source:"chat",values:UsageCount(calls:3),modelID:local.usageID),
            UsageRow(day:"2026-01-01",model:"local",source:"lan",values:UsageCount(calls:7),modelID:other.usageID),
            UsageRow(day:"2026-01-01",model:"local",source:"chat",values:UsageCount(calls:1))]
        precondition((copies+[local]).map{UsageReport(sameName,period:2,selected:$0,models:copies).total.calls} == [3,7,2,3])
        precondition(UsageReport(sameName,period:2,selected:local,models:[local]).total.calls==6)
        precondition(UsageReport(sameName,period:2,selected:nil,models:copies).total.calls==0)
        precondition(m.usage.rows.isEmpty)
        try await checkUsageRefresh(signals.appendingPathComponent("test.db").path,defaults:m.preferences)
        var fixture=LocalModel(backend:.studio,name:"exact",maxContext:98000)
        m.preferences.set(98000.0/1024,forKey:"ctx."+fixture.id)
        m.apply(fixture)
        precondition(m.contextTokens==98000 && fixture.contexts==[8,16,32,64,98000.0/1024])
        fixture.maxContext=4096
        m.apply(fixture)
        precondition(m.contextTokens==4096 && fixture.contexts==[4])
        fixture.maxContext=nil
        m.apply(fixture)
        precondition(fixture.contexts==[8,16,32,64] && m.context<=32)
        func wait(_ test:()->Bool) async throws {
            for _ in 0..<180 {
                if test(){return}
                if !m.error.isEmpty {throw Issue(m.error)}
                try await Task.sleep(nanoseconds:100_000_000)
            }
            throw Issue("timeout")
        }
        m.scan();try await wait{!m.scanning}
        let cached=Model(preferences:m.preferences)
        cached.restoreSelection()
        precondition(cached.hasCatalog && cached.models==m.models && cached.selected==m.selected && !cached.scanning)
        let empty=Model()
        empty.preferences.set(Data("[]".utf8),forKey:"modelCatalog")
        empty.restoreSelection()
        precondition(empty.hasCatalog && empty.models.isEmpty && !empty.scanning)
        let old=m.models.first{$0.backend == .external && $0.name=="qwen4:fixture"}!
        let lm=m.models.first{$0.backend == .studio && $0.name=="lm/fixture"}!
        let tiny=m.models.first{$0.backend == .gguf && $0.name=="Tiny"}!
        func cancelDuring(_ model:LocalModel,_ stage:String)async throws {
            m.select(model);m.start()
            try await wait{fm.fileExists(atPath:signals.appendingPathComponent(stage).path)}
            m.stop()
            try Data().write(to:signals.appendingPathComponent(stage+"-continue"))
            try await wait{m.phase == .off}
            precondition(m.error.isEmpty)
        }
        try await cancelDuring(LocalModel(backend:.external,name:"checking:fixture"),"checking")
        try await cancelDuring(lm,"loading")
        m.select(old)
        try await wait{m.selected?.maxContext==131072}
        precondition(m.selected?.contexts==[8,16,32,64,128])
        precondition(m.selected?.capabilities==["文本","视觉","工具","思考"])
        m.start();try await wait{m.phase == .ready}
        precondition(m.borrowed && m.actualContext==4096)
        m.draft="empty";m.send();try await wait{!m.generating}
        precondition(m.error=="未收到文本回复，请重试。" && m.draft=="empty" && m.turns.isEmpty)
        m.draft="bad";m.send();m.draft="new";try await wait{!m.generating}
        precondition(m.error=="服务繁忙" && m.draft=="new" && m.turns.isEmpty)
        m.draft="cancel";m.send();m.reply?.cancel();try await wait{!m.generating}
        precondition(m.error.isEmpty && m.turns.isEmpty)
        var updates=0
        let observation=m.$turns.sink{_ in updates+=1}
        m.draft="hello";m.send();try await wait{!m.generating}
        observation.cancel()
        precondition(m.error.isEmpty && m.turns.count==2 && m.turns.last == ["role":"assistant","content":String(repeating:"答",count:256)])
        print("256 streamed chunks, including final flush:",updates,"history notifications")
        m.draft="incomplete";m.send();try await wait{!m.generating}
        precondition(m.error=="模型回复中断，请重试。" && m.turns.last?["content"]=="partial")
        m.select(lm);try await wait{m.selected==lm && m.phase == .ready}
        precondition(!m.borrowed && m.chatName=="test-instance" && m.contextTokens==4096)
        m.draft="hello";m.send();try await wait{!m.generating}
        precondition(m.error.isEmpty && m.turns.last?["content"]=="test-ok")
        m.draft="finish";m.send();try await wait{!m.generating}
        precondition(m.error.isEmpty && m.turns.last?["content"]=="finished")
        let persisted=UsageBook(m.preferences)
        let reports=[old,lm,old].map{UsageReport(persisted.rows,period:2,selected:$0,models:m.models)}
        precondition(reports[0].total==UsageCount(calls:1,reported:1,input:30,output:20,cache:70,timedTokens:20,seconds:0.5))
        precondition(reports[1].total==UsageCount(calls:2,reported:1,input:10,output:5))
        precondition(reports[0].local.speed==40 && reports[1].local.speed==nil && reports[2].total==reports[0].total)
        let fixed=Date(timeIntervalSince1970:1767441600)
        let rows=[UsageRow(day:UsageRow.day(fixed),model:"a",source:"chat",values:UsageCount(calls:1)),
                  UsageRow(day:"2026-01-01",model:"a",source:"lan",values:UsageCount(calls:2)),
                  UsageRow(day:"2025-12-31",model:"a",source:"opencode",values:UsageCount(calls:4)),
                  UsageRow(day:UsageRow.day(fixed),model:"b",source:"chat",values:UsageCount(calls:8))]
        let a=LocalModel(backend:.ollama,name:"a")
        precondition([0,1,2].map{UsageReport(rows,period:$0,selected:a,models:[a],now:fixed).total.calls}==[1,3,7])
        print("Token split, cache, speed, incomplete responses, persistence and periods OK")
        m.select(tiny);try await wait{m.selected==tiny && m.phase == .ready}
        precondition(m.port != 11434)
        m.stop();try await wait{m.phase == .off}
        print("borrowed Ollama, Studio load/chat/unload and conflict port OK")
    }
}
