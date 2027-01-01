import Foundation

@main struct AppleCLITests {
    // The public model ID is the folder name, but mistral.rs serves the full path.
    @MainActor static func checkMistralRS() async throws {
        let home=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("Glimmer 本机 "+UUID().uuidString)
        let domain="local.mooebing.glimmer.mistralrs."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let app=Model(preferences:defaults)
        app.portHome=home
        defaults.set(try freePort(21803,locked:true),forKey:"enginePort")
        defer {
            app.disableRouting()
            if let process=app.process,process.isRunning {process.terminate()}
            defaults.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:home)
        }
        func check(_ ok:Bool,_ reason:String)throws {
            if !ok {throw Issue("mistral.rs \(reason): \(app.phase) \(app.error)")}
        }
        func wait(_ condition:()->Bool)async throws {
            for _ in 0..<400 {
                if !app.error.isEmpty {throw Issue(app.error)}
                if condition(){return}
                try await Task.sleep(for:.milliseconds(25))
            }
            throw Issue("mistral.rs timed out at \(app.phase)")
        }
        let server=#"""
#!/usr/bin/python3
import http.server, json, os, sys
from pathlib import Path
args=sys.argv[1:]
legacy=Path(__file__).with_name('legacy')
if args==['serve','--help']:
    assert not os.getenv('HF_TOKEN') and os.getenv('HF_HUB_OFFLINE')=='1'
    print('Usage: mistralrs serve -m, --model-id <MODEL> --format --host --port --max-model-len --max-seqs --token-source')
    if not legacy.exists(): print('    --no-ui')
    sys.exit(0)
if legacy.exists():
    legacy.with_name('unexpected-launch').touch()
    sys.exit(1)
arg=lambda flag: args[args.index(flag)+1]
assert args[0]=='serve' and arg('--host')=='127.0.0.1' and os.getenv('HF_HUB_OFFLINE')=='1'
assert arg('--format')=='plain' and '--no-ui' in args and arg('--max-seqs')=='1'
assert arg('--token-source')=='none' and not os.getenv('HF_TOKEN') and not os.getenv('HUGGING_FACE_HUB_TOKEN')
assert arg('--max-model-len')=='8192' and int(arg('--port'))!=21803
model=arg('-m')
state=Path(__file__).with_name('state')
def mode(): return state.read_text() if state.exists() else 'loaded'
assert Path(model).is_absolute() and Path(model,'model.safetensors').is_file()
class Handler(http.server.BaseHTTPRequestHandler):
    def answer(self,obj,stream=False):
        raw=obj.encode() if stream else json.dumps(obj).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream' if stream else 'application/json')
        self.send_header('Content-Length',str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        assert self.path=='/v1/models'
        rows=[dict(id='default',status=None),dict(id=model,context_length=8192,status='unloaded' if mode()=='unloaded' else 'loaded')]
        if mode()=='multiple': rows.append(dict(id='other',status='loaded'))
        self.answer(dict(data=rows))
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path.startswith('/v1/models/'):
            assert body=={'model_id':model}
            if self.path=='/v1/models/unload':
                if mode()=='denied':
                    self.send_error(403)
                    return
                state.with_name('unload-attempt').touch()
                if mode()!='busy': state.write_text('unloaded')
                return self.answer(dict(model_id=model,status='unloaded'))
            assert self.path=='/v1/models/status'
            return self.answer(dict(model_id='other' if mode()=='wrong' else model,
                                    status='unloaded' if mode()=='unloaded' else 'loaded',error=None))
        assert self.path=='/v1/chat/completions' and body['model']==model
        content=Path(model).name+': '+body['messages'][-1]['content']
        usage=dict(prompt_tokens=7,completion_tokens=2,total_completion_time_sec=0.125,avg_compl_tok_per_sec=16)
        if body.get('stream'):
            frames=[dict(model=model,choices=[dict(delta=dict(content=content),finish_reason='stop')]),
                    dict(model=model,choices=[],usage=usage)]
            self.answer(''.join('data: '+json.dumps(row)+'\n\n' for row in frames)+'data: [DONE]\n\n',True)
        else:
            self.answer(dict(model=model,choices=[dict(message=dict(role='assistant',content=content))],usage=usage))
http.server.HTTPServer(('127.0.0.1',int(arg('--port'))),Handler).serve_forever()
"""#
        let cli=home.appendingPathComponent("tools/bin/mistralrs")
        let cargo=home.appendingPathComponent(".cargo/bin/mistralrs")
        let library=home.appendingPathComponent("Models")
        let first=library.appendingPathComponent("Mistral-A"),second=library.appendingPathComponent("Mistral-B")
        for folder in [cli.deletingLastPathComponent(),cargo.deletingLastPathComponent(),first,second] {
            try fm.createDirectory(at:folder,withIntermediateDirectories:true)
        }
        try Data(server.utf8).write(to:cli)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
        let config:Object=["model_type":"mistral","architectures":["MistralForCausalLM"],"max_position_embeddings":8192]
        let template=Data(#"{"chat_template":"{% for message in messages %}{{ message.content }}{% endfor %}"}"#.utf8)
        func tensor(_ dtype:String,_ name:String="model.embed_tokens.weight")->Data {
            let bytes=dtype=="F32" ? 4:2
            let header=Data(#"{"\#(name)":{"dtype":"\#(dtype)","shape":[1],"data_offsets":[0,\#(bytes)]}}"#.utf8)
            return withUnsafeBytes(of:UInt64(header.count).littleEndian){Data($0)}+header+Data(count:bytes)
        }
        let weight=tensor("F16")
        for folder in [first,second] {
            try JSONSerialization.data(withJSONObject:config).write(to:folder.appendingPathComponent("config.json"))
            try Data("{}".utf8).write(to:folder.appendingPathComponent("tokenizer.json"))
            try template.write(to:folder.appendingPathComponent("tokenizer_config.json"))
            try weight.write(to:folder.appendingPathComponent("model.safetensors"))
        }
        func found(_ env:[String:String]=[:])->[LocalModel] {
            Catalog.files([],environment:env,userHome:home,useIndex:false).filter{$0.backend == .mistralrs}
        }
        try check(found(["GLIMMER_MISTRALRS":cli.path]).count==2,"explicit CLI not discovered")
        try fm.moveItem(at:cli,to:cargo)
        let files=found()
        guard files.count==2,let a=files.first(where:{$0.name==first.lastPathComponent}),
              let b=files.first(where:{$0.name==second.lastPathComponent}) else{throw Issue("mistral.rs cargo discovery failed")}
        let options=second.appendingPathComponent("config.json")
        let virtual:Object=["id":"default","status":NSNull()]
        try check(Catalog.mistralRows([virtual]).count==1,"standalone default lost")
        let listing=Catalog.mistralRows([virtual,["id":a.path],["id":b.path],["id":"other","alias_of":b.path]])
        try check(listing.compactMap{$0["id"] as? String} == [a.path,b.path],"invalid default filtering")
        var alternate=config
        alternate["architectures"]=["UnsupportedForCausalLM"]
        try JSONSerialization.data(withJSONObject:alternate).write(to:options)
        try check(found().map(\.name)==[a.name],"accepted unrelated architecture")
        alternate["model_type"]="mixtral"
        alternate["architectures"]=["MixtralForCausalLM"]
        try JSONSerialization.data(withJSONObject:alternate).write(to:options)
        try check(found().count==2,"missed Mixtral")
        alternate["model_type"]="mistral3"
        alternate["architectures"]=["Mistral3ForConditionalGeneration"]
        alternate["text_config"]=["model_type":"mistral","max_position_embeddings":8192] as Object
        alternate["vision_config"]=["model_type":"pixtral","image_size":1024] as Object
        try JSONSerialization.data(withJSONObject:alternate).write(to:options)
        try check(found().map(\.name)==[a.name],"accepted Mistral 3 without preprocessor")
        let preprocessor=second.appendingPathComponent("preprocessor_config.json")
        try Data(#"{"image_processor_type":"PixtralImageProcessor"}"#.utf8).write(to:preprocessor)
        try check(!found().contains{$0.name==b.name && $0.capabilities?.contains("视觉")==true},"missing vision weights accepted")
        try tensor("F16","vision_tower.patch.weight").write(to:second.appendingPathComponent("model.safetensors"))
        try check(found().contains{$0.name==b.name && $0.capabilities?.contains("视觉")==true},"missed Mistral 3 vision")
        try weight.write(to:second.appendingPathComponent("model.safetensors"))
        try fm.removeItem(at:preprocessor)
        for key in ["quantization","quantization_config","text_config"] {
            var quantized=config
            let settings=["bits":4,"group_size":64]
            if key=="text_config" {quantized[key]=["quantization_config":settings]}
            else {quantized[key]=settings}
            try JSONSerialization.data(withJSONObject:quantized).write(to:options)
            try check(found().map(\.name)==[a.name],"accepted \(key)")
        }
        try JSONSerialization.data(withJSONObject:config).write(to:options)
        let weights=second.appendingPathComponent("model.safetensors")
        let firstShard=second.appendingPathComponent("model-00001-of-00002.safetensors")
        let lastShard=second.appendingPathComponent("model-00002-of-00002.safetensors")
        let index=second.appendingPathComponent("model.safetensors.index.json")
        let map=["model.embed_tokens.weight":firstShard.lastPathComponent,"lm_head.weight":lastShard.lastPathComponent]
        try fm.moveItem(at:weights,to:firstShard)
        try JSONSerialization.data(withJSONObject:["weight_map":map]).write(to:index)
        for dtype in ["BF16","F32","U16"] {
            try tensor(dtype,"lm_head.weight").write(to:lastShard)
            try check(found().contains{$0.name==b.name} == (dtype != "U16"),"unexpected \(dtype) discovery")
        }
        try fm.removeItem(at:index)
        try fm.removeItem(at:lastShard)
        try fm.moveItem(at:firstShard,to:weights)
        for name in ["config.json","tokenizer.json","tokenizer_config.json","model.safetensors"] {
            let file=second.appendingPathComponent(name),bytes=try Data(contentsOf:file)
            try fm.removeItem(at:file)
            try check(found().map(\.name)==[a.name],"accepted missing \(name)")
            if name != "tokenizer.json" {
                try Data("{}".utf8).write(to:file)
                try check(found().map(\.name)==[a.name],"accepted malformed \(name)")
            }
            try bytes.write(to:file)
        }
        app.portEnvironment=["GLIMMER_MISTRALRS":cargo.path]
        app.models=files
        app.apply(a)
        app.enableRouting()
        let address=app.localAPIURL
        let listed=try await app.json("/models",at:address)
        let ids=(listed["data"] as? [Object] ?? []).compactMap{$0["id"] as? String}
        try check(Set(ids)==Set([a.name,b.name,LANAccess.alias]),"public listing did not use model names")
        func chat(_ item:LocalModel,stream:Bool=false,one:Bool=false,shared:Bool=false)async throws->Int {
            let id=one ? LANAccess.alias:item.name
            let text=#"保留正文 {"model":"original"}"#
            var body:Object=["model":id,"messages":[["role":"user","content":text]],"stream":stream]
            if stream {body["stream_options"]=["include_usage":true]}
            var request=try app.request("/chat/completions",body,at:shared ? app.access?.url:address)
            if shared {
                guard request.url?.host=="127.0.0.1",app.access != nil,let key=await app.shareKeyForCopy() else{throw Issue("Missing loopback share")}
                request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
            }
            request.timeoutInterval=20
            let (data,response)=try await app.session.data(for:request)
            let status=(response as? HTTPURLResponse)?.statusCode ?? 0
            if status==200 {
                let frames:[Data]
                if stream {
                    let lines=String(decoding:data,as:UTF8.self).split(whereSeparator:\.isNewline).filter{$0.hasPrefix("data:")}
                    try check(lines.count==3 && lines.last?.hasSuffix("[DONE]")==true,"lost response frames")
                    frames=lines.dropLast().map{Data($0.dropFirst(5).utf8)}
                }else {frames=[data]}
                var answer=""
                for frame in frames {
                    let obj=try JSONSerialization.jsonObject(with:frame) as? Object
                    try check(obj?["model"] as? String==id,"private model path exposed")
                    let msg=(obj?["choices"] as? [Object])?.first?[stream ? "delta":"message"] as? Object
                    answer+=msg?["content"] as? String ?? ""
                }
                try check(answer==item.name+": "+text,"reply changed or from wrong model")
            }
            return status
        }
        func usage(_ item:LocalModel)->UsageCount {UsageReport(app.usage.rows,period:2,selected:item,models:files).local}
        app.start()
        try await wait{app.phase == .ready}
        guard let original=app.process,original.isRunning else{throw Issue("mistral.rs did not launch")}
        try check(usage(a).calls==0,"warmup counted")
        try check(app.chatName==a.path,"wrong upstream ID")
        try check(await chat(a)==200 && app.actualContext==8192,"initial request failed")
        try await wait{usage(a).calls==1}
        let tokenizer=second.appendingPathComponent("tokenizer_config.json")
        try fm.removeItem(at:tokenizer)
        try check(await chat(b)==503,"stale model accepted")
        try check(original.isRunning && app.selected?.id==a.id && usage(b).calls==0,"failed switch stopped active engine")
        try template.write(to:tokenizer)
        // A different installation accepts serve but cannot suppress its own UI.
        // Probe the executable now, before releasing the current worker.
        try fm.copyItem(at:cargo,to:cli)
        let legacy=cli.deletingLastPathComponent()
        try Data().write(to:legacy.appendingPathComponent("legacy"))
        app.portEnvironment["GLIMMER_MISTRALRS"]=cli.path
        try check(await chat(b)==503,"old CLI accepted")
        try check(original.isRunning && app.selected?.id==a.id && !fm.fileExists(atPath:legacy.appendingPathComponent("unexpected-launch").path),
                  "old CLI started or live model stopped")
        app.portEnvironment["GLIMMER_MISTRALRS"]=cargo.path
        try check(await chat(b,stream:true)==200,"automatic switch failed")
        try await wait{usage(b).calls==1}
        try check(!original.isRunning && app.selected?.id==b.id && app.localAPIURL==address,"unstable switch")
        for item in [a,b] {
            let count=usage(item)
            try check(count.calls==1 && count.input==7 && count.output==2 && count.speed==16,"wrong per-model usage or speed")
        }
        app.setSharing(true)
        try await wait{app.access != nil}
        for stream in [false,true] {
            try check(await chat(b,stream:stream,shared:true)==200,"shared chat failed")
        }
        try await wait{UsageReport(app.usage.rows,period:2,selected:b,models:files).lan.calls==2}
        try check(usage(b).calls==1,"network requests counted as local")
        app.setSharing(false)
        app.stop()
        try await wait{app.phase == .off && app.process==nil}
        try check(await chat(a)==200 && app.selected?.id==a.id,"cold switch failed")
        try await wait{usage(a).calls==2}
        try check(await chat(a,stream:true,one:true)==200 && app.unifiedAccess,"Glimmer One streaming request failed")
        try await wait{usage(a).calls==3}
        try check(usage(a).input==21 && usage(a).output==6,"streamed usage lost or counted twice")
        app.stop()
        try await wait{app.phase == .off && app.process==nil}
        print("mistral.rs HF discovery, offline launch, preflight, switching, JSON/SSE model IDs on loopback + LAN, usage and stop OK")

        // Give a temporary Python fixture its own process name so the real lsof,
        // process ownership and start-time checks run without test-only exceptions.
        let external=Process(),port=try freePort(21833,locked:true)
        let bootstrap=#"""
import os, shutil, sys
from pathlib import Path
root=Path(sys.argv[1]).parent
framework=Path(sys.prefix)
exe=root/'Resources/Python.app/Contents/MacOS/mistralrs'
exe.parent.mkdir(parents=True)
(root/'Python3').symlink_to(framework/'Python3')
shutil.copy(framework/'Resources/Python.app/Contents/MacOS/Python',exe)
os.environ['PYTHONHOME']=str(framework)
os.execv(exe,[str(exe),'-B',*sys.argv[1:]])
"""#
        external.environment=AppleCLI.mistralEnvironment(["PATH":"/usr/bin:/bin"])
        external.executableURL=URL(fileURLWithPath:"/usr/bin/python3")
        external.arguments=["-B","-c",bootstrap,cargo.path,"serve","--host","127.0.0.1","--port",String(port),
                            "--format","plain","-m",a.path,"--max-model-len","8192","--max-seqs","1","--token-source","none","--no-ui"]
        external.standardError=FileHandle.nullDevice
        try external.run()
        defer {if external.isRunning {external.terminate();external.waitUntilExit()}}
        let state=cargo.deletingLastPathComponent().appendingPathComponent("state")
        let attempt=cargo.deletingLastPathComponent().appendingPathComponent("unload-attempt")
        func setState(_ value:String)throws {try Data(value.utf8).write(to:state,options:.atomic)}
        for _ in 0..<40 where external.isRunning {
            if LocalPorts.listeners().engines[port] == .mistralrs {break}
            try await Task.sleep(for:.milliseconds(50))
        }
        try check(LocalPorts.listeners().engines[port] == .mistralrs,"missing external fixture")
        try setState("wrong")
        app.start()
        try await wait{app.phase == .ready}
        try check(app.process==nil && app.borrowed && app.controlledService==nil,"invalid status granted control")
        app.stop()
        try await wait{app.phase == .off}
        try setState("loaded")
        app.start()
        try await wait{app.phase == .ready}
        try check(app.controlledService?.pid==external.processIdentifier && !app.borrowed,"no verified control")
        app.stop(releaseControl:false)
        try await wait{app.phase == .off}
        try check(external.isRunning && !fm.fileExists(atPath:attempt.path),"disconnect unloaded external worker")
        for mode in ["multiple","wrong","denied","busy"] {
            try setState("loaded")
            app.start()
            try await wait{app.phase == .ready}
            try check(app.controlledService != nil,"missing control for "+mode)
            try setState(mode)
            app.stop()
            for _ in 0..<300 where app.phase == .stopping {try await Task.sleep(for:.milliseconds(25))}
            let handled=mode=="busy" ? app.phase == .ready && !app.error.isEmpty:app.phase == .off
            try check(handled && external.isRunning,"ignored "+mode)
            try check(fm.fileExists(atPath:attempt.path)==(mode=="busy"),"unexpected unload for "+mode)
        }
        try setState("loaded")
        app.stop()
        try await wait{app.phase == .off}
        try check(external.isRunning && String(contentsOf:state,encoding:.utf8)=="unloaded","did not unload selected model")
        print("mistral.rs external process identity, single-model control, safe disconnect and unload verification OK")
    }

    @MainActor static func main() async throws {
        #if arch(arm64)
        try await checkMistralRS()
        let home=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("Glimmer 双引擎 "+UUID().uuidString)
        let domain="local.mooebing.glimmer.test."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let app=Model(preferences:defaults)
        app.portHome=home
        defaults.set(try freePort(21801),forKey:"enginePort")
        let bin=home.appendingPathComponent(".local/bin")
        let flag=bin.appendingPathComponent("wrong")
        let worker=bin.appendingPathComponent("worker")
        func workerPID()->pid_t {Int32((try? String(contentsOf:worker,encoding:.utf8)) ?? "") ?? -1}
        defer {
            if let process=app.process,process.isRunning {process.terminate()}
            if workerPID()>1 {kill(workerPID(),SIGKILL)}
            defaults.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:home)
        }
        func write(_ file:URL,_ text:String,executable:Bool=false)throws {
            try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data(text.utf8).write(to:file)
            if executable {try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:file.path)}
        }
        func check(_ valid:Bool,_ detail:String)throws {
            if !valid {throw Issue("Apple CLI: "+detail)}
        }
        func wait(allowError:Bool=false,_ condition:()->Bool) async throws {
            for _ in 0..<200 {
                if !allowError && !app.error.isEmpty {throw Issue(app.error)}
                if condition(){return}
                try await Task.sleep(for:.milliseconds(50))
            }
            throw Issue("Apple CLI timed out at \(app.phase) \(app.error)")
        }
        let server=#"""
#!/usr/bin/python3
import http.server, os, sys, json, subprocess
from pathlib import Path
cli=Path(__file__)
kind=cli.name
args=sys.argv[1:]
if args[:2]==['models','types']:
    assert kind=='basalt'
    for typ in args[2:]:
        if typ=='qwen4': print(typ)
    sys.exit(0)
arg=lambda key: args[args.index(key)+1]
vlm=kind=='mlx_vlm.server'
assert (vlm or args[0]=='serve') and arg('--host')=='127.0.0.1'
assert os.getenv('HF_HUB_OFFLINE')=='1' and os.getenv('TRANSFORMERS_OFFLINE')=='1'
key=os.environ['MLX_VLM_SERVER_API_KEY' if vlm else kind.upper()+'_API_KEY']
assert len(key)>32 and key not in args
name=arg('--model')
if vlm:
    assert os.getenv('MLX_TRUST_REMOTE_CODE')=='false' and not os.getenv('HF_TOKEN')
    assert Path(name,'preprocessor_config.json').is_file() and '--persistent-cache' not in args
    alias=name
elif kind=='basalt':
    assert '--rest' in args and '--no-cloud-fallback' in args and arg('--session-log')=='off'
    assert Path(arg('--model-path'),'config.json').is_file()
    alias='claude-local/'+name.replace('/','--')
else:
    assert '--offline' in args and arg('--max-context')=='8192' and arg('--idle-release')=='off'
    assert '--persistent-cache' not in args and '--cache-dir' not in args
    if '--model-dir' in args:
        assert Path(arg('--model-dir')).exists() and Path(arg('--draft-model'),'model.safetensors').is_file()
        target=Path(arg('--model-dir'))
        sidecar=target.with_name('mmproj-BF16.gguf')
        vision=target.suffix=='.gguf' and sidecar.is_file()
        assert ('--language-only' in args)==(target.suffix=='.gguf' and not vision)
        assert ('--mmproj' in args)==vision
        if vision: assert Path(arg('--mmproj')).samefile(sidecar)
    else:
        assert name=='sample/prepared:Q4' and '--draft-model' not in args
    alias=name
    worker=subprocess.Popen(['/bin/sleep','120'])
    cli.with_name('worker').write_text(str(worker.pid))
seen=False
class Handler(http.server.BaseHTTPRequestHandler):
    def answer(self,data):
        assert self.headers.get('Authorization')=='Bearer '+key
        raw=json.dumps(data,indent=2).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        global seen
        if vlm:
            assert self.path=='/health'
            self.answer(dict(status='healthy',model_ready=seen,loaded_model=name,preload_in_progress=not seen,effective_context_limit=16384))
            seen=True
        elif kind=='basalt':
            assert self.path=='/v1/models/current'
            self.answer(dict(owned_by=kind,id=alias,display_name='wrong' if cli.with_name('wrong').exists() else name,is_ready=seen,effective_context=65536))
            seen=True
        else:
            assert self.path=='/v1/models'
            self.answer(dict(data=[dict(owned_by=kind,id=name,context_length=8192,
                                        reasoning=dict(thinks=True,efforts=['low','high','xhigh'],default='low',off=True))]))
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert body['model']==alias and (kind=='splash' or seen)
        if vlm and body['messages'][-1]['content']!='Hi':
            assert body['messages'][-1]['content'][1]['type']=='image_url'
        assert self.path=='/v1/chat/completions'
        if kind=='splash' and body['messages'][-1]['content']=='hello':
            assert body['reasoning_effort']=='xhigh' and body.get('enable_thinking') is not False
        choice=dict(message=dict(role='assistant',content='ok'))
        if body['messages'][-1]['content']=='limit':
            choice=dict(message=dict(reasoning_content='hidden'),finish_reason='length')
        self.answer(dict(model=alias,choices=[choice],usage=dict(prompt_tokens=7,completion_tokens=2,total_tokens=9)))
http.server.HTTPServer((arg('--host'),int(arg('--port'))),Handler).serve_forever()
"""#
        let library=home.appendingPathComponent("Models")
        let target=library.appendingPathComponent("Qwen4-35B-A3B-4bit")
        let weight="8\0\0\0\0\0\0\0"+#"{"a":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#+"   x"
        for folder in [target,library.appendingPathComponent("unsupported")] {
            let type=folder==target ? "qwen4":"unrecognized"
            try write(folder.appendingPathComponent("config.json"),"{\"model_type\":\"\(type)\",\"max_position_embeddings\":65536}")
            try write(folder.appendingPathComponent("tokenizer.json"),"{}")
            try write(folder.appendingPathComponent("model.safetensors"),weight)
        }
        func field(_ n:Int,_ count:Int=8)->String {String(UnicodeScalar(n)!)+String(repeating:"\0",count:count-1)}
        func ggufFile(_ arch:String,_ text:[String:String],dimension:Int=64)->String {
            func str(_ s:String)->String {field(s.utf8.count)+s}
            var bytes="GGUF"+field(3,4)+field(1)+field(text.count+2)
            bytes+=str(arch=="clip" ? "clip.vision.projection_dim":arch+".embedding_length")+field(4,4)+field(dimension,4)
            bytes+=str("general.architecture")+field(8,4)+str(arch)
            for (k,v) in text {bytes+=str(k)+field(8,4)+str(v)}
            return bytes+str("weight")+field(1,4)+field(1)+field(0,4)+field(0)+String(repeating:"\0",count:64)
        }
        let gguf=ggufFile("qwen4exp",["tokenizer.chat_template":"tools tool_calls enable_thinking"])
        try write(library.appendingPathComponent("Qwen4-35B-A3B-Q4.gguf"),gguf)
        let fake=target.appendingPathComponent("basalt")
        try write(fake,server,executable:true)
        let data=home.appendingPathComponent("独立目录")
        app.portEnvironment=["PATH":target.path,"SPLASH_DATA_DIR":data.path]
        func files()->[LocalModel] {
            Catalog.files([],environment:app.portEnvironment,userHome:home,useIndex:false).filter{$0.appleCLI}
        }
        try check(AppleCLI.executable(.basalt,["BASALT_BIN":fake.path],home) != fake,"trusted model-supplied binary")
        for name in ["basalt","splash"] {try write(bin.appendingPathComponent(name),server,executable:true)}
        try check(files().map(\.backend)==[.basalt],"accepted unavailable Splash draft or unsupported Basalt type")
        let draft=home.appendingPathComponent(".cache/huggingface/hub/models--incoai--Qwen4-35B-A3B-DFlash2/snapshots/abc")
        let draftWeight=draft.appendingPathComponent("model.safetensors")
        try write(draft.appendingPathComponent("config.json"),#"{"model_type":"dflash"}"#)
        try write(draftWeight,weight)
        let manual=Catalog.files([target.path],defaults:false,environment:app.portEnvironment,userHome:home,useIndex:false)
        try check(manual.contains{$0.backend == .splash && $0.splashDraft==draft.path},"manual target missed cached matching draft")
        let mm=library.appendingPathComponent("mmproj-BF16.gguf")
        let projector=ggufFile("clip",["clip.vision.projector_type":"qwen3vl_merger"])
        func pairedGGUF()->LocalModel? {files().first{$0.splashDraft != nil && $0.modelFormat=="GGUF"}}
        let plain=pairedGGUF()!
        try check(plain.ggufProjector==nil && plain.capabilities==["文本","工具","思考"],"text fallback dropped template capabilities")
        for bad in [gguf,ggufFile("clip",["clip.projector_type":"inkling2v"]),
                    ggufFile("clip",["clip.projector_type":"qwen3vl_merger"],dimension:32),String(projector.dropLast(70))] {
            try write(mm,bad)
            try check(pairedGGUF()==plain,"invalid projector")
        }
        try write(mm,projector)
        let second=library.appendingPathComponent("mmproj-F16.gguf")
        try write(second,projector)
        try check(pairedGGUF()==plain,"ambiguous projector")
        try fm.removeItem(at:second)
        let vision=pairedGGUF()!
        let draftPath=vision.splashDraft.map{URL(fileURLWithPath:$0).resolvingSymlinksInPath().path}
        try check(vision.ggufProjector==mm.resolvingSymlinksInPath().path && draftPath==draft.resolvingSymlinksInPath().path &&
                  vision.capabilities==["文本","视觉","工具","思考"],"vision and draft pairing")
        try check(plain.refreshingDisplay(from:vision)==plain,"live refresh credited a projector that has not loaded")
        try fm.removeItem(at:mm)
        let textOnly=try AppleCLI.resolve(vision,app.portEnvironment,home).0
        try check(textOnly.ggufProjector==nil && textOnly.capabilities==plain.capabilities,"launch trusted stale projector")
        try write(mm,projector)
        let root=data.appendingPathComponent("models")
        let dir=root.appendingPathComponent(".resolved/sample")
        let link=root.appendingPathComponent("sample/prepared:Q4")
        var components=Object()
        for part in ["config.json","tokenizer/tokenizer.json","draft/config.json","draft/model.safetensors","target/model.gguf"] {
            let value=part.hasSuffix(".gguf") ? gguf:part.hasSuffix(".safetensors") ? weight:"{}"
            try write(dir.appendingPathComponent(part),value)
            components[part]=["bytes":value.utf8.count]
        }
        let template="tools tool_calls enable_thinking"
        try write(dir.appendingPathComponent("tokenizer/chat_template.jinja"),template)
        components["tokenizer/chat_template.jinja"]=["bytes":template.utf8.count]
        let meta:Object=["version":1,"model":"sample/prepared:Q4","target_format":"gguf","files":components,"vision_format":"none"]
        try JSONSerialization.data(withJSONObject:meta).write(to:dir.appendingPathComponent("model.json"))
        try fm.createDirectory(at:link.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.createSymbolicLink(at:link,withDestinationURL:dir)
        app.models=files()
        try check(app.models.count==4,"missing MLX, GGUF or installed Splash entry")
        try check(app.models.first{$0.name=="sample/prepared:Q4"}?.capabilities==["文本","工具","思考"],"lost prepared model template")
        let basalt=app.models.first{$0.backend == .basalt}!
        let splash=app.models.first{$0.splashDraft != nil}!
        app.select(basalt)
        app.setAutoConnect(true)
        try write(flag,"wrong")
        // Restrict the first discovery to the fixture. Startup must wait for it before
        // loading, and a wrong engine ID must fail without a second automatic attempt.
        app.scan(folder:target.path)
        app.beginLaunch()
        try await wait(allowError:true){!app.scanning && app.phase == .off && !app.error.isEmpty}
        try check(app.hasCatalog && app.error.contains("模型不符"),"accepted a different model")
        try fm.removeItem(at:flag)
        app.error=""
        let restart=Model(preferences:defaults)
        defer {if let process=restart.process,process.isRunning {process.terminate()}}
        restart.portHome=home
        restart.portEnvironment=app.portEnvironment
        restart.beginLaunch()
        try await wait{restart.process?.isRunning==true}
        restart.setAutoConnect(false)
        try await wait{restart.phase == .off && restart.process==nil}
        try check(restart.error.isEmpty,"cancelling an automatic launch reported a launch failure")
        app.setAutoConnect(false)
        app.models=files()
        for model in app.models {
            app.select(model)
            app.context=8
            app.start()
            try await wait{app.phase == .ready}
            try check(app.actualContext==(model.backend == .basalt ? 65536:8192),"wrong effective context")
            func usage()->UsageCount {UsageReport(app.usage.rows,period:2,selected:app.selected,models:app.models).local}
            try check(usage().calls==0,"billed warmup")
            var body:Object=["model":model.name,"messages":[["role":"user","content":"hello"]],"stream":false]
            if model.backend == .splash {
                try check(app.selected?.effortOptions==["low","high","xhigh"] && app.reasoningEffort=="low","Live Splash declaration")
                app.setReasoningEffort("xhigh",for:model)
                body["reasoning_effort"]="none"
                body["enable_thinking"]=false
            }
            _=try await app.json("/v1/chat/completions",body,at:app.endpoint)
            try await wait{usage().calls==1}
            try check(usage().input==7 && usage().output==2,"lost usage")
            if model.backend == .basalt {
                app.draft="plain";app.send()
                try await wait{!app.generating}
                try check(app.turns.last?["content"]=="ok" && usage().calls==2,"lost multi-line JSON reply")
                app.draft="limit";app.send()
                try await wait(allowError:true){!app.generating}
                try check(app.error.contains("输出上限") && app.turns.count==2 && app.draft=="limit","unexpected reasoning text or limit notice")
                try check(usage().calls==3 && usage().output==6,"lost usage for exhausted reasoning budget")
                app.error=""
                try fm.removeItem(at:draftWeight)
                app.select(splash)
                try await wait(allowError:true){!app.error.isEmpty}
                try check(app.phase == .ready && app.selected==basalt,"stopped live model before rechecking draft")
                try write(draftWeight,weight)
                app.error=""
            }
            app.stop()
            try await wait{app.phase == .off}
            if model.backend == .splash {
                let pid=workerPID()
                try await wait{pid>1 && kill(pid,0) != 0}
                try fm.removeItem(at:worker)
            }
        }
        try fm.removeItem(at:dir.appendingPathComponent("target/model.gguf"))
        try check(files().count==3,"missing installed weight accepted")
        let vlm=library.appendingPathComponent("Fixture-VL-4bit")
        try write(vlm.appendingPathComponent("config.json"),#"{"model_type":"fixture_vl","vision_config":{},"text_config":{}}"#)
        try write(vlm.appendingPathComponent("tokenizer.json"),"{}")
        try write(vlm.appendingPathComponent("preprocessor_config.json"),#"{"image_processor_type":"Fixture"}"#)
        let tower=#"{"model.visual.blocks.0.weight":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#
        try write(vlm.appendingPathComponent("model.safetensors"),field(tower.utf8.count)+tower+"x")
        try write(bin.appendingPathComponent("mlx_vlm.server"),server,executable:true)
        try write(home.appendingPathComponent(".local/lib/python3.12/site-packages/mlx_vlm/models/fixture_vl/__init__.py"),"# fixture")
        app.scan(folder:vlm.path)
        try await wait{!app.scanning}
        guard let visual=app.models.first(where:{$0.name==vlm.lastPathComponent}) else{throw Issue("missing VLM")}
        try check(visual.engineLabel == .vlm && visual.capabilityLabels.contains("视觉"),"VLM engine label")
        app.select(visual)
        app.start()
        try await wait{app.phase == .ready}
        try check(app.actualContext==16384 && app.chatName==visual.path,"MLX-VLM health or private model path \(app.chatName) \(app.actualContext ?? -1) vs \(visual.path)")
        let content:[Object]=[["type":"text","text":"test"],["type":"image_url","image_url":["url":"data:image/png;base64,iVBORw0KGgo="]]]
        let body:Object=["model":visual.name,"messages":[["role":"user","content":content] as Object],"stream":false]
        let result=try await app.json("/v1/chat/completions",body,at:app.endpoint)
        try check(result["model"] as? String==visual.name,"private model path leaked")
        app.stop()
        try await wait{app.phase == .off}
        print("Basalt, Splash and MLX-VLM discovery, authenticated readiness, local API usage and worker cleanup OK")
        #endif
    }
}
