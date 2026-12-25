import Foundation

@main struct AppleCLITests {
    @MainActor static func main() async throws {
        #if arch(arm64)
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
assert args[0]=='serve' and arg('--host')=='127.0.0.1'
assert os.getenv('HF_HUB_OFFLINE')=='1' and os.getenv('TRANSFORMERS_OFFLINE')=='1'
key=os.environ[kind.upper()+'_API_KEY']
assert len(key)>32 and key not in args
name=arg('--model')
if kind=='basalt':
    assert '--rest' in args and '--no-cloud-fallback' in args and arg('--session-log')=='off'
    assert Path(arg('--model-path'),'config.json').is_file()
    alias='claude-local/'+name.replace('/','--')
else:
    assert '--offline' in args and arg('--max-context')=='8192' and arg('--idle-release')=='off'
    if '--model-dir' in args:
        assert Path(arg('--model-dir')).exists() and Path(arg('--draft-model'),'model.safetensors').is_file()
        assert ('--language-only' in args)==arg('--model-dir').endswith('.gguf')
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
        if kind=='basalt':
            assert self.path=='/v1/models/current'
            self.answer(dict(owned_by=kind,id=alias,display_name='wrong' if cli.with_name('wrong').exists() else name,is_ready=seen,effective_context=65536))
            seen=True
        else:
            assert self.path=='/v1/models'
            self.answer(dict(data=[dict(owned_by=kind,id=name,context_length=8192)]))
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert body['model']==alias and (kind!='basalt' or seen)
        assert self.path=='/v1/chat/completions'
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
        let gguf="GGUF"+field(3,4)+field(1)+field(1)+field(20)+"general.architecture"+field(8,4)+field(5)+"qwen4"+String(repeating:"\0",count:64)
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
        let root=data.appendingPathComponent("models")
        let dir=root.appendingPathComponent(".resolved/sample")
        let link=root.appendingPathComponent("sample/prepared:Q4")
        var components=Object()
        for part in ["config.json","tokenizer/tokenizer.json","draft/config.json","draft/model.safetensors","target/model.gguf"] {
            let value=part.hasSuffix(".gguf") ? gguf:part.hasSuffix(".safetensors") ? weight:"{}"
            try write(dir.appendingPathComponent(part),value)
            components[part]=["bytes":value.utf8.count]
        }
        let meta:Object=["version":1,"model":"sample/prepared:Q4","target_format":"gguf","files":components]
        try JSONSerialization.data(withJSONObject:meta).write(to:dir.appendingPathComponent("model.json"))
        try fm.createDirectory(at:link.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.createSymbolicLink(at:link,withDestinationURL:dir)
        app.models=files()
        try check(app.models.count==4,"missing MLX, GGUF or installed Splash entry")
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
            let body:Object=["model":model.name,"messages":[["role":"user","content":"hello"]],"stream":false]
            _=try await app.json("/v1/chat/completions",body,at:app.endpoint)
            try await wait{usage().calls==1}
            try check(usage().input==7 && usage().output==2,"lost usage")
            if model.backend == .basalt {
                app.draft="plain";app.send()
                try await wait{!app.generating}
                try check(app.turns.last?["content"]=="ok" && usage().calls==2,"lost multi-line JSON reply")
                app.draft="limit";app.send()
                try await wait(allowError:true){!app.generating}
                try check(!app.error.isEmpty && app.turns.count==2 && app.draft=="limit","unexpected reasoning text")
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
        print("Basalt and Splash offline CLI discovery, preflight, authenticated readiness, local API usage and worker cleanup OK")
        #endif
    }
}
