import Foundation

extension LocalModel {
    var isImage:Bool {backend == .image}
    // Match only registered image names. Preserve version dots and repository scopes.
    static func imageKey(_ value:String)->String {
        value.lowercased().filter{!"-_ ".contains($0)}
    }
    func matchesImageKey(_ key:String)->Bool {
        if Self.imageKey(name)==key || Self.imageKey(title)==key {return true}
        guard !path.isEmpty else{return false}
        let file=URL(fileURLWithPath:path)
        if file.pathExtension.lowercased()=="safetensors" {
            return Self.imageKey(file.lastPathComponent)==key
        }
        let parent=file.deletingLastPathComponent()
        guard parent.lastPathComponent=="snapshots" else{return false}
        let repo=parent.deletingLastPathComponent().lastPathComponent.components(separatedBy:"--")
        return repo.count==3 && repo[0]=="models" && !repo[1].isEmpty && !repo[2].isEmpty &&
            Self.imageKey(repo[1]+"/"+repo[2])==key
    }
    var isH3Image:Bool {isImage && modelFormat=="MLX" && name==ImageCatalog.h3ID}
    var canEditImage:Bool {isImage && capabilities?.contains("图像编辑")==true}
    var referenceLimit:Int {
        guard canEditImage else{return 0}
        if isH3Image {return 16}
        switch imagePipeline {
        case "qwen21","qwen21-turbo","flux3-klein":return 10
        case "flux2-klein-4b","flux2-klein-9b","Flux2KleinPipeline","QwenImage21Pipeline","QwenImageEditPlusPipeline":return 32
        default:return 1
        }
    }
    func referenceWarning(_ count:Int)->String? {
        guard count>referenceLimit else{return nil}
        if referenceLimit==0 {return "当前模型不支持参考图"}
        return referenceLimit==1 ? "当前模型仅支持一张参考图":"当前模型最多支持 \(referenceLimit) 张参考图"
    }
    var canSetStrength:Bool {canEditImage && capabilities?.contains("图生图")==true}
    var requiresImage:Bool {isImage && capabilities?.contains("文生图") != true}
    var defaultImageSteps:Int {
        if isH3Image {return 6}
        let id=name.lowercased()
        if id.contains("turbo") {return id.contains("z-image") ? 9:8}
        if id.contains("klein") && !id.contains("base") {return id.contains("flux3") || id.contains("flux.3") || id.contains("flux-3") ? 16:4}
        if id.contains("qwen") {return 40}
        return 24
    }
}

// Discover executables only in managed environments, never in a downloaded checkpoint.
struct ImageRuntime {
    let python:URL
    let command:URL?
    let kind:String

    static func find(_ kind:String,env:[String:String],user:URL)->ImageRuntime? {
        let bins=MLXRuntime.serverBins(env,user)+["ComfyUI/.venv/bin","Documents/ComfyUI/.venv/bin",
            "stable-diffusion-webui/venv/bin","Library/Application Support/Glimmer/Images/.venv/bin"].map{user.appendingPathComponent($0)}
        func executable(_ f:URL)->Bool {
            f.path.hasPrefix("/") && fm.isExecutableFile(atPath:f.path) && (regularSize(f) ?? 0)>0
        }
        func override(_ key:String)->URL? {
            guard let path=env[key],path.hasPrefix("/"),!path.contains("\0") else{return nil}
            let file=URL(fileURLWithPath:path)
            return executable(file) ? file:nil
        }
        func interpreter(_ bin:URL)->URL? {
            ["python3","python"].map{bin.appendingPathComponent($0)}.first(where:executable)
        }
        if kind=="h3-image" {
            let managed=user.appendingPathComponent("Library/Application Support/Glimmer/Images/H3/python/bin")
            for bin in [managed]+bins {
                let cli=bin.appendingPathComponent("h3-image-mlx")
                guard let root=MLXRuntime.launcherRoot(cli),let py=interpreter(root.appendingPathComponent("bin")) else{continue}
                return ImageRuntime(python:py,command:cli,kind:kind)
            }
            return nil
        }
        let preferred=override("GLIMMER_IMAGE_PYTHON")
        if kind=="diffusers" {
            var seen=Set<String>()
            let preferredBin=preferred?.deletingLastPathComponent()
            for bin in [preferredBin].compactMap({$0})+bins {
                guard seen.insert(bin.path).inserted,let py=bin==preferredBin ? preferred:interpreter(bin) else{continue}
                let lib=bin.deletingLastPathComponent().appendingPathComponent("lib")
                for dir in (try? fm.contentsOfDirectory(atPath:lib.path)) ?? [] where dir.hasPrefix("python3.") {
                    let site=lib.appendingPathComponent(dir+"/site-packages")
                    if ["diffusers","torch","transformers","PIL","safetensors"].allSatisfy({regularSize(site.appendingPathComponent($0+"/__init__.py")) != nil}) {
                        return ImageRuntime(python:py,command:nil,kind:kind)
                    }
                }
            }
            return nil
        }
        let names=["qwen21":"qwen-2.1","qwen21-turbo":"qwen-2.1","flux2-klein-4b":"flux2","flux2-klein-9b":"flux2","flux3-klein":"flux3","z-image":"z-image","z-image-turbo":"z-image-turbo"]
        guard let name=kind=="sd" ? "sd-cli":names[kind].map({"mflux-generate-"+$0}) else{return nil}
        let custom=kind=="sd" ? override("GLIMMER_SD_CLI"):nil
        for cli in [custom].compactMap({$0})+bins.map({$0.appendingPathComponent(name)}) {
            guard cli.lastPathComponent==name,let root=MLXRuntime.launcherRoot(cli) else{continue}
            let owner=cli.resolvingSymlinksInPath().deletingLastPathComponent()
            guard let py=preferred ?? interpreter(owner) ?? interpreter(root.appendingPathComponent("bin")) ??
                  (bins+[URL(fileURLWithPath:"/usr/bin")]).lazy.compactMap(interpreter).first else{continue}
            return ImageRuntime(python:py,command:cli,kind:kind)
        }
        return nil
    }
}

enum ImageCatalog {
    static let h3ID="MiniMax-H3-Image-W8A8"
    static let h3Denoiser="minimax_h3_image_pruned_int8_convrot.safetensors"
    // h3-image-mlx checks all five INT8 components against its pinned weights.json before inference.
    static let h3Files:[String:Int64]=[
        "diffusion_models/"+h3Denoiser:20_979_314_802,
        "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors":27_141_342_152,
        "vae/minimax_h3_image_vae_fp16.safetensors":1_168_505_312,
        "tokenizer.json":7_032_403,"vae/config.json":1_826
    ]
    private static let pipelines:Set<String>=[
        "StableDiffusionPipeline","StableDiffusionXLPipeline","StableDiffusion3Pipeline","FluxPipeline",
        "Flux2KleinPipeline","QwenImagePipeline","QwenImage21Pipeline","QwenImageEditPipeline",
        "QwenImageEditPlusPipeline","ZImagePipeline","FluxKontextPipeline"
    ]
    static func mfluxKind(_ name:String)->String? {
        let id=name.lowercased().filter{$0.isLetter || $0.isNumber}
        if id.contains("qwenimage21") || id.hasPrefix("qwen21") {return id.contains("turbo") ? "qwen21-turbo":"qwen21"}
        if id.contains("flux3") && id.contains("klein") {return "flux3-klein"}
        if id.contains("flux2") && id.contains("klein") {
            if id.contains("9b") {return "flux2-klein-9b"}
            if id.contains("4b") {return "flux2-klein-4b"}
        }
        if id.contains("zimage") {return id.contains("turbo") ? "z-image-turbo":"z-image"}
        return nil
    }
    static func inspect(_ location:URL,env:[String:String],user:URL,headers:Catalog.SwitchHeaders?=nil)->(LocalModel,ImageRuntime)? {
        let single=location.pathExtension.lowercased()=="safetensors"
        let parent=location.deletingLastPathComponent()
        var name=single ? location.deletingPathExtension().lastPathComponent:location.lastPathComponent
        if parent.lastPathComponent=="snapshots",let repo=parent.deletingLastPathComponent().lastPathComponent.components(separatedBy:"--").last {name=repo}
        guard !name.isEmpty,!name.hasPrefix("-"),name.count<=200,name.rangeOfCharacter(from:.controlCharacters)==nil,
              Catalog.localItem(location.resolvingSymlinksInPath()) else{return nil}
        if !single,regularSize(location.appendingPathComponent("diffusion_models/"+h3Denoiser)) != nil {
            let prefix=location.resolvingSymlinksInPath().path+"/"
            guard let runtime=ImageRuntime.find("h3-image",env:env,user:user),let command=runtime.command,
                  ![command,runtime.python].contains(where:{$0.resolvingSymlinksInPath().path.hasPrefix(prefix)}) else{return nil}
            for directory in ["","diffusion_models","text_encoders","vae"] {
                let folder=location.appendingPathComponent(directory)
                guard Catalog.localItem(folder.resolvingSymlinksInPath()),let files=try? fm.contentsOfDirectory(atPath:folder.path),
                      !files.contains(where:{$0.hasSuffix(".py")}) else{return nil}
            }
            for (path,size) in h3Files {
                let file=location.appendingPathComponent(path)
                guard regularSize(file)==size,Catalog.localItem(file.resolvingSymlinksInPath()),fm.isReadableFile(atPath:file.path) else{return nil}
                if file.pathExtension=="safetensors",MLXRuntime.tensorNames(in:file,bytes:size,headers:headers)?.isEmpty != false {return nil}
            }
            let model=LocalModel(backend:.image,name:h3ID,path:location.path,notes:["W8A8"],size:h3Files.values.reduce(0,+),
                                 capabilities:["文生图","图像编辑"],modelName:"MiniMax H3-Image",modelFormat:"MLX")
            return (model,runtime)
        }
        let index=single ? nil:dict(location.appendingPathComponent("model_index.json"))
        let type=index?["_class_name"] as? String ?? ""
        var preferred=single ? "sd":mfluxKind(name)
        if let kind=preferred,!single {
            let tokenizer=kind.hasPrefix("qwen21") ? "processor":kind=="flux3-klein" ? "text_encoder":"tokenizer"
            if regularSize(location.appendingPathComponent(tokenizer+"/tokenizer.json"))==nil {preferred=nil}
        }
        var runtime=preferred.flatMap{ImageRuntime.find($0,env:env,user:user)}
        if runtime==nil && pipelines.contains(type) {runtime=ImageRuntime.find("diffusers",env:env,user:user)}
        guard let runtime else{return nil}
        let kind=runtime.kind
        let diffusers=kind=="diffusers"
        var bytes:Int64=0
        if single {
            guard let size=regularSize(location),size>=100_000_000,
                  let tensors=MLXRuntime.tensorNames(in:location,bytes:size,headers:headers),
                  ["model.diffusion_model.","first_stage_model.","cond_stage_model.|conditioner.embedders."].allSatisfy({group in
                      group.split(separator:"|").contains{prefix in tensors.contains{$0.hasPrefix(prefix)}}
                  }) else{return nil}
            bytes=size
        }else{
            func asset(_ relative:String)->Bool {
                let url=location.appendingPathComponent(relative)
                return (regularSize(url) ?? 0)>0 && Catalog.localItem(url.resolvingSymlinksInPath())
            }
            guard let contents=try? fm.contentsOfDirectory(atPath:location.path),!contents.contains(where:{$0.hasSuffix(".py")}) else{return nil}
            var parts=[index?["unet"] != nil ? "unet":"transformer","vae","text_encoder"]
            if diffusers {
                guard let index,asset("scheduler/scheduler_config.json") else{return nil}
                for (key,value) in index {
                    guard key.wholeMatch(of:#/\w+/#) != nil else{return nil}
                    guard let spec=value as? [Any],!spec.allSatisfy({$0 is NSNull}) else{continue}
                    guard let strings=spec as? [String],strings.count==2,
                          ["diffusers","transformers","stable_diffusion"].contains(strings[0]),
                          strings[1].wholeMatch(of:#/[A-Za-z_]\w*/#) != nil,
                          let files=try? fm.contentsOfDirectory(atPath:location.appendingPathComponent(key).path),
                          !files.contains(where:{$0.hasSuffix(".py")}) else{return nil}
                    if ["text_encoder_2","text_encoder_3","image_encoder","safety_checker"].contains(key) {parts.append(key)}
                    if key.hasPrefix("tokenizer") {
                        guard ["tokenizer.json","vocab.json","spiece.model","tokenizer.model"].contains(where:{asset(key+"/"+$0)}) else{return nil}
                    }
                }
            }
            for part in parts {
                let dir=location.appendingPathComponent(part)
                guard !diffusers || asset(part+"/config.json"),let files=try? fm.contentsOfDirectory(atPath:dir.path) else{return nil}
                let weights=files.filter{$0.hasSuffix(".safetensors")}
                guard !weights.isEmpty,weights.count<=512,!files.contains(where:{$0.hasSuffix(".py")}) else{return nil}
                // An interrupted download can leave numbered shards before the index arrives.
                var groups=[String:(total:Int,count:Int)](),indexed=[String:Set<String>]()
                for file in weights {
                    guard let match=file.wholeMatch(of:#/(.*)-(\d{5})-of-(\d{5})\.safetensors/#) else{continue}
                    guard let part=Int(match.2),let total=Int(match.3),part>0,part<=total else{return nil}
                    let prefix=String(match.1)
                    if let group=groups[prefix],group.total != total {return nil}
                    groups[prefix,default:(total,0)].count+=1
                }
                guard groups.values.allSatisfy({$0.total==$0.count}) else{return nil}
                for file in files where file.hasSuffix(".safetensors.index.json") {
                    guard let refs=dict(dir.appendingPathComponent(file))?["weight_map"] as? [String:String],
                          !refs.isEmpty,Set(refs.values).isSubset(of:Set(weights)) else{return nil}
                    for (key,shard) in refs {indexed[shard,default:[]].insert(key)}
                }
                for file in weights {
                    let url=dir.appendingPathComponent(file)
                    guard let size=regularSize(url),size>8,size<=Int64.max-bytes,
                          let tensors=MLXRuntime.tensorNames(in:url,bytes:size,headers:headers),!tensors.isEmpty,
                          indexed[file]?.isSubset(of:tensors) != false else{return nil}
                    bytes+=size
                }
            }
        }
        let editOnly=diffusers && ["FluxKontextPipeline","QwenImageEditPipeline","QwenImageEditPlusPipeline"].contains(type)
        let editable=single || diffusers || (!kind.hasPrefix("z-image") && runtime.command.flatMap{MLXRuntime.launcherRoot(URL(fileURLWithPath:$0.path+"-edit"))} != nil)
        let strength=single || (editable && kind.hasPrefix("qwen21")) || (diffusers && !editOnly && !["QwenImage21Pipeline","Flux2KleinPipeline"].contains(type))
        var caps=editOnly ? []:["文生图"]
        if strength {caps.append("图生图")}
        if editable {caps.append("图像编辑")}
        let format=single ? "SD.CPP":diffusers ? "DIFFUSERS":"MFLUX"
        let model=LocalModel(backend:.image,name:name,path:location.path,size:bytes,capabilities:caps,modelFormat:format,
                             imagePipeline:diffusers ? type:kind)
        return (model,runtime)
    }
}
