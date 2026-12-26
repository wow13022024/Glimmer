import Foundation
import Combine
import SQLite3

// Input here excludes cache hits. Both Ollama and OpenAI include them in prompt tokens.
struct UsageCount: Codable, Equatable {
    var calls=0, reported=0, input=0, output=0, cache=0
    var timedTokens=0, seconds=0.0
    var estimated:Bool?
    fileprivate var valid:Bool {
        calls>=reported && reported>=0 && input>=0 && output>=timedTokens && timedTokens>=0 &&
            cache>=0 && seconds>=0 && seconds.isFinite
    }
    private static func sum(_ a:Int,_ b:Int)->Int {
        let (value,overflow)=a.addingReportingOverflow(b)
        return overflow ? Int.max:value
    }
    var total:Int { Self.sum(Self.sum(input,output),cache) }
    var speed:Double? {
        guard seconds>0 else{return nil}
        let rate=Double(timedTokens)/seconds
        return rate.isFinite ? rate:nil
    }

    mutating func add(_ other:Self) {
        calls=Self.sum(calls,other.calls); reported=Self.sum(reported,other.reported)
        input=Self.sum(input,other.input); output=Self.sum(output,other.output); cache=Self.sum(cache,other.cache)
        timedTokens=Self.sum(timedTokens,other.timedTokens); seconds=min(seconds+other.seconds,.greatestFiniteMagnitude)
        if other.estimated==true {estimated=true}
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
    private var counts:UsageCount?
    private var explicit=false, explicitCache=false
    private var timing:(tokens:Int?,seconds:Double,rate:Double?)?
    private var first:TimeInterval?, last:TimeInterval?

    private func matches(prompt:Int,output:Int)->Bool {
        guard let counts else{return false}
        return counts.output==output && counts.input+counts.cache==prompt
    }

    static func failed(_ obj:Object)->Bool {
        func hasError(_ data:Object)->Bool {
            guard let error=data["error"] else{return false}
            return !(error is NSNull)
        }
        let response=obj["response"] as? Object ?? obj
        let choice=(obj["choices"] as? [Object])?.first
        let errors=["failed","cancelled","canceled","error"]
        return hasError(obj) || hasError(response) || errors.contains(response["status"] as? String ?? "")
            || errors.contains(choice?["finish_reason"] as? String ?? obj["done_reason"] as? String ?? "")
            || ["response.failed","response.cancelled","response.canceled","error"].contains(obj["type"] as? String ?? "")
    }

    private func hasOutput(_ obj:Object)->Bool {
        let choice=(obj["choices"] as? [Object])?.first
        let delta=choice?["delta"] as? Object ?? obj["message"] as? Object
        func text(_ value:Any?)->Bool {(value as? String)?.isEmpty==false}
        if text(choice?["text"]) || text(obj["response"]) {return true}
        if let delta {
            if ["content","reasoning_content","reasoning","thinking"].contains(where:{text(delta[$0])}) {return true}
            let tool=(delta["tool_calls"] as? [Object])?.first?["function"] as? Object
            if text(tool?["arguments"]) {return true}
        }
        return text(obj["delta"]) && ["response.output_text.delta","response.reasoning_text.delta",
                                      "response.function_call_arguments.delta"].contains(obj["type"] as? String ?? "")
    }

    @discardableResult mutating func update(_ obj:Object,now:TimeInterval=ProcessInfo.processInfo.systemUptime)->Bool {
        func number(_ value:Any?)->Int? {
            guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
                  let value=Int(exactly:n),value>=0,value<=Int32.max else{return nil}
            return value
        }
        func metric(_ value:Any?)->Double? {
            guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
                  n.doubleValue.isFinite,n.doubleValue>=0 else{return nil}
            return n.doubleValue
        }
        if hasOutput(obj) {
            if first==nil {first=now}
            last=now
        }
        let usage=obj["usage"] as? Object ?? (obj["response"] as? Object)?["usage"] as? Object
        let times=obj["timings"] as? Object
        let predicted=number(times?["predicted_n"])
        var output:Int?
        if let prompt=number(usage?["prompt_tokens"] ?? usage?["input_tokens"] ?? obj["prompt_eval_count"]),
           let generated=number(usage?["completion_tokens"] ?? usage?["output_tokens"] ?? obj["eval_count"]) {
            let details=(usage?["prompt_tokens_details"] ?? usage?["input_tokens_details"]) as? Object
            let hits=number(details?["cached_tokens"] ?? obj["prompt_eval_cached_count"])
            // A repeated totals-only frame must not erase the matching cache breakdown.
            if hits != nil || !matches(prompt:prompt,output:generated) {
                let cached=min(prompt,hits ?? 0)
                counts=UsageCount(calls:1,reported:1,input:prompt-cached,output:generated,cache:cached)
                explicitCache=hits != nil
            }
            explicit=true
            output=generated
        }
        if let predicted,let fresh=number(times?["prompt_n"]),let cached=number(times?["cache_n"] ?? 0) {
            // llama.cpp prompt_n excludes reused tokens, unlike usage.prompt_tokens.
            if !explicit || (!explicitCache && cached>0 && matches(prompt:fresh+cached,output:predicted)) {
                counts=UsageCount(calls:1,reported:1,input:fresh,output:predicted,cache:cached)
            }
            output=output ?? predicted
        }
        let tokens=predicted ?? output
        // A late partial timing must not displace a duration for the final token count.
        if let predicted,let final=counts?.output,timing?.tokens==final,predicted != final {return output != nil}
        if (times?["predicted_n"] == nil || predicted != nil), tokens != nil || timing?.tokens==nil {
            let eval=metric(obj["eval_duration"]) ?? 0
            let seconds=eval>0 ? eval/1e9:(metric(times?["predicted_ms"]) ?? 0)/1000
            let rate=metric(times?["predicted_per_second"] ?? (obj["stats"] as? Object)?["tokens_per_second"])
            if seconds>0 || (rate ?? 0)>0 {timing=(tokens,seconds,eval>0 ? nil:rate)}
        }
        return output != nil
    }

    var result:UsageCount? {
        guard var result=counts, result.output>0 else{return counts}
        if let timing,timing.tokens==nil || timing.tokens==result.output {
            // A single end token can have a placeholder duration and an explicit zero rate.
            if result.output==1 && timing.rate==0 {return result}
            var duration=timing.seconds
            if duration==0,let rate=timing.rate,rate>0 {duration=Double(result.output)/rate}
            if duration>0,duration<86400 {
                result.timedTokens=result.output; result.seconds=duration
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

// Keep at most one bounded SSE line, or a bounded, non-streaming JSON reply.
// A client that didn't request usage must not receive an extra choices:[] event.
struct ReplyMeter {
    var streaming=false, includeUsage=false, native=false
    private var buffer=Data(), overflow=false
    private var measured=ReplyUsage()
    private var finished=false, failed=false, terminal=false
    private var usage:UsageCount? {finished && !failed ? measured.result ?? UsageCount(calls:1):nil}
    var terminalUsage:UsageCount? {terminal ? usage:nil}

    mutating func receive(_ data:Data)->Data {
        let limit=streaming ? 262144:4194304
        if !streaming {
            if buffer.count+data.count>limit {overflow=true;buffer.removeAll()}
            if !overflow {buffer.append(data)}
            return data
        }
        var output=Data()
        var remaining=data[...]
        while !remaining.isEmpty {
            let end=remaining.firstIndex(of:10).map{$0+1}
            let part=remaining[..<(end ?? remaining.endIndex)]
            if overflow || buffer.count+part.count>limit {
                output.append(buffer);buffer.removeAll()
                output.append(part);overflow=end==nil
            }else{
                buffer.append(part)
                if end != nil {
                    if !consumeLine() {output.append(buffer)}
                    buffer.removeAll(keepingCapacity:true)
                }
            }
            remaining=remaining[part.endIndex...]
        }
        return output
    }

    private mutating func consumeLine()->Bool {
        guard native || buffer.starts(with:"data:".utf8) else{return false}
        let payload=buffer.dropFirst(native ? 0:5)
        if !native,payload.drop(while:{$0==32 || $0==9}).first==91,
           String(decoding:payload,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)=="[DONE]" {
            terminal=true;finished=true;return false
        }
        guard let obj=(try? JSONSerialization.jsonObject(with:payload)) as? [String:Any] else{return false}
        return consume(obj)
    }

    private mutating func consume(_ obj:[String:Any])->Bool {
        let response=obj["response"] as? [String:Any] ?? obj
        let status=response["status"] as? String ?? ""
        let event=obj["type"] as? String ?? ""
        if ReplyUsage.failed(obj) || (obj["done"] as? Bool == true && ["load","unload"].contains(obj["done_reason"] as? String ?? "")) {
            failed=true
        }
        let choices=obj["choices"] as? [[String:Any]]
        let hasCounts=measured.update(obj)
        // Responses can stop at the token limit without a separate [DONE] event.
        if status=="incomplete" || event=="response.incomplete" {
            if measured.result==nil {failed=true}
            terminal=true;finished=true
        }else if !streaming {
            finished=status != "queued" && status != "in_progress"
        }else if obj["done"] as? Bool == true || status=="completed" || event=="response.completed" {
            terminal=true;finished=true
        }else if choices?.first?["finish_reason"] is String {finished=true}
        return hasCounts && !includeUsage && choices?.isEmpty==true
    }

    mutating func finish()->(tail:Data,usage:UsageCount?) {
        var tail=Data()
        if streaming {
            if !buffer.isEmpty && !consumeLine() {tail=buffer}
        }else if overflow {
            finished=true
        }else if let obj=(try? JSONSerialization.jsonObject(with:buffer)) as? [String:Any] {
            _=consume(obj)
        }
        buffer.removeAll()
        return (tail,usage)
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
        for row in rows where row.model==selected.name && row.day.hasPrefix(prefix) {
            if row.source=="opencode" {
                guard external else{continue}
                openCode.add(row.values)
            } else if let modelID=row.modelID {
                guard modelID==id else{continue}
            } else if !unique {continue}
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

@MainActor final class UsageBook:ObservableObject {
    private let defaults:UserDefaults
    // Keep usage.v1 read-only. Each v2 entry contains just the additions for one day, model and source.
    private var slots=[String:(index:Int,delta:UsageCount)]()
    private var damaged=Set<String>()
    private(set) var rows=[UsageRow]()
    @Published private(set) var failed=false
    @Published private(set) var external=OpenCodeUsage.Snapshot()
    @Published private(set) var refreshing=false
    private let reader:OpenCodeUsage
    private var schedule=UsageSchedule(name:nil,visible:false)
    private var polling:Task<Void,Never>?

    init(_ defaults:UserDefaults,reader:OpenCodeUsage?=nil) {
        self.defaults=defaults
        // Freeze the legacy OpenCode import before the first metered request.
        let before=(defaults.object(forKey:"legacyBefore") as? NSNumber)?.int64Value ?? Int64(Date().timeIntervalSince1970*1000)
        defaults.set(before,forKey:"legacyBefore")
        self.reader=reader ?? OpenCodeUsage(before:before)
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
        for (key,value) in defaults.dictionaryRepresentation() where key.hasPrefix("usage.v2.") {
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

    func watch(_ plan:UsageSchedule,manual:Bool=false) {
        polling?.cancel()
        if plan.name != schedule.name && (external.unavailable || !external.rows.isEmpty) {
            external=OpenCodeUsage.Snapshot()
        }
        schedule=plan
        if refreshing != manual {refreshing=manual}
        guard plan.visible || plan.name != nil || manual else{return}
        polling=Task(priority:.utility) { [weak self,reader] in
            var force=manual
            var delay:Duration = plan.visible || force ? .zero : plan.interval
            while !Task.isCancelled {
                if delay > .zero {
                    do {try await Task.sleep(for:delay)} catch {return}
                }
                let result=await reader.load(plan.name,force:force)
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
        var day=UsageRow.day(Date())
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
                json_extract(data,'$.time.streamed')-json_extract(data,'$.time.firstToken') ms
            FROM session_message
            WHERE type IN ('assistant','compaction') AND time_created<? AND json_valid(data)
              AND json_extract(data,'$.model.providerID')='ollama' AND json_extract(data,'$.model.id')=?
              AND json_type(data,'$.tokens.input')='integer' AND json_type(data,'$.tokens.output')='integer'
              AND coalesce(json_type(data,'$.tokens.cache.read'),'null') IN ('integer','null')
        )
        SELECT day,count(*) calls,sum(prompt) input,sum(generated) output,sum(cached) cache,
            sum(CASE WHEN generated>1 AND ms BETWEEN 1 AND 86400000 THEN generated-1 ELSE 0 END) timedTokens,
            sum(CASE WHEN generated>1 AND ms BETWEEN 1 AND 86400000 THEN ms ELSE 0 END) elapsed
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
