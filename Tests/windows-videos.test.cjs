'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const os=require('node:os');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {execFileSync}=require('node:child_process');
const {Backend}=require('../Windows/backend.cjs');
const {alias,openLocal}=require('../Windows/lan.cjs');
const media=require('../Windows/images.cjs');
const {videoRoute:video,routes:[picture]}=media,chat='/v1/chat/completions';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// Structural MP4 sample with a 64-bit mdat box. UI tests exercise actual video decoding.
const mp4=Buffer.from('000000106674797069736f6d00000001000000096d6f6f7600000000016d6461740000000000000011ff','hex').toString('base64');
test('图片和视频响应保留经校验的缓存命中量，客户端与本机统计一致',()=>{
    for (const [route,b64_json] of [[picture,png],[video,mp4]]) {
        for (const cached of [3,0,11,undefined]) {
            const usage={input_tokens:10,output_tokens:4,input_tokens_details:{cached_tokens:cached}};
            const {body,counts}=media.result({data:[{b64_json}],usage},4,route);
            assert.equal(body.usage.prompt_tokens_details?.cached_tokens,cached===11?undefined:cached);
            assert.equal(body.usage.prompt_tokens,10);
            assert.equal(body.usage.total_tokens,14);
            assert.deepEqual([counts.input,counts.cache,counts.output],cached===3?[7,3,4]:[10,0,4]);
        }
    }
});
const post=(base,route,fields={},key,signal)=>fetch(base+route,{method:'POST',signal,
    headers:{'Content-Type':'application/json',...(key && {Authorization:'Bearer '+key})},
    body:JSON.stringify({model:alias,prompt:'scene',...fields})});
function folder(t) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-video-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    return dir;
}
function checkpoint(root,name,kind='LTXPipeline') {
    const dir=path.join(root,name);
    const index={_class_name:kind,scheduler:['diffusers','Scheduler'],tokenizer:['transformers','Tokenizer']};
    const file=(rel,data)=>{
        const dest=path.join(dir,rel);
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,data);
        return dest;
    };
    file('scheduler/scheduler_config.json','{}');
    file('tokenizer/tokenizer.json','{}');
    const parts=['transformer','text_encoder','vae'];
    if (kind==='LTX2Pipeline') parts.push('vocoder','audio_vae','connectors');
    for (const part of parts) {
        index[part]=[part==='text_encoder'?'transformers':'diffusers','Weight'];
        file(part+'/config.json','{}');
        const header=Buffer.from(JSON.stringify({w:{data_offsets:[0,4],shape:[1],dtype:'F32'}}));
        const n=Buffer.alloc(8);
        n.writeBigUInt64LE(BigInt(header.length));
        file(part+'/model.safetensors',Buffer.concat([n,header,Buffer.alloc(4)]));
    }
    return file('model_index.json',JSON.stringify(index));
}
test('扫描不导入生成管线，启动前按具体模型跳过过旧的 Diffusers 环境',
    {skip:process.platform==='win32'?'该隔离脚本使用 Unix 解释器入口':false},async t=>{
    const home=folder(t);
    function environment(folder,supports) {
        const exe=path.join(home,folder,'python.exe');
        fs.mkdirSync(path.dirname(exe),{recursive:true});
        fs.writeFileSync(exe,`#!/bin/sh
test "$1" = "-I" && test "$2" = "-B" || exit 1
test "$3" = "-c" && exit 0
test "$4" = "--probe" && test "$5" = "${supports}" || exit 1
echo GLIMMER_PIPELINE_OK
`,{mode:0o700});
        return exe;
    }
    const first=environment('first','LTXPipeline'),second=environment('second','LTX2Pipeline');
    const env={GLIMMER_VIDEO_PYTHON:first,GLIMMER_IMAGE_PYTHON:second};
    const a=await media.inspect(checkpoint(home,'Film','LTXPipeline'));
    const b=await media.inspect(checkpoint(home,'NewFilm','LTX2Pipeline'));
    assert.equal((await media.runtime(home,env,media.runtimeKey(b))).exe,first);
    const backend=new Backend({home,env,dataDir:path.join(home,'data')});
    t.after(()=>backend.invoke('quit'));
    const resolve=item=>backend.resolveEngine(item,new AbortController().signal);
    assert.equal((await resolve(a)).exe,first);
    assert.equal((await resolve(b)).exe,second);
    const unsafe=environment('NewFilm/.venv','LTX2Pipeline');
    const alternate={GLIMMER_VIDEO_PYTHON:unsafe,GLIMMER_IMAGE_PYTHON:second};
    for (const target of [{path:b.path},b])
        assert.equal((await media.runtime(home,alternate,media.runtimeKey(b),undefined,target)).exe,second);
    await assert.rejects(media.runtime(home,env,media.runtimeKey(b),AbortSignal.abort(),b),{name:'AbortError'});
    fs.unlinkSync(second);
    await assert.rejects(resolve(b),/Diffusers/);
});
test('视频模型识别需要完整分量，独立记住时长和分辨率',async t=>{
    const home=folder(t),index=checkpoint(home,'LTX-2.5','LTX2Pipeline');
    const item=await media.inspect(index);
    assert(media.video(item));
    assert.deepEqual(item.capabilities,['文生视频','图生视频']);
    assert.equal(media.runtimeKey(item),'ltx-diffusers');
    assert.equal(item.imageLimit,1);
    const opts={home,dataDir:path.join(home,'data'),env:{}};
    const b=new Backend(opts);
    b.apply(item,false);
    assert.deepEqual(b.s.imageSettings,{size:'704x448',seconds:3});
    await b.invoke('imageSettings',{id:item.id,seconds:5,size:'512x320'});
    await b.invoke('quit');
    const restored=new Backend(opts);
    restored.apply(item,false);
    assert.deepEqual(restored.s.imageSettings,{size:'512x320',seconds:5});
    assert.deepEqual(restored.mediaDefaults(item),restored.s.imageSettings);
    await restored.invoke('quit');
    fs.unlinkSync(path.join(item.path,'audio_vae/model.safetensors'));
    assert.equal(await media.inspect(index),undefined);
    const original=checkpoint(home,'LTX-Video');
    assert(media.video(await media.inspect(original)));
    fs.unlinkSync(path.join(home,'LTX-Video/tokenizer/tokenizer.json'));
    assert.equal(await media.inspect(original),undefined);
});
test('按模型筛选视频尺寸，保留可用的旧设置，按请求比例选择兼容模型',async t=>{
    const home=folder(t),index=checkpoint(home,'LTX-Video');
    const write=(file,value)=>fs.writeFileSync(path.join(home,'LTX-Video',file),JSON.stringify(value));
    const regular=await media.inspect(index);
    const rules=require('../Resources/ModelRules.json');
    assert.deepEqual(regular.videoSizes,rules.videoSizes);
    write('transformer/config.json',{max_width:512,max_height:512});
    assert((await media.inspect(index)).videoSizes.includes('512x512'));
    write('transformer/config.json',{max_width:768,supported_aspect_ratios:['16:9','1:1','7:4']});
    assert.deepEqual((await media.inspect(index)).videoSizes,['576x576','512x288','672x384']);
    write('transformer/config.json',{supported_resolutions:['512x512','704x480','512x512',[640,512],
        {width:576,height:1024},'1024x1024','bad']});
    write('model_index.json',{...JSON.parse(fs.readFileSync(index)),supported_aspect_ratios:['5:4','9:16','22:15']});
    write('vae/config.json',{spatial_compression_ratio:64});
    const film=await media.inspect(index);
    assert.deepEqual(film.videoSizes,['640x512','576x1024']);
    const settings=media.savedOptions({size:'704x448',seconds:4},film);
    assert.deepEqual(settings,{size:'640x512',seconds:4});
    assert.equal(media.chatPayload(film,settings,{prompt:'test'}).size,'640x512');
    assert.throws(()=>media.chatPayload(film,settings,{prompt:'test',size:'704x448'}));
    write('vae/config.json',{patch_size:4,spatio_temporal_scaling:[true,true,true,false]});
    assert.deepEqual((await media.inspect(index)).videoSizes,['704x480','640x512','576x1024']);
    write('transformer/config.json',{supported_sizes:['704x481']});
    assert.equal(await media.inspect(index),undefined);
    const other={...regular,id:'other',name:'other'};
    const state={selected:film,one:true,models:[film,other],recent:[]};
    const calls=[];
    const stop=await openLocal({port:0,snapshot:()=>state,activate:async item=>{calls.push(item.id);throw Error();}});
    t.after(stop);
    const base='http://127.0.0.1:'+stop.port;
    await post(base,video,{size:'1024x576'});
    await post(base,video,{size:'1024x576',video_model:film.name});
    await post(base,video,{size:'640x512'});
    assert.deepEqual(calls,[other.id,film.id]);
});
test('视频参数、MP4 内容和大小在派发与计量前验证',()=>{
    const body={model:'clip',prompt:'hi'};
    const payload=extra=>media.payload({...body,...extra},'clip',video,'video');
    assert.deepEqual(payload({image:'data:image/png;base64,'+png}),{...body,image:png,size:'704x448',seconds:3});
    for (const bad of [{seconds:'1'},{seconds:true},{seconds:0},{seconds:6},{seconds:2.5},{size:'auto'},
        {size:'1024x1024'},{image:'file:///tmp/a'},{images:[png]},{image:mp4},{n:2},{steps:1},{prompt:' '},
        {output_path:'x'},{model:'other'},{response_format:'url'}]) assert.throws(()=>payload(bad));
    assert.throws(()=>media.payload(body,'clip',video,'strength'));
    assert.throws(()=>media.payload(body,'clip',picture,'video'));
    const result=b64_json=>media.result({data:[{b64_json}]},4,video);
    assert.equal(result(mp4).counts.imageSeconds,4);
    const truncated=Buffer.from(mp4,'base64').subarray(0,-1);
    const oversized=Buffer.from(mp4,'base64');
    oversized.writeUInt32BE(1,33);
    for (const invalid of [truncated,oversized,Buffer.alloc(32*1024**2+1)])
        assert.throws(()=>result(invalid.toString('base64')));
    assert.throws(()=>result(png));
    assert.throws(()=>result(mp4+'!'));
});
test('同名文本、图片和视频按接口区分，重复视频名称和无效提示不触发启动',async t=>{
    const name='same',text={id:'txt',name,backend:'GGUF',modelName:'qwen4-35b',maxContext:4096},image={id:'pic',name,backend:'Diffusers',imageMode:'both'};
    const film={...image,id:'vid',imageMode:'video'};
    const state={selected:film,one:true,models:[text,image,film],recent:[]};
    const calls=[];
    const server=await openLocal({port:0,snapshot:()=>state,activate:async item=>{calls.push(item.id);throw Error();}});
    t.after(server);
    const base='http://127.0.0.1:'+server.port;
    const catalog=await (await fetch(base+'/v1/models')).json();
    assert.deepEqual(catalog.data.map(m=>m.output_modalities),Array(2).fill(['text','image','video']));
    assert.equal(catalog.data[1].name,'Qwen4 35B');
    assert.equal(catalog.data[1].max_context,4096);
    assert.equal(catalog.data[1].capabilities.chat_vision,false);
    assert.deepEqual(catalog.glimmer.routes.image_generation,{path:'/images/generations',selector:'image_model'});
    assert.deepEqual(catalog.glimmer.routes.video_generation,{path:'/videos/generations',selector:'video_model'});
    state.selected=text;
    for (const route of [chat,picture,video]) await post(base,route,{model:name,...(route===chat && {messages:[{role:'user',content:'hi'}]})});
    assert.deepEqual(calls,['txt','pic','vid']);
    state.models.push({...film,id:'duplicate'});
    await post(base,video,{video_model:name});
    await post(base,video,{model:name});
    await post(base,chat,{video_model:name,messages:[{role:'user',content:'hi'}]});
    assert.equal(calls.length,3);
});

test('慢速媒体上传先占名额，超额请求不唤醒模型，断开后释放且查询不受阻',{timeout:8000},async t=>{
    const pic={id:'p',name:'pic',backend:'Diffusers',imageMode:'both'};
    const calls=[];
    const close=await openLocal({port:0,snapshot:()=>({selected:pic,models:[pic],one:true,ready:true,recent:[]}),
        activate:async item=>{calls.push(item.id);throw Error('probe');}});
    const base='http://127.0.0.1:'+close.port,uploads=[];
    t.after(()=>{for (const req of uploads) req.destroy();close();});
    for (let i=0;i<4;i++) {
        const req=http.request(base+picture,{method:'POST',agent:false,
            headers:{Expect:'100-continue','Content-Type':'application/json','Content-Length':4096}});
        req.on('error',()=>{});
        uploads.push(req);
        const ready=once(req,'continue');
        req.flushHeaders();
        await ready;
        req.write('{');
    }
    assert.equal((await post(base,picture)).status,429);
    assert.deepEqual(calls,[]);
    assert.equal((await fetch(base+'/v1/models')).status,200);
    for (const req of uploads) req.destroy();
    for (let n=0;n<100 && close.pending();n++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(close.pending(),false);
    assert.equal((await post(base,picture)).status,502);
    assert.deepEqual(calls,['p']);
});

test('One 同模型并发继续共用加载，等待切换可取消且队列有上限',{timeout:8000},async t=>{
    const text={id:'a',backend:'GGUF',name:'text'},pic={id:'b',name:'org/pic',backend:'Diffusers',imageMode:'both'};
    const models=[text,pic],state={selected:text,one:true,models,recent:[],ready:false};
    const gate=Promise.withResolvers(),started=Promise.withResolvers(),calls=[];
    const stop=await openLocal({port:0,snapshot:()=>state,activate:async item=>{
        calls.push(item.id);
        if (item===text) {if (calls.length===2) started.resolve();await gate.promise;}
        throw Error('probe');
    }});
    t.after(()=>{gate.resolve();stop();});
    const base='http://127.0.0.1:'+stop.port;
    const detail=await fetch(base+'/v1/models/org%2Fpic');
    assert.equal((await detail.json()).id,pic.name);
    const msg={messages:[{role:'user',content:'hold'}]};
    const first=post(base,chat,msg),second=post(base,chat,msg);
    await started.promise;
    const abort=new AbortController();
    const pending=signal=>fetch(base+picture,{method:'POST',signal,headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:alias,prompt:'picture'})});
    const cancelled=pending(abort.signal).catch(e=>e.name);
    const waiting=pending();
    try {
        await new Promise(resolve=>setTimeout(resolve,50));
        assert.deepEqual(calls,['a','a']);
        const overflow=await pending(AbortSignal.timeout(2000));
        assert.equal(overflow.status,429);
        abort.abort();
        assert.equal(await cancelled,'AbortError');
        await new Promise(resolve=>setTimeout(resolve,30));
    } finally {gate.resolve();}
    await Promise.all([first,second,waiting]);
    assert.deepEqual(calls,['a','a','b']);
});

// Real backend, private child processes, loopback HTTP and session files. Only the GPU workers and NIC are fixtures.
test('One 本机和授权网络三类切换、按需启动、休眠唤醒、会话与单模型共享隔离',async t=>{
    // Do not let the test host's real memory pressure decide which film wakes.
    const memory=t.mock.method(os,'freemem',()=>Math.floor(os.totalmem()/2));
    const home=folder(t),dir=path.join(home,'models');
    checkpoint(dir,'Film-A');
    checkpoint(dir,'Film-B','LTX2Pipeline');
    checkpoint(dir,'Picture','QwenImagePipeline');
    const python=execFileSync(process.platform==='win32'?'python':'python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
    const worker=path.join(home,'fake.py');
    fs.writeFileSync(worker,`
import os, sys, json, http.server, threading
def arg(name): return sys.argv[sys.argv.index('--'+name)+1]
model=arg('id')
is_video=arg('kind')=='ltx-diffusers'
assert is_video==model.startswith('Film')
class Server(http.server.BaseHTTPRequestHandler):
    def send(self, obj):
        assert self.headers.get('Authorization')=='Bearer '+os.environ['GLIMMER_IMAGE_KEY']
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(obj).encode())
    def do_GET(self): self.send({'data':[{'id':model}]})
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert self.path==('${video}' if is_video else '${picture}')
        assert body['model']==model and not {'image_model','video_model'}.intersection(body)
        if is_video:
            assert body['seconds']==(2 if model=='Film-B' else 3)
            assert body['size']=='704x448'
            assert not body.get('image') or body['image']=='${png}'
            assert set(body)<=set(('model','prompt','seconds','size','image'))
        self.send({'data':[{'b64_json':'${mp4}' if is_video and body['prompt']!='broken' else '${png}'}],
                   'usage':{'prompt_tokens':12,'completion_tokens':5,'prompt_tokens_details':{'cached_tokens':4}}})
assert arg('port')=='0'
httpd=http.server.HTTPServer(('127.0.0.1',0),Server)
sys.stdout.buffer.write(b"GLIMMER_PORT=%05d\\n" % httpd.server_port)
sys.stdout.flush()
threading.Thread(target=httpd.serve_forever, daemon=True).start()
sys.stdin.buffer.read()
httpd.server_close()
`);
    t.mock.method(media,'runtime',async (_home,_env,kind)=>({exe:python,kind:kind==='Diffusers'?'diffusers':kind}));
    const script=media.script;
    media.script=worker;
    t.after(()=>{media.script=script;});
    let hold;
    const textServer=http.createServer(async (req,res)=>{
        req.resume();
        if (req.url===chat && hold) {
            hold.started.resolve();
            await hold.done.promise;
        }
        res.end(JSON.stringify(req.url==='/v1/models'?{data:[{id:'text'}]}:
            {choices:[{message:{content:'ok'}}],usage:{prompt_tokens:2,completion_tokens:1}}));
    });
    textServer.listen(0,'127.0.0.1');
    await once(textServer,'listening');
    t.after(()=>textServer.close());
    const address='192.168.77.1';
    t.mock.method(os,'networkInterfaces',()=>({Ethernet:[{address,netmask:'255.255.255.0',internal:false}]}));
    const listen=http.Server.prototype.listen;
    t.mock.method(http.Server.prototype,'listen',function(options){
        if (options.host!==address) return listen.apply(this,arguments);
        this.prependListener('connection',socket=>Object.defineProperty(socket,'remoteAddress',{value:'192.168.77.2'}));
        return listen.call(this,0,'127.0.0.1');
    });
    const keys=[];
    const b=new Backend({home,dataDir:path.join(home,'data'),env:{},ports:{ollama:49491,studio:49492,internal:49493},
        safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from([keys.push(s)]),decryptString:b=>keys[b[0]-1]}});
    t.after(async()=>b.invoke('quit'));
    await b.invoke('addFolder',dir);
    assert.equal(b.s.models.length,3,b.s.error);
    const added=await b.invoke('addService',textServer.address().port);
    assert(added.addedService,added.error);
    const local=b.s.endpoint;
    const film=b.s.models.find(m=>m.name==='Film-B');
    b.imageSettings.set(film.id,{seconds:2,size:'704x448'});
    const msg={messages:[{role:'user',content:'hi'}]};
    assert.equal((await post(local,chat,msg)).status,200,b.s.error);
    assert(b.s.unifiedAccess);
    // OpenCode can start an asynchronous image tool while a chat response is still streaming.
    hold={started:Promise.withResolvers(),done:Promise.withResolvers()};
    const textRequest=post(local,chat,msg);
    await hold.started.promise;
    const imageRequest=post(local,picture);
    try {
        const first=await Promise.race([imageRequest,new Promise(resolve=>setTimeout(resolve,80))]);
        assert.equal(first?.status,undefined,'A valid background One tool should wait for the chat response');
        assert.equal(b.s.selected.name,'text');
    } finally {hold.done.resolve();hold=null;}
    assert.equal((await textRequest).status,200);
    assert.equal((await imageRequest).status,200,b.s.error);
    assert.equal(b.s.selected.name,'Picture');
    assert.equal((await post(local,video,{image_model:'Picture'})).status,400);
    assert.equal((await post(local,video,{seconds:31})).status,400);
    assert.equal(b.s.selected.name,'Picture');
    const response=await post(local,'/videos/generations',{video_model:film.name,image:png});
    assert.equal(response.status,200,b.s.error);
    const videoResult=await response.json();
    assert.equal(videoResult.data[0].b64_json,mp4);
    assert.equal(videoResult.usage.prompt_tokens_details.cached_tokens,4);
    assert.equal(b.usage.snapshot(film).periods[0].local.cache,4);
    assert.equal(b.s.selected.id,film.id);
    const sent=await b.invoke('send',{prompt:'scene',image:'data:image/png;base64,'+png});
    assert.equal(sent.turns.length,3,sent.error);
    assert(sent.turns[2].video);
    assert.equal((await b.album.read(sent.turns[2].imageID)).toString('base64'),mp4);
    const session=b.album.dir;
    await b.invoke('clear');
    assert(!fs.existsSync(session));
    assert.equal((await post(local,video,{prompt:'broken'})).status,502);
    assert.equal(b.usage.snapshot(film).periods[0].local.images,2);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    assert(b.s.sleeping);
    assert.equal((await post(local,video)).status,200);
    assert(!b.s.sleeping && b.s.selected.id===film.id);
    assert.equal((await post(local,chat,msg)).status,200);
    assert.equal(b.s.selected.name,'text');
    assert.equal(b.s.endpoint,local);
    await b.invoke('oneShare',true);
    assert(b.s.oneSharing,b.s.oneShareError);
    const listener=b.lan,key=b.shareKey(true),remote='http://127.0.0.1:'+listener.server.address().port;
    const getList=async(base,key)=>(await (await fetch(base+'/v1/models',{headers:{Authorization:'Bearer '+key}})).json()).data;
    const [one]=await getList(remote,key);
    assert(one.capabilities.video_generation);
    assert.deepEqual(one.output_modalities,['text','image','video']);
    assert.equal((await post(remote,video,{},'bad')).status,401);
    assert.equal((await post(remote,video,{video_model:'missing'},key)).status,404);
    assert.equal((await post(remote,video,{video_model:'Picture'},key)).status,404);
    for (const [route,body] of [[video,{model:film.name}],[video,{video_model:' '}],[picture,{video_model:film.name}],
        [chat,{...msg,video_model:film.name}],[video,{image:'https://invalid'}]])
        assert.equal((await post(remote,route,body,key)).status,400);
    assert.equal(b.s.selected.name,'text');
    // A cancelled preflight must not make the next caller race the unfinished switch.
    const probe=Promise.withResolvers(),resume=Promise.withResolvers(),resolveEngine=b.resolveEngine.bind(b);
    const gated=t.mock.method(b,'resolveEngine',async (...args)=>{
        probe.resolve();
        await resume.promise;
        return resolveEngine(...args);
    });
    const abortProbe=new AbortController();
    const switching=post(local,picture,{},undefined,abortProbe.signal).catch(error=>error.name);
    await probe.promise;
    let retry;
    try {
        abortProbe.abort();
        assert.equal(await switching,'AbortError');
        for (let i=0;i<100 && b.activating?.wanted();i++) await new Promise(done=>setTimeout(done,10));
        assert.equal(b.activating?.wanted(),false);
        retry=post(remote,chat,msg,key);
        const early=await Promise.race([retry,new Promise(resolve=>setTimeout(resolve,80))]);
        assert.equal(early?.status,undefined,'Cancelled activation raced the next caller');
    } finally {resume.resolve();gated.mock.restore();}
    assert.equal((await retry).status,200);
    assert.equal(b.s.selected.name,'text');
    // Both transports must share the switch decision, including the reverse direction.
    for (const incomingLAN of [true,false]) {
        hold={started:Promise.withResolvers(),done:Promise.withResolvers()};
        const active=post(incomingLAN ? local:remote,chat,msg,incomingLAN ? undefined:key);
        await hold.started.promise;
        let queued;
        try {
            const target=incomingLAN ? remote:local,secret=incomingLAN ? key:undefined;
            const abort=new AbortController();
            const cancelled=post(target,picture,{},secret,abort.signal).catch(error=>error.name);
            const waitForQueue=async size=>{
                for (let n=0;n<100 && b.oneJobs.waiting.length!==size;n++) await new Promise(done=>setTimeout(done,10));
                assert.equal(b.oneJobs.waiting.length,size);
            };
            await waitForQueue(1);
            abort.abort();
            assert.equal(await cancelled,'AbortError');
            await waitForQueue(0);
            queued=post(target,picture,{},secret);
            await waitForQueue(1);
            const early=await Promise.race([queued,new Promise(resolve=>setTimeout(resolve,80))]);
            assert.equal(early?.status,undefined,'One must not fail or interrupt a running request across transports');
            assert.equal(b.s.selected.name,'text');
            assert.equal((await getList(remote,key)).length,1);
        } finally {hold.done.resolve();hold=null;}
        assert.equal((await active).status,200);
        assert.equal((await queued).status,200,b.s.error);
        assert.equal(b.s.selected.name,'Picture');
        assert.equal((await post(local,chat,msg)).status,200);
    }
    assert.equal((await post(remote,video,{},key)).status,200,b.s.error);
    assert.equal(b.s.selected.id,film.id);
    const remoteImage=await post(remote,picture,{},key);
    assert.equal(remoteImage.status,200,b.s.error);
    assert.equal((await remoteImage.json()).usage.prompt_tokens_details.cached_tokens,4);
    const networkImages=b.usage.snapshot(b.s.selected).periods[0].lan;
    assert.equal(networkImages.cache,networkImages.images*4);
    assert.equal(b.s.selected.name,'Picture');
    assert.equal((await post(remote,video,{video_model:'Film-A'},key)).status,200,b.s.error);
    assert.equal(b.s.selected.name,'Film-A');
    assert.equal((await post(remote,chat,msg,key)).status,200,b.s.error);
    assert.equal(b.s.selected.name,'text');
    assert(b.lan===listener && b.shareKey(true)===key && b.s.unifiedAccess);
    assert.equal(b.usage.snapshot(film).periods[0].lan.images,1);
    await b.invoke('oneShare',false);
    assert.equal((await post(local,video,{video_model:film.name})).status,200);
    await b.sleep(b.track);
    assert(b.s.sleeping);
    memory.mock.mockImplementation(()=>1024*1024);
    assert.equal((await post(local,video)).status,200);
    assert(!b.s.sleeping && b.s.selected.name==='Film-A');
    // Explicit requests stay pinned even under pressure.
    assert.equal((await post(local,video,{model:film.name})).status,200);
    assert(!b.s.unifiedAccess);
    await b.invoke('share',true);
    assert(b.s.sharing,b.s.shareError);
    const pinned='http://127.0.0.1:'+b.lan.server.address().port,single=b.shareKey(false);
    assert.deepEqual((await getList(pinned,single))[0].output_modalities,['video']);
    assert.equal((await post(pinned,video,{model:film.name},single)).status,200);
    assert.equal((await post(pinned,picture,{model:film.name},single)).status,404);
    assert.equal((await post(pinned,video,{model:film.name,video_model:'Film-A'},single)).status,400);
    assert.equal(b.s.selected.id,film.id);
    await b.invoke('stop');
    assert(b.s.unifiedAccess && b.s.phase==='off');
});
