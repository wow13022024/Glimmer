import Foundation

extension LocalModel {
    // Image workers also host video. Keep routing and capabilities distinct.
    var isImage:Bool {backend == .image}
    var isVideo:Bool {isImage && imagePipeline=="ltx-mlx"}
    // Match only registered image names. Preserve version dots and repository scopes.
    static func imageKey(_ value:String)->String {
        value.lowercased().filter{!"-_ ".contains($0)}
    }
    func matchesImageKey(_ key:String)->Bool {
        if Self.imageKey(name)==key || Self.imageKey(title)==key {return true}
        guard !path.isEmpty else{return false}
        var file=URL(fileURLWithPath:path)
        if file.pathExtension.lowercased()=="safetensors" {
            if file.lastPathComponent.lowercased() != "model.safetensors" || name.lowercased()=="model" {
                return Self.imageKey(file.lastPathComponent)==key
            }
            file=file.deletingLastPathComponent()
        }
        let parent=file.deletingLastPathComponent()
        guard parent.lastPathComponent=="snapshots" else{return false}
        let repo=parent.deletingLastPathComponent().lastPathComponent.components(separatedBy:"--")
        return repo.count==3 && repo[0]=="models" && !repo[1].isEmpty && !repo[2].isEmpty &&
            Self.imageKey(repo[1]+"/"+repo[2])==key
    }
    var isH3Image:Bool {isImage && modelFormat=="MLX" && name==ImageCatalog.h3ID}
    var canEditImage:Bool {isImage && capabilities?.contains(isVideo ? "图生视频":"图像编辑")==true}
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
    var requiresImage:Bool {isImage && !isVideo && capabilities?.contains("文生图") != true}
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
    var ffmpeg:URL?=nil

    // A single catalog pass shares command discovery. Launches always resolve afresh.
    final class Scan {
        fileprivate var results=[String:ImageRuntime?]()
    }
    static func find(_ kind:String,env:[String:String],user:URL,scan:Scan?=nil,compatible:((URL)->Bool)?=nil)->ImageRuntime? {
        if let scan {
            if scan.results[kind]==nil {
                scan.results.updateValue(find(kind,env:env,user:user),forKey:kind)
            }
            guard let runtime=scan.results[kind] ?? nil else{return nil}
            if compatible?(runtime.python) != false {return runtime}
            // An excluded interpreter is local to this model. Search alternatives without caching the exclusion.
        }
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
        if kind=="ltx-mlx" {
            let managed=user.appendingPathComponent("Library/Application Support/Glimmer/Videos/.venv/bin")
            let search=[managed]+bins
            let candidates=[override("GLIMMER_LTX_CLI")].compactMap{$0}+search.map{$0.appendingPathComponent("ltx-2-mlx")}
            for cli in candidates {
                guard cli.lastPathComponent=="ltx-2-mlx",let root=MLXRuntime.launcherRoot(cli) else{continue}
                let bin=root.appendingPathComponent("bin")
                guard let py=override("GLIMMER_VIDEO_PYTHON") ?? interpreter(bin) ?? interpreter(URL(fileURLWithPath:"/usr/bin")),
                      let ffmpeg=([cli.deletingLastPathComponent(),bin]+search).lazy.map({$0.appendingPathComponent("ffmpeg")}).first(where:executable)
                else{continue}
                return ImageRuntime(python:py,command:cli,kind:kind,ffmpeg:ffmpeg)
            }
            return nil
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
                let installed=((try? fm.contentsOfDirectory(atPath:lib.path)) ?? []).contains { dir in
                    guard dir.hasPrefix("python3.") else{return false}
                    let site=lib.appendingPathComponent(dir+"/site-packages")
                    return ["diffusers","torch","transformers","PIL","safetensors"].allSatisfy({regularSize(site.appendingPathComponent($0+"/__init__.py")) != nil})
                }
                guard installed,compatible?(py) != false else{continue}
                return ImageRuntime(python:py,command:nil,kind:kind)
            }
            return nil
        }
        let names=["qwen21":"qwen-2.1","qwen21-turbo":"qwen-2.1","flux2-klein-4b":"flux2","flux2-klein-9b":"flux2","flux3-klein":"flux3","z-image":"z-image","z-image-turbo":"z-image-turbo"]
        guard let name=kind=="sd" ? "sd-cli":names[kind].map({"mflux-generate-"+$0}) else{return nil}
        let custom=kind=="sd" ? override("GLIMMER_SD_CLI"):nil
        for cli in [custom].compactMap({$0})+bins.map({$0.appendingPathComponent(name)}) {
            guard cli.lastPathComponent==name,let root=MLXRuntime.launcherRoot(cli) else{continue}
            let owner=cli.resolvingSymlinksInPath().deletingLastPathComponent()
            guard let py=preferred ?? interpreter(root.appendingPathComponent("bin")) ?? interpreter(owner) ??
                  (bins+[URL(fileURLWithPath:"/usr/bin")]).lazy.compactMap(interpreter).first else{continue}
            return ImageRuntime(python:py,command:cli,kind:kind)
        }
        return nil
    }
}

enum ImageCatalog {
    // Distilled LTX renders the first stage at half size. A 32-pixel latent
    // stride therefore requires a 64-pixel final grid to avoid silent snapping.
    static func videoSizes(_ metadata:[Object])->[String] {
        let sources=metadata+metadata.flatMap { config in
            ["video_config","transformer","vae"].compactMap{config[$0] as? Object}
        }
        func limit(_ key:String,_ fallback:Int)->Int {
            sources.compactMap{$0[key] as? Int}.filter{$0>0}.reduce(fallback,min)
        }
        let width=limit("max_width",1024),height=limit("max_height",1024),pixels=limit("max_pixels",1024*576)
        let compression=sources.compactMap{$0["spatial_compression_ratio"] as? Int}.first ?? 32
        let patch=metadata.compactMap{($0["transformer"] as? Object)?["patch_size"] as? Int}.first ?? 1
        guard (1...512).contains(compression),(1...32).contains(patch) else{return []}
        let stride=2*compression*patch
        func valid(_ w:Int,_ h:Int)->Bool {
            w>=256 && h>=256 && w<=width && h<=height && w*h<=pixels &&
            w%64==0 && h%64==0 && w%stride==0 && h%stride==0
        }
        typealias Pair=(Int,Int)
        func pair(_ raw:Any)->Pair? {
            let values:[Int]
            if let s=raw as? String,s.utf8.count<=24 {
                let parts=s.components(separatedBy:CharacterSet(charactersIn:"xX×:"))
                guard parts.count==2 else{return nil}
                values=parts.compactMap{Int($0.trimmingCharacters(in:.whitespaces))}
            }else if let obj=raw as? Object {
                values=[obj["width"],obj["height"]].compactMap{$0 as? Int}
            }else{values=raw as? [Int] ?? []}
            guard values.count==2,values.allSatisfy({(1...1024).contains($0)}) else{return nil}
            return (values[0],values[1])
        }
        func list(_ keys:[String])->[Pair]? {
            for source in sources {
                for key in keys {
                    if let items=source[key] as? [Any],!items.isEmpty {return items.prefix(128).compactMap(pair)}
                }
            }
            return nil
        }
        let sizes=list(["supported_resolutions","supported_sizes"])
        let ratios=list(["supported_aspect_ratios"])
        let presets=LocalModel.defaultVideoSizes.compactMap(pair)
        var choices=(sizes ?? presets).filter{w,h in
            valid(w,h) && (ratios?.contains{w*$0.1==h*$0.0} ?? true)
        }
        // Fit missing ratios to the available grid without rounding or inventing fixed sizes.
        if sizes==nil {
            for (a,b) in ratios ?? presets where !choices.contains(where:{$0.0*b==$0.1*a}) {
                for w in Swift.stride(from:width-width%64,through:256,by:-64) where w*b%a==0 {
                    let h=w*b/a
                    if valid(w,h) {choices.append((w,h));break}
                }
            }
        }
        var seen=Set<String>()
        return choices.map{"\($0.0)x\($0.1)"}.filter{seen.insert($0).inserted}
    }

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
    static func inspect(_ location:URL,env:[String:String],user:URL,headers:Catalog.SwitchHeaders?=nil,scan:ImageRuntime.Scan?=nil,
                        probe:((URL,String)->Bool)?=nil)->(LocalModel,ImageRuntime)? {
        let single=location.pathExtension.lowercased()=="safetensors"
        let parent=location.deletingLastPathComponent()
        var name=single ? location.deletingPathExtension().lastPathComponent:location.lastPathComponent
        let cache=single ? parent.deletingLastPathComponent():parent
        if (!single || name.lowercased()=="model"),cache.lastPathComponent=="snapshots",
           let repo=cache.deletingLastPathComponent().lastPathComponent.components(separatedBy:"--").last {name=repo}
        guard !name.isEmpty,!name.hasPrefix("-"),name.count<=200,name.rangeOfCharacter(from:.controlCharacters)==nil,
              Catalog.localItem(location.resolvingSymlinksInPath()) else{return nil}
        if !single,regularSize(location.appendingPathComponent("split_model.json")) != nil {
            // LTX-2.5 distilled MLX pack. Older LTX-2.3 packs need a separate text encoder.
            let prefix=location.resolvingSymlinksInPath().path+"/"
            guard let runtime=ImageRuntime.find("ltx-mlx",env:env,user:user,scan:scan),
                  let cli=runtime.command,let ffmpeg=runtime.ffmpeg,
                  [cli,ffmpeg,runtime.python].allSatisfy({!$0.resolvingSymlinksInPath().path.hasPrefix(prefix)}),
                  let files=try? fm.contentsOfDirectory(atPath:location.path),
                  !files.contains(where:{$0.lowercased().hasSuffix(".py")}) else{return nil}
            let weights=["transformer-distilled","text_encoder","connector","vae_decoder_conv","vae_encoder_conv",
                         "audio_vae","vocoder","spatial_upscaler_x2_v1_0"].map{$0+".safetensors"}
            var bytes:Int64=0,metadata=[Object]()
            for file in ["split_model.json","embedded_config.json","text_encoder_config.json","tokenizer.json"]+weights {
                let url=location.appendingPathComponent(file)
                guard Catalog.localItem(url.resolvingSymlinksInPath()),fm.isReadableFile(atPath:url.path),
                      let size=regularSize(url),size>0,size<=Int64.max-bytes else{return nil}
                if file.hasSuffix(".safetensors") {
                    guard MLXRuntime.tensorNames(in:url,bytes:size,headers:headers)?.isEmpty==false else{return nil}
                }else if file != "tokenizer.json" {
                    guard size<=1024*1024,let data=dict(url) else{return nil}
                    if file != "text_encoder_config.json" {metadata.append(data)}
                }
                bytes+=size
            }
            let sizes=videoSizes(metadata)
            guard !sizes.isEmpty else{return nil}
            var model=LocalModel(backend:.image,name:name,path:location.path,size:bytes,
                                 capabilities:["文生视频","图生视频"],modelFormat:"MLX",imagePipeline:runtime.kind,videoSizes:sizes)
            for info in metadata where model.detectedTags==nil {model.detectImagePrecision(info)}
            return (model,runtime)
        }
        if !single,regularSize(location.appendingPathComponent("diffusion_models/"+h3Denoiser)) != nil {
            let prefix=location.resolvingSymlinksInPath().path+"/"
            guard let runtime=ImageRuntime.find("h3-image",env:env,user:user,scan:scan),let command=runtime.command,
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
        var runtime=preferred.flatMap{ImageRuntime.find($0,env:env,user:user,scan:scan)}
        if runtime==nil && pipelines.contains(type) {
            let root=location.resolvingSymlinksInPath().path+"/"
            runtime=ImageRuntime.find("diffusers",env:env,user:user,scan:scan) { python in
                !python.path.hasPrefix(root) && !python.resolvingSymlinksInPath().path.hasPrefix(root) &&
                    !python.deletingLastPathComponent().resolvingSymlinksInPath().path.hasPrefix(root) &&
                    probe?(python,type) != false
            }
        }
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
                var prefixes=[String:String](),groupKeys=[String:Set<String>]()
                for file in weights {
                    guard let match=file.wholeMatch(of:#/(.*)-(\d{5})-of-(\d{5})\.safetensors/#) else{continue}
                    guard let part=Int(match.2),let total=Int(match.3),part>0,part<=total else{return nil}
                    let prefix=String(match.1)
                    if let group=groups[prefix],group.total != total {return nil}
                    groups[prefix,default:(total,0)].count+=1
                    prefixes[file]=prefix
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
                    // Two filenames can point to the same cached shard. Check within one numbered set.
                    if let prefix=prefixes[file] {
                        guard groupKeys[prefix]?.isDisjoint(with:tensors) != false else{return nil}
                        groupKeys[prefix,default:[]].formUnion(tensors)
                    }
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
        var model=LocalModel(backend:.image,name:name,path:location.path,size:bytes,capabilities:caps,modelFormat:format,
                             imagePipeline:diffusers ? type:kind)
        if !single,LocalModel.quantization(name)==nil {
            let file=location.appendingPathComponent(index?["unet"] != nil ? "unet/config.json":"transformer/config.json")
            if Catalog.localItem(file.resolvingSymlinksInPath()),let size=regularSize(file),size<=1024*1024,let config=dict(file) {
                model.detectImagePrecision(config)
            }
        }
        return (model,runtime)
    }
}
