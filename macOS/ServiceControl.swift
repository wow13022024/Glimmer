import Foundation

// Control of external services is separate from the private worker lifecycle.
extension Model {
    func mistralState(_ id:String,unload:Bool=false)async throws->String? {
        let route=unload ? "/v1/models/unload":"/v1/models/status"
        let (code,reply)=try await response(route,["model_id":id],at:nil,timeout:unload ? 15:4)
        if code==409 {throw Issue("模型正在使用 请稍后停止")}
        if [401,403,404,405,501].contains(code) {return nil}
        guard code==200,reply["error"]==nil || reply["error"] is NSNull,
              reply["model_id"] as? String==id,let status=Catalog.status(reply)
        else{throw Issue("未确认引擎模型状态")}
        return status
    }

    // Only an explicit stop or switch may unload a model that was already running.
    func stopControlled(_ control:LocalPorts.Control)async throws {
        func checkOwner()async throws {
            guard await Task.detached(operation:{control.current()}).value else {
                throw Issue("服务进程已变化 请刷新模型列表")
            }
        }
        try await checkOwner()
        let model=chatName
        let listing=try await json("/v1/models",timeout:4)
        let listed=listing["data"] as? [Object] ?? []
        let rows=control.engine == .mistralrs ? Catalog.mistralRows(listed):listed.filter{$0["alias_of"]==nil}
        let matches=rows.filter{$0["id"] as? String==model}
        if control.engine == .mistralrs {
            guard rows.count==1,matches.count==1,let state=try? await mistralState(model) else{
                pending=nil
                showNotice("模型或权限已变化 已断开连接")
                return
            }
            if state=="unloaded" {return}
            guard state=="loaded" else{throw Issue("模型正在使用 请稍后停止")}
            try await checkOwner()
            guard let result=try await mistralState(model,unload:true) else{
                pending=nil
                showNotice("引擎不允许卸载 已断开连接")
                return
            }
            guard result=="unloaded",try await mistralState(model)=="unloaded" else{throw Issue("未确认引擎卸载模型")}
            return
        }
        guard matches.count==1,let row=matches.first else{throw Issue("模型已变化 已取消停止")}
        if Catalog.status(row)=="unloaded" || row["is_loaded"] as? Bool==false {return}
        // The model-list probe may have outlived the process that owned this port.
        try await checkOwner()
        let route=control.engine == .polyStrata ? "/v1/unload":"/models/unload"
        let (code,reply)=try await response(route,["model":model],at:nil,timeout:15)
        if code==409 {throw Issue("模型正在使用 请稍后停止")}
        if control.engine == .inferSSD,rows.count==1,[404,405,501].contains(code) {
            guard await Task.detached(operation:{await control.stopWorker()}).value else{throw Issue("未确认引擎停止")}
            return
        }
        guard code==200,reply["error"]==nil,(reply["model"] as? String ?? model)==model,
              reply["success"] as? Bool==true || reply["unloaded"] as? Bool==true ||
                ["unloaded","not loaded"].contains(Catalog.status(reply) ?? "") else{throw Issue("未确认引擎卸载模型")}
        let after=try await json("/v1/models",timeout:4)
        guard let remaining=after["data"] as? [Object],!remaining.contains(where:{
            $0["id"] as? String==model && ($0["is_loaded"] as? Bool==true ||
                ["ready","loaded","running","active","serving"].contains(Catalog.status($0) ?? ""))
        }) else{throw Issue("未确认引擎卸载模型")}
    }
}
