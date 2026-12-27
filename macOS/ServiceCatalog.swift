import Foundation

// Decode large model lists off the main actor, sharing the loopback-only session.
func localResponse(_ request:URLRequest,using session:URLSession)async throws->(Int,Object) {
    let (data,res)=try await session.data(for:request)
    let obj=(try? JSONSerialization.jsonObject(with:data)) as? Object ?? [:]
    return ((res as? HTTPURLResponse)?.statusCode ?? 0,obj)
}

// A snapshot for one scan. The launcher rechecks the live owner before taking control.
struct ServiceCatalog {
    let session:URLSession
    let listeningPort:Int?
    let home:URL
    let env:[String:String]
    let routes:[OpenCodeRoute]

    struct ServiceList {
        var rows=[Object]()
        var excluded=Set<Int>()
        var fallback=[Int]()
        var denied=Set<Int>()
        var listing:Object {["models":rows]}
    }
    func serviceKey(_ port:Int,engines:[Int:APIEngine],entries:[OpenCodeEndpoint]?=nil)async->String? {
        guard engines[port] != nil,!Task.isCancelled else{return nil}
        return LocalPorts.serviceKey(port,engines:engines,entries:entries,home:home,env:env,routes:routes)
    }

    func list(_ kind:Backend,_ ports:[Int],manual:Bool=false,engines:[Int:APIEngine]?=nil,
                          entries:[OpenCodeEndpoint]?=nil)async->ServiceList {
        var seen=Set<Int>()
        let ports=ports.filter{$0 != listeningPort && seen.insert($0).inserted}
        guard !ports.isEmpty,!Task.isCancelled else{return ServiceList()}
        let route=kind == .compatible ? "/v1/models":kind == .studio ? "/api/v1/models":"/api/tags"
        let owners:[Int:APIEngine]
        if kind != .compatible {owners=[:]}
        else if let engines {owners=engines}
        else {owners=LocalPorts.listeners().engines}
        return await withTaskGroup(of:(Int,Int,[Object]?,Bool).self) { group in
            for port in ports {
                group.addTask {
                    let key=await self.serviceKey(port,engines:owners,entries:entries)
                    guard !Task.isCancelled,let url=URL(string:"http://127.0.0.1:\(port)"+route) else{return (port,0,nil,false)}
                    var request=URLRequest(url:url,timeoutInterval:1.5)
                    if let key {request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
                    guard let (status,listing)=try? await localResponse(request,using:session) else{return (port,0,nil,false)}
                    // Ignore malformed entries without turning a multi-model server into a single-owner match.
                    let rows=(listing[kind == .compatible ? "data":"models"] as? [Any])?.map { value in
                        var row=value as? Object ?? [:]
                        if row["alias_of"] is NSNull {row["alias_of"]=nil}
                        return row
                    }
                    if status==200,let error=listing["error"],!(error is NSNull) {return (port,0,nil,false)}
                    let success=status==200
                    // Some servers return a generic 200 for unsupported paths. Only
                    // an explicit connection may retry these as compatible endpoints.
                    return (port,status,success ? rows:nil,manual && success && listing["models"]==nil)
                }
            }
            var list=ServiceList(),rows=[Int:[Object]]()
            for await (port,status,models,missingRoute) in group {
                if let models {
                    rows[port]=owners[port] == .mistralrs ? Catalog.mistralRows(models):models
                }
                if [401,403].contains(status) {list.denied.insert(port)}
                if kind != .compatible {
                    if missingRoute || [404,405,501].contains(status) {list.fallback.append(port)}
                    else if models != nil || status==0 || status>=400 {list.excluded.insert(port)}
                }
            }
            for port in ports {
                for var row in rows[port] ?? [] {row["servicePort"]=port;list.rows.append(row)}
            }
            return list
        }
    }
    func scan(_ ollamaPorts:[Int],_ studioPorts:[Int],_ apiPorts:[Int],engines:[Int:APIEngine]?=nil,
                        entries:[OpenCodeEndpoint]?=nil)async->(Object,Object,Object) {
        async let tags=list(.external,ollamaPorts)
        async let models=list(.studio,studioPorts)
        let (ollama,studio)=await (tags,models)
        // A valid native list, even an empty one, is authoritative. Never infer
        // an alternate protocol from an authentication failure or a timeout.
        var seen=studio.excluded.union(ollama.excluded)
        let ports=(apiPorts+studio.fallback.sorted()+ollama.fallback.sorted()).filter{seen.insert($0).inserted}
        let api=await list(.compatible,Task.isCancelled ? []:Array(ports.prefix(12)),engines:engines,entries:entries)
        return (ollama.listing,studio.listing,api.listing)
    }

    // A single-model server may omit its status. Never interpret malformed or
    // contradictory declarations as successful loading or unloading.
    enum Activity {case unreported,active,unloaded,pending,invalid}
    static func activity(_ row:Object)->Activity {
        for key in ["is_loaded","is_ready"] {
            guard let value=row[key],!(value is NSNull) else{continue}
            guard let number=value as? NSNumber,CFGetTypeID(number)==CFBooleanGetTypeID() else{return .invalid}
        }
        let loaded=row["is_loaded"] as? Bool,ready=row["is_ready"] as? Bool
        var active=false,inactive=false,pending=false
        for key in ["status","state"] {
            guard let field=row[key],let status=Catalog.status(["status":field]) else{continue}
            switch status {
            case "ready","loaded","running","active","serving":active=true
            case "unloaded","not loaded":inactive=true
            case "loading","reloading","starting","initializing":pending=true
            default:return .invalid
            }
        }
        if inactive && (active || loaded==true || ready==true) {return .invalid}
        if pending {return .pending}
        if inactive || (loaded==false && !active && ready != true) {return .unloaded}
        if loaded==false || ready==false {return .pending}
        return active || loaded==true || ready==true ? .active:.unreported
    }

    struct RunningAPI {
        let model:LocalModel
        let service:LocalModel
    }
    static let observedEngines:Set<APIEngine>=[.polyStrata,.projectMaya,.basaltAda,.inferSSD]
    static func runningAPIs(_ catalog:[LocalModel],listing:Object,engines:[Int:APIEngine],
                                               matches:[String:[LocalModel]],parsed:[LocalModel]?=nil)->[RunningAPI] {
        guard !matches.isEmpty || engines.values.contains(where:observedEngines.contains) else{return []}
        let rows=(listing["models"] as? [Object] ?? []).filter{$0["alias_of"]==nil || $0["alias_of"] is NSNull}
        let byPort=Dictionary(grouping:rows,by:{$0["servicePort"] as? Int})
        let details=byPort.mapValues{Dictionary(grouping:$0,by:{$0["id"] as? String})}
        let live=parsed ?? Catalog.serviceModels(.compatible,listing,previous:catalog,engines:engines)
        let named=Dictionary(grouping:catalog,by:\.name)
        let sources=Dictionary(grouping:live,by:\.name)
        return live.compactMap { service in
            // A catalog may show one row per ID. Automatic control still needs
            // one unambiguous source row on the specific listener.
            guard let engine=service.apiEngine,let port=service.servicePort,
                  let entries=details[port]?[service.name],entries.count==1,let info=entries.first else{return nil}
            // An idle control server may list unloaded weights. Never wake them with a probe.
            let state=activity(info)
            guard state == .active || (state == .unreported && byPort[port]?.count==1) else{return nil}
            // Do not adopt a generic service by its name alone. Only an unambiguous
            // file match may connect an external llama.cpp or MLX worker automatically.
            let pair=matches.first{$0.value.count==1 && $0.value[0].servicePort==port && $0.value[0].name==service.name}
            if !observedEngines.contains(engine) {
                guard let pair,let disk=catalog.first(where:{$0.id==pair.key}) else{return nil}
                return RunningAPI(model:disk,service:pair.value[0])
            }
            let candidates=named[service.name] ?? []
            let item=candidates.first{$0.backend == .compatible && ($0.apiEngine==nil || $0.apiEngine==engine) &&
                $0.servicePort==port && $0.name==service.name && $0.apiOwner==service.apiOwner}
            if let item,item.apiEngine==nil || item.separateService==true {
                return RunningAPI(model:item,service:service)
            }
            if let pair,let disk=catalog.first(where:{$0.id==pair.key}) {
                return RunningAPI(model:disk,service:pair.value[0])
            }
            if engine.strataFamily {
                let files=candidates.filter{$0.backend.rawValue==engine.rawValue}
                if files.count==1,sources[service.name]?.filter({$0.apiEngine==engine}).count==1 {
                    return RunningAPI(model:files[0],service:service)
                }
            }
            return RunningAPI(model:item ?? service,service:service)
        }
    }
}
