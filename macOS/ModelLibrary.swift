import Foundation

// Keep the persisted catalog independent of per-model preferences and UI state.
final class ModelLibrary {
    static let version=8
    private let defaults:UserDefaults
    private(set) var hasCatalog=false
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

    func save(_ models:[LocalModel],prepared:Snapshot?=nil) {
        // Selection or a service probe may have changed the rows during discovery.
        let snapshot=prepared?.models==models ? prepared:Snapshot(models)
        guard let data=snapshot?.data else{return}
        defaults.set(data,forKey:"modelCatalog")
        defaults.set(true,forKey:"checkedModelEngines")
        defaults.set(Self.version,forKey:"modelCatalogVersion")
        hasCatalog=true
    }

    func restore(preferred:String?=nil)->(models:[LocalModel],selected:LocalModel?)? {
        hasCatalog=false
        if let data=defaults.data(forKey:"modelCatalog"),
           let cached=try? JSONDecoder().decode([LocalModel].self,from:data) {
            hasCatalog=defaults.integer(forKey:"modelCatalogVersion")==Self.version
            if !defaults.bool(forKey:"checkedModelEngines") && defaults.object(forKey:"apiPorts")==nil {
                let ports=cached.filter{$0.backend == .compatible}.compactMap(\.servicePort)
                defaults.set(Array(Set(ports.filter(OpenCodeEndpoint.valid)).sorted().prefix(12)),forKey:"apiPorts")
            }
            let last=defaults.string(forKey:"lastModel")
            return (cached,cached.first{$0.id==preferred} ?? cached.first{$0.id==last} ?? cached.first)
        }
        guard let data=defaults.data(forKey:"lastSelection"),
              let item=try? JSONDecoder().decode(LocalModel.self,from:data) else{return nil}
        return ([item],item)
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
    private var rows:[ModelListItem]?
    private var last:(query:String,selection:String?,matches:[ModelListItem])?
    private var preparation:Task<Void,Never>?
    private var reusable=[ModelListItem]()

    deinit {preparation?.cancel()}

    func prepare(_ models:[LocalModel]) {
        guard models != catalog else{return}
        preparation?.cancel()
        last=nil
        if let rows {reusable=rows}
        catalog=models
        rows=nil
        if models.isEmpty {rows=[];reusable=[];preparation=nil;return}
        preparation=Task.detached(priority:.utility) { [weak self,previous=reusable] in
            guard let result=Self.index(models,previous:previous,cancellable:true) else{return}
            await self?.accept(result)
        }
    }

    // An inserted, removed or re-sorted row should not invalidate every later item.
    private nonisolated static func index(_ models:[LocalModel],previous:[ModelListItem],cancellable:Bool)->[ModelListItem]? {
        var byID=[String:Int](),result=[ModelListItem]()
        result.reserveCapacity(models.count)
        for (i,model) in models.enumerated() {
            if cancellable && Task.isCancelled {return nil}
            if i<previous.count,previous[i].model==model {result.append(previous[i]);continue}
            if byID.isEmpty && !previous.isEmpty {
                for (pos,row) in previous.enumerated() {byID[row.id]=pos}
            }
            if let pos=byID[model.id],previous[pos].model==model {result.append(previous[pos])}
            else {result.append(ModelListItem(model))}
        }
        return result
    }

    private func accept(_ result:[ModelListItem]) {
        guard !Task.isCancelled else{return}
        rows=result
        reusable=[]
        preparation=nil
    }

    func matches(_ query:String,selectedID:String?)->[ModelListItem] {
        if let last,last.query==query,last.selection==selectedID {return last.matches}
        if rows==nil {
            preparation?.cancel()
            preparation=nil
            rows=Self.index(catalog,previous:reusable,cancellable:false)
            reusable=[]
        }
        let result=ModelListItem.results(rows ?? [],query:query,selectedID:selectedID)
        last=(query,selectedID,result)
        return result
    }
}
