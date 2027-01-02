import Foundation

// A catalog may reveal a model's size or digest over several scans. Track the
// corresponding private draft in memory, without weakening engine revalidation.
final class ServiceChats {
    private struct Source:Hashable {
        let backend:Backend
        let port:Int?
        let engine:APIEngine?
        let owner:String?
        let name:String
    }
    private final class Versions {
        var size:Int64=0
        var digest:String?
        var keys=[String:String]()
        var revision:String {digest ?? "bytes:\(size)"}
        func observe(_ model:LocalModel)->String {
            let prior=revision
            let replaced=model.replacesWeights(digest:digest,bytes:size)
            if replaced || model.manifestDigest != nil {digest=model.manifestDigest}
            if replaced || model.size>0 {size=model.size}
            let current=revision
            // A provisional key can only be claimed by its first verified version.
            let previous = !replaced && prior != current ? keys.removeValue(forKey:prior):nil
            if let saved=keys[current] {return saved}
            let key=previous ?? UUID().uuidString
            keys[current]=key
            return key
        }
    }
    private var sources=[Source:Versions]()
    @discardableResult func observe(_ model:LocalModel,create:Bool=true)->String? {
        guard model.usesServiceChats else{return nil}
        let source=Source(backend:model.backend,port:model.servicePort,engine:model.apiEngine,owner:model.apiOwner,name:model.name)
        if let versions=sources[source] {return versions.observe(model)}
        guard create else{return nil}
        let versions=Versions()
        sources[source]=versions
        return versions.observe(model)
    }
    func refresh(_ models:[LocalModel]) {
        guard !sources.isEmpty else{return}
        for model in models {observe(model,create:false)}
    }
}

// Keep the persisted catalog independent of per-model preferences and UI state.
final class ModelLibrary {
    // Older service snapshots omitted task and pipeline tags. Recheck anonymous aliases once.
    static let version=15
    private let defaults:UserDefaults
    private(set) var hasCatalog=false
    private var upgrading=false
    private var remembered:LocalModel?

    init(_ defaults:UserDefaults) {self.defaults=defaults}

    struct Snapshot {
        let models:[LocalModel]
        let data:Data?
        init(_ models:[LocalModel]) {
            self.models=models
            data=try? JSONEncoder().encode(models)
        }
    }

    func save(_ models:[LocalModel],prepared:Snapshot?=nil,fullScan:Bool=false) {
        // Selection or a service probe may have changed the rows during discovery.
        let snapshot=prepared?.models==models ? prepared:Snapshot(models)
        guard let data=snapshot?.data else{return}
        defaults.set(data,forKey:"modelCatalog")
        // Launching one model can interrupt the upgrade and refresh just that entry.
        guard !upgrading || fullScan else{return}
        upgrading=false
        defaults.set(true,forKey:"checkedModelEngines")
        defaults.set(Self.version,forKey:"modelCatalogVersion")
        hasCatalog=true
    }

    private static func restoredModel(_ cached:LocalModel)->LocalModel? {
        var model=cached
        if model.backend == .gguf || model.usesServiceChats || model.backend == .external || model.backend == .ollama {
            let chat=model.backend != .gguf && model.capabilities?.contains("文本")==true
            let names=[model.name,model.modelName,model.backend == .gguf ? model.path:nil]
            if names.compactMap({$0}).contains(where:{Catalog.nonChatName($0,hasChat:chat)}) {return nil}
        }
        if let title=model.modelName,ModelRules.isEngineName(title) {model.modelName=nil}
        if model.backend == .compatible,ModelRules.isEngineName(model.name),Catalog.modelLabel(model.modelName)==nil {return nil}
        if model.backend == .studio || model.backend == .external,model.size<=0,ModelRules.isEngineName(model.name) {return nil}
        if model.backend == .mlx,model.mlxArchitecture?.draftOnly==true {return nil}
        return model
    }

    func restore(preferred:String?=nil)->(models:[LocalModel],selected:LocalModel?)? {
        hasCatalog=false
        upgrading=false
        if let data=defaults.data(forKey:"modelCatalog"),
           let cached=try? JSONDecoder().decode([LocalModel].self,from:data) {
            hasCatalog=defaults.integer(forKey:"modelCatalogVersion")==Self.version
            upgrading = !hasCatalog
            if !defaults.bool(forKey:"checkedModelEngines") && defaults.object(forKey:"apiPorts")==nil {
                let ports=cached.filter{$0.backend == .compatible}.compactMap(\.servicePort)
                defaults.set(Array(Set(ports.filter(OpenCodeEndpoint.valid)).sorted().prefix(12)),forKey:"apiPorts")
            }
            let last=defaults.string(forKey:"lastModel")
            let models=cached.compactMap(Self.restoredModel)
            return (models,models.first{$0.id==preferred} ?? models.first{$0.id==last} ?? models.first)
        }
        guard let data=defaults.data(forKey:"lastSelection"),
              let cached=try? JSONDecoder().decode(LocalModel.self,from:data),
              let item=Self.restoredModel(cached) else{return nil}
        return ([item],item)
    }

    // Preserve identity through a rescan before falling back to a display name.
    func selectionIndex(in updated:[LocalModel],aliases:[String:String],selected:LocalModel?)->Int? {
        let last=defaults.string(forKey:"lastModel").map{aliases[$0] ?? $0}
        if let exact=updated.firstIndex(where:{$0.id==last}) {return exact}
        if let selected,selected.backend == .gguf,
           let i=updated.firstIndex(where:{$0.strataFamily && $0.catalogPath==selected.catalogPath}) {return i}
        let prior=defaults.string(forKey:"lastName")
        let sameName=updated.indices.filter{updated[$0].name==prior}
        let linked=sameName.first{updated[$0].usageID==selected?.usageID}
        let sameService=sameName.first{selected?.servicePort != nil && selected?.backend==updated[$0].backend && selected?.servicePort==updated[$0].servicePort}
        return linked ?? sameService ?? (sameName.count==1 ? sameName[0]:nil) ??
            updated.firstIndex{$0.name=="qwen4:35b-a3b-dflash2-nvfp4"} ?? updated.indices.first
    }

    func remember(_ model:LocalModel?) {
        guard let model else {
            remembered=nil
            defaults.removeObject(forKey:"lastSelection")
            return
        }
        if remembered != model,let data=try? JSONEncoder().encode(model) {
            defaults.set(data,forKey:"lastSelection")
            remembered=model
        }
        if defaults.string(forKey:"lastModel") != model.id {defaults.set(model.id,forKey:"lastModel")}
        if defaults.string(forKey:"lastName") != model.name {defaults.set(model.name,forKey:"lastName")}
    }
}

// SwiftUI can re-evaluate the picker on unrelated status, timer or usage changes.
// Retain only the last query and selection. Never reuse results after a catalog edit.
@MainActor final class ModelPickerIndex {
    private var catalog=[LocalModel]()
    private var rows=[ModelListItem]()
    private var last:(query:String,selection:String?,matches:[ModelListItem])?
    private var preparation:Task<Void,Never>?
    private var reusable=[ModelListItem]()

    deinit {preparation?.cancel()}

    func prepare(_ models:[LocalModel]) {
        guard models != catalog else{return}
        preparation?.cancel()
        last=nil
        if preparation==nil || rows.count>reusable.count {reusable=rows}
        catalog=models
        rows=[]
        rows.reserveCapacity(models.count)
        if models.isEmpty {reusable=[];preparation=nil;return}
        preparation=Task.detached(priority:.utility) { [weak self,previous=reusable] in
            var index=RowSource(previous:previous)
            var batch=[ModelListItem]()
            for (i,model) in models.enumerated() {
                guard !Task.isCancelled else{return}
                batch.append(index.item(model,at:i))
                let done=i+1==models.count
                if done || batch.count==64 {
                    await self?.accept(batch,done:done)
                    batch.removeAll(keepingCapacity:true)
                }
            }
        }
    }

    // An inserted, removed or re-sorted row should not invalidate every later item.
    private struct RowSource {
        let previous:[ModelListItem]
        var byID=[String:Int]()
        mutating func item(_ model:LocalModel,at i:Int)->ModelListItem {
            if i<previous.count,previous[i].model==model {return previous[i]}
            if byID.isEmpty && !previous.isEmpty {
                for (pos,row) in previous.enumerated() {byID[row.id]=pos}
            }
            if let pos=byID[model.id],previous[pos].model==model {return previous[pos]}
            return ModelListItem(model)
        }
    }

    private func accept(_ batch:[ModelListItem],done:Bool) {
        guard !Task.isCancelled else{return}
        rows.append(contentsOf:batch)
        if done {reusable=[];preparation=nil}
    }

    func matches(_ query:String,selectedID:String?)->[ModelListItem] {
        if let last,last.query==query,last.selection==selectedID {return last.matches}
        if let task=preparation {
            // Opening mid-scan should only finish the missing rows, never redo the whole catalog.
            task.cancel()
            preparation=nil
            var index=RowSource(previous:reusable)
            for i in rows.count..<catalog.count {rows.append(index.item(catalog[i],at:i))}
            reusable=[]
        }
        let result=ModelListItem.results(rows,query:query,selectedID:selectedID)
        last=(query,selectedID,result)
        return result
    }
}
