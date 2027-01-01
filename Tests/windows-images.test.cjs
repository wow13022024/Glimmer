'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const os=require('node:os');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {execFileSync}=require('node:child_process');
const {Backend}=require('../Windows/backend.cjs');
const {LANShare,openLocal,alias}=require('../Windows/lan.cjs');
const {rules}=require('../Windows/model-metadata.cjs');
const {createModelDisplay}=require('../Windows/model-display.js');
const images=require('../Windows/images.cjs');

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const jpeg='/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=';
const [generate,edit]=images.routes;
function editForm(model,field='image',count=1) {
    const form=new FormData();
    form.append('model',model);
    form.append('prompt','repair');
    for (let i=0;i<count;i++) form.append(field,new Blob([Buffer.from(png,'base64')],{type:'image/png'}),'source.png');
    return form;
}
function folder(t) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-images-'));
    t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
    return root;
}
function checkpoint(file,parts=['model.diffusion_model','first_stage_model','conditioner.embedders']) {
    const raw=Buffer.from(JSON.stringify(Object.fromEntries(parts.map((name,i)=>{
        const end=i===parts.length-1 ? 100000000:i+1;
        return [name+'.test',{dtype:'U8',shape:[end-i],data_offsets:[i,end]}];
    }))));
    const n=Buffer.alloc(8);
    n.writeBigUInt64LE(BigInt(raw.length));
    fs.writeFileSync(file,Buffer.concat([n,raw]));
    fs.truncateSync(file,raw.length+8+100000000);
}

test('视频分块校验覆盖块边界与不同填充长度，拒绝非规范 Base64',()=>{
    const result=b64_json=>images.result({data:[{b64_json}]},1,images.videoRoute).body.data[0].b64_json;
    for (const tail of [0,1,2]) {
        const clip=Buffer.alloc(3*65536+tail);
        for (const [type,at,size] of [['ftyp',0,16],['moov',16,16],['mdat',32,clip.length-32]]) {
            clip.writeUInt32BE(size,at);
            clip.write(type,at+4);
        }
        const raw=clip.toString('base64');
        assert.equal(result(raw),raw);
        assert.throws(()=>result(raw+'===='));
        const bad=raw.slice(0,65536)+'    '+raw.slice(65536);
        assert.throws(()=>result(bad));
        if (tail) {
            const padded=raw.replace(/A(=+)$/,'B$1');
            assert.deepEqual(Buffer.from(padded,'base64'),clip);
            assert.throws(()=>result(padded));
        }
    }
});

test('图片引擎仅接受完整权重，模型标题保留 Image 和 FLUX.2',async t=>{
    const home=folder(t),model=path.join(home,'models--org--Qwen-Image-2.1-Turbo/snapshots/1234');
    fs.mkdirSync(path.join(model,'scheduler'),{recursive:true});
    fs.writeFileSync(path.join(model,'scheduler/scheduler_config.json'),'{}');
    const index=path.join(model,'model_index.json');
    fs.writeFileSync(index,JSON.stringify({_class_name:'QwenImage21Pipeline'}));
    for(const name of ['vae','text_encoder','transformer']) {
        assert.equal(await images.inspect(index),undefined);
        fs.mkdirSync(path.join(model,name));
        fs.writeFileSync(path.join(model,name,'config.json'),'{}');
        checkpoint(path.join(model,name,'mock.safetensors'),['denoiser']);
    }
    const display=createModelDisplay(rules);
    const item=await images.inspect(index);
    assert.equal(display.displayTitle(item),'Qwen-Image-2.1-Turbo');
    assert.equal(item.path,model);
    assert.equal(item.imageLimit,32);
    fs.writeFileSync(path.join(model,'text_encoder/config.json'),'{"quantization":{"bits":4}}');
    assert.deepEqual((await images.inspect(index)).badges,item.badges);
    fs.writeFileSync(path.join(model,'transformer/config.json'),'{"quantization":{"bits":8}}');
    const detected=await images.inspect(index);
    assert.deepEqual(detected.badges,[...item.badges,'8bit']);
    assert.equal(detected.id,item.id);
    assert.equal(display.displayTitle(detected),display.displayTitle(item));
    assert.deepEqual(detected.capabilities,item.capabilities);
    const options={home,dataDir:path.join(home,'data'),env:{}};
    const b=new Backend(options);
    b.apply(item,false);
    assert.deepEqual(b.s.imageSettings,{size:'1536x1536',steps:8,strength:.7});
    await b.invoke('imageSettings',{id:item.id,size:'1024x768',strength:.45});
    b.apply({...item,id:'other'},false);
    assert.equal(b.s.imageSettings.size,'1536x1536');
    b.apply(item,false);
    await b.invoke('imageSettings',{id:item.id,steps:20});
    await b.invoke('quit');
    const restored=new Backend(options);
    restored.apply(item,false);
    assert.deepEqual(restored.s.imageSettings,{size:'1024x768',steps:20,strength:.45});
    restored.imageSettings.set(item.id,{size:'8192x8192',steps:16,strength:.65});
    restored.restoreContext(item);
    assert.deepEqual(restored.s.imageSettings,{size:'1536x1536',steps:16,strength:.65});
    await restored.invoke('quit');
    for(const [name,limit] of [['QwenImageEditPlusPipeline',32],['Flux2KleinPipeline',32],['FluxKontextPipeline',1]]) {
        fs.writeFileSync(index,JSON.stringify({_class_name:name}));
        assert.equal((await images.inspect(index)).imageLimit,limit);
    }
    assert.deepEqual(item.capabilities,['文生图','图像编辑']);
    fs.writeFileSync(index,JSON.stringify({_class_name:'QwenImageEditPipeline'}));
    assert.equal((await images.inspect(index)).imageMode,'edit');
    assert.equal((await images.inspect(index)).imageLimit,1);
    const first=path.join(model,'vae/model-00001-of-00002.safetensors');
    const last=path.join(model,'vae/model-00002-of-00002.safetensors');
    fs.renameSync(path.join(model,'vae/mock.safetensors'),first);
    assert.equal(await images.inspect(index),undefined,'无索引的残缺分卷');
    fs.linkSync(first,last);
    assert.equal(await images.inspect(index),undefined,'同一卷链接两次不能补齐缺少的张量');
    fs.unlinkSync(last);
    checkpoint(last,['denoiser','decoder']);
    assert.equal(await images.inspect(index),undefined,'不同分卷不能重复声明同一个张量');
    checkpoint(last,['decoder']);
    assert.ok(await images.inspect(index));
    const map=path.join(model,'vae/weights.safetensors.index.json');
    fs.writeFileSync(map,JSON.stringify({weight_map:{'decoder.test':path.basename(first)}}));
    assert.equal(await images.inspect(index),undefined,'索引指向存在但内容错误的文件');
    fs.writeFileSync(map,JSON.stringify({weight_map:{'decoder.test':path.basename(last)}}));
    assert.ok(await images.inspect(index));
    fs.writeFileSync(path.join(model,'vae/weights.safetensors.index.json'),JSON.stringify({weight_map:{a:'missing.safetensors'}}));
    assert.equal(await images.inspect(index),undefined);
    const file=path.join(home,'FLUX.2 Klein.safetensors');
    checkpoint(file,['lora','first_stage_model']);
    assert.equal(await images.inspect(file),undefined);
    checkpoint(file);
    assert.equal(display.displayTitle(await images.inspect(file)),'FLUX.2 Klein');
});
test('图片引擎支持 uv 项目和 Conda 环境，不尝试模型目录中的 Python',
    {skip:process.platform==='win32'?'该隔离脚本使用 Unix 解释器入口':false},async t=>{
    const home=folder(t);
    for (const [key,file] of [['UV_PROJECT_ENVIRONMENT','工程 A/.venv/Scripts/python.exe'],['CONDA_PREFIX','conda/envs/绘画/python.exe']]) {
        const exe=path.join(home,file);
        fs.mkdirSync(path.dirname(exe),{recursive:true});
        fs.writeFileSync(exe,'#!/bin/sh\ntest "$1" = "-I"\n',{mode:0o700});
        const dir=key==='CONDA_PREFIX'?path.dirname(exe):path.dirname(path.dirname(exe));
        const found=await images.runtime(home,{[key]:dir},'Diffusers');
        assert.equal(found?.exe,exe);
        const forbidden=path.join(home,'models',file);
        fs.mkdirSync(path.dirname(forbidden),{recursive:true});
        fs.copyFileSync(exe,forbidden);
        assert.equal(await images.runtime(home,{[key]:path.join(home,'models',path.relative(home,dir))},'Diffusers'),undefined);
    }
});
test('Hugging Face 单文件图片快照按仓库识别，保留可重新打开的路径并排除组件',
    {skip:process.platform==='win32'?'该隔离脚本使用 Unix 解释器入口':false},async t=>{
    const home=folder(t),dir=path.join(home,'Models'),cli=path.join(home,'sd-cli'),python=path.join(home,'python');
    const repo=path.join(dir,'models--org--Example-SD'),blob=path.join(repo,'blobs/abcdef');
    const file=path.join(repo,'snapshots/123/model.safetensors');
    fs.mkdirSync(path.dirname(blob),{recursive:true});
    fs.mkdirSync(path.dirname(file),{recursive:true});
    checkpoint(blob);
    fs.symlinkSync(blob,file);
    for (const part of ['text_encoder','vae','some-llm']) {
        const sibling=path.join(dir,part);
        fs.mkdirSync(sibling);
        fs.linkSync(blob,path.join(sibling,'model.safetensors'));
        if (part==='some-llm') fs.writeFileSync(path.join(sibling,'config.json'),'{}');
    }
    for (const exe of [cli,python]) fs.writeFileSync(exe,'#!/bin/sh\nexit 0\n',{mode:0o700});
    const opts={home,dataDir:path.join(home,'data'),env:{GLIMMER_IMAGE_PYTHON:python,GLIMMER_SD_CLI:cli}};
    const b=new Backend(opts);
    t.after(()=>b.invoke('quit'));
    await b.invoke('addFolder',dir);
    assert.deepEqual(b.s.models.map(m=>m.name),['Example-SD']);
    const model=b.s.models[0];
    assert.equal(model.path,file);
    assert.equal(images.aliasTarget([model],'org/Example-SD'),model);
    const plan=await b.resolveEngine(model,new AbortController().signal);
    assert.equal(plan.fresh.id,model.id);
    fs.unlinkSync(blob);
    await assert.rejects(b.resolveEngine(model,new AbortController().signal));
});
test('图片接口禁止加载路径、图片网址、未知参数和越界值',()=>{
    const raw={model:'m',prompt:'你好'},input={...raw,image:'data:image/png;base64,'+png};
    assert.equal(images.payload(input,'m',edit,'strength').image,png);
    assert.equal(images.payload({...input,image:jpeg},'m',edit,'strength').image,jpeg);
    const wide=Buffer.from(jpeg,'base64');
    wide.writeUInt16BE(4097,wide.indexOf(Buffer.from([255,192]))+7);
    assert.throws(()=>images.payload({...input,image:wide.toString('base64')},'m',edit,'strength'));
    assert.deepEqual(images.payload(raw,'m',generate,'both'),{...raw,size:'1536x1536',steps:8,strength:.7,response_format:'b64_json'});
    assert.equal(images.payload(raw,'m',generate,'both','768x1024').size,'768x1024');
    assert.equal(images.payload({...raw,size:'512x512'},'m',generate,'both','768x1024').size,'512x512');
    assert.throws(()=>images.payload(raw,'m',generate,'edit'));
    assert.throws(()=>images.payload({...raw,strength:.5},'m',generate,'strength'));
    assert.throws(()=>images.payload({...input,strength:.5},'m',edit,'both'));
    assert.throws(()=>images.payload(input,'m',generate,'both'));
    assert.throws(()=>images.payload(raw,'m',edit,'both'));
    for(const other of [{size:'513x512'},{size:'512x1584'},{image:'http://127.0.0.1/'},{image:'C:\\Users\\sample.png'},
        {image:'data:image/jpeg;base64,'+png},{image:'A'.repeat(14*1024**2)},{steps:0},{steps:81},{steps:1.5},
        {prompt:'a'.repeat(4097)},{response_format:'url'},{n:2},{strength:0},{strength:0.09},{model:'other'},{file:'out.png'}])
        assert.throws(()=>images.payload({...input,...other},'m',edit,'strength'));
    const reply={data:[{b64_json:png}]};
    for (const invalid of [{status:'failed'},{status:'cancelled'},{error:{message:'failed'}},
        {data:[reply.data[0],reply.data[0]]},{data:{0:reply.data[0]}}])
        assert.throws(()=>images.result({...reply,...invalid},1));
    for (const cached_tokens of [0,3]) {
        const fields={prompt_tokens:7,completion_tokens:10,total_tokens:17,prompt_tokens_details:{cached_tokens}};
        const raw={model:'/private/worker',data:[{b64_json:png,path:'/private/worker'}],usage:{...fields,path:'/private/worker'}};
        const {body}=images.result(raw,2);
        assert.doesNotMatch(JSON.stringify(body),/private/);
        assert.deepEqual(body.usage,{...fields,generation_seconds:2,estimated:false});
    }
    const missing=images.result(reply,1).counts;
    assert.deepEqual([missing.reported,missing.output,missing.seconds,missing.images],[0,0,0,1]);
    const usage={prompt_tokens:7,completion_tokens:4096,estimated:false,generation_seconds:8};
    const exact=images.result({...reply,usage},15).counts;
    assert.deepEqual([exact.input,exact.timedTokens/exact.seconds,exact.estimated],[7,512,false]);
    delete usage.generation_seconds;
    const elapsed=images.result({...reply,usage},15);
    assert.equal(elapsed.counts.estimated,true);
    assert.equal(elapsed.counts.imageEstimate,false);
    for (const fields of [{prompt_tokens:7},{completion_tokens:16},{total_tokens:91},{prompt_tokens:7,total_tokens:30}]) {
        const {body,counts}=images.result({...reply,usage:{...fields,generation_seconds:8}},15);
        assert.deepEqual(body.usage,{...fields,generation_seconds:8,estimated:false});
        assert.equal(counts.reported,1);
        assert.equal(counts.seconds,fields.completion_tokens?8:0);
    }
    assert.equal(images.result({...reply,usage:{completion_tokens:17,generation_seconds:true}},0).counts.seconds,0);
});
test('多图参考只允许受支持的本地编辑管线并检查每一张和总量',()=>{
    const item={backend:'Diffusers',name:'Qwen',imageMode:'edit',imageLimit:32};
    const refs=Array(10).fill('data:image/png;base64,'+png);
    const input={prompt:'十张参考图',images:refs};
    const data=images.chatPayload(item,{},input);
    assert.deepEqual(data.images,Array(10).fill(png));
    assert.deepEqual(images.localPayload({...input,model:alias},alias,edit,item).images,data.images);
    assert.throws(()=>images.localPayload({...input,model:alias},alias,generate,item));
    assert.equal(data.image,undefined);
    assert.throws(()=>images.payload(data,'Qwen',edit,'edit'));
    for (const invalid of [[png,'file:///x'],[png],[],Array(33).fill(png),'url'])
        assert.throws(()=>images.chatPayload(item,{}, {...input,images:invalid}));
    assert.throws(()=>images.chatPayload(item,{}, {...input,image:png}));
    assert.throws(()=>images.chatPayload({...item,imageLimit:1},{},input));
    const large=Buffer.alloc(10*1024**2);
    Buffer.from(png,'base64').copy(large);
    assert.throws(()=>images.chatPayload(item,{}, {...input,images:Array(7).fill(large.toString('base64'))}));
});

async function localServer(t,state) {
    const calls=[],usage=[],activated=[];
    const engine=http.createServer(async (req,res)=>{
        let buffer='';
        for await (const chunk of req) buffer+=chunk;
        calls.push(JSON.parse(buffer));
        res.end(JSON.stringify(req.url===generate || req.url===edit ? {data:[{b64_json:png}]}:{choices:[{message:{content:'ok'}}]}));
    });
    await new Promise(resolve=>engine.listen(0,'127.0.0.1',resolve));
    t.after(()=>engine.close());
    const local=await openLocal({port:0,snapshot:()=>state,
        imageSize:()=>undefined,onActivity:()=>{},onUsage:item=>usage.push(item.id),
        activate:async (item,signal,generation,one)=>{
            activated.push([item.id,one]);
            return {upstream:async()=>({port:engine.address().port,model:item.name}),activity(){},idle(){}};
        }});
    t.after(local);
    const base='http://127.0.0.1:'+local.port;
    return {base,calls,usage,activated};
}
test('One 声明接口能力 按任务和指定模型选择引擎 且不把路由提示交给引擎',async t=>{
    const text={backend:'GGUF',id:'t',name:'text',capabilities:['工具']};
    const vision={...text,id:'v',name:'vision',capabilities:['视觉']};
    const editOnly={backend:'Diffusers',id:'e',name:'editor',imageMode:'edit',imageLimit:4};
    const first={...editOnly,id:'a',name:'generator',imageMode:'both',imageLimit:1};
    const recent={...first,id:'b',name:'turbo',imageMode:'strength'};
    const models=[text,vision,editOnly,first,recent];
    const {base,calls,activated}=await localServer(t,{models,selected:text,one:false,recent:['b'],ready:false});
    const catalog=(await (await fetch(base+'/v1/models')).json()).data;
    const one=catalog.find(m=>m.id===alias),both=['text','image'];
    assert.deepEqual(one.capabilities,{input:both,output:both,tools:true,chat_vision:true,pdf_text:true,image_generation:true,image_edit:true});
    assert.deepEqual(one.architecture,{input_modalities:both,output_modalities:both});
    assert.deepEqual(one.supported_parameters,['tools']);
    assert.equal(catalog.find(m=>m.id==='editor').capabilities.image_generation,false);
    assert.deepEqual(catalog[0].output_modalities,['text']);
    assert.equal(activated.length,0);
    const post=(extra={},route=generate)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({model:alias,prompt:'hi',...extra})});
    assert.equal((await post({size:'1360x768'})).status,200);
    assert.equal(calls[0].size,'1344x768');
    assert.ok((await post({size:'1552x768'})).status>=400);
    assert.equal((await post({image_model:first.name,size:'auto'})).status,200);
    assert.equal((await post({images:[png,png]},edit)).status,200);
    const form=editForm(alias,'image[]');
    form.set('image_model',recent.name);
    assert.equal((await fetch(base+edit,{method:'POST',body:form})).status,200);
    const chat='/v1/chat/completions';
    const msg={messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}]}]};
    assert.equal((await post(msg,chat)).status,200);
    for (const image_model of ['missing',text.name,editOnly.name,alias,42,'']) {
        assert.ok((await post({image_model})).status>=400);
    }
    assert.ok((await post({...msg,image_model:first.name},chat)).status>=400);
    assert.ok((await post({model:first.name,image_model:recent.name})).status>=400);
    assert.ok((await post({image_model:first.name,image:png,strength:0.4},edit)).status>=400);
    models.push({...first,id:'duplicate'});
    assert.ok((await post({image_model:first.name})).status>=400);
    assert.deepEqual(activated,['b','a','e','b','v'].map(id=>[id,true]));
    assert.ok(calls.every(req=>!Object.hasOwn(req,'image_model')));
});

test('本机按接口分辨同名模型，图片原始 ID 优先，仅匹配唯一显示名和真实仓库名',async t=>{
    const qwen={backend:'Diffusers',name:'qwen-image-2.1-turbo-8bit',imageMode:'both',id:'q',imageLimit:32,
        badges:['8BIT'],path:'C:/cache/models--Qwen--qwen-image-2.1-turbo-8bit/snapshots/abc'};
    const mini={...qwen,id:'m',name:'MiniMax-H3_Image',path:'C:/weights/MiniMax-H3_Image'};
    const text={backend:'GGUF',id:'t',name:mini.name};
    const models=[text,mini,qwen];
    const {base,calls,usage}=await localServer(t,{models,selected:text,one:true,recent:[],ready:false});
    const post=(model,route=generate)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(route===generate ? {model,prompt:'hi'}:{model,messages:[{role:'user',content:'hello'}]})});
    const upload=(body,route=edit)=>fetch(base+route,{method:'POST',body});
    const list=await (await fetch(base+'/v1/models')).json();
    assert.deepEqual(list.data.map(m=>m.id),[alias,mini.name,qwen.name]);
    assert.deepEqual(list.data[1].output_modalities,['text','image']);
    assert.deepEqual(list.data[2].output_modalities,['image']);
    assert.equal((await post(mini.name)).status,200);
    assert.equal((await post(mini.name,'/v1/chat/completions')).status,200);
    assert.equal((await post('MiniMax H3-Image')).status,200);
    assert.equal((await post('Qwen Image 2.1 Turbo')).status,200);
    assert.equal((await post('Qwen/qwen-image-2.1-turbo-8bit')).status,200);
    assert.deepEqual(calls.map(x=>x.model),[mini.name,text.name,mini.name,qwen.name,qwen.name]);
    assert.deepEqual(usage,['m','t','m','q','q']);
    models.push({...qwen,id:'q2',name:'qwen-image-2.1-turbo-4bit',badges:['4BIT'],path:'C:/other'});
    for (const id of ['Qwen Image 2.1 Turbo','Qwen Image 21 Turbo','Other/'+qwen.name,qwen.path,'q'])
        assert.equal((await post(id)).status,404,id);
    assert.equal((await post(qwen.name)).status,200);
    models.push({...mini,id:'m2',path:'C:/other-copy'});
    assert.equal((await post(mini.name)).status,404);
    assert.equal((await post('MiniMax H3 Image')).status,404);
    for (const field of ['image','image[]','images','images[]']) {
        const form=editForm(qwen.name,field,2);
        form.set('size','512x512');
        form.set('n','1');
        form.set('steps','12');
        form.set('response_format','b64_json');
        assert.equal((await upload(form)).status,200);
        assert.deepEqual(calls.at(-1).images,[png,png]);
        assert.equal(calls.at(-1).steps,12);
        assert.equal(calls.at(-1).size,'512x512');
    }
    assert.equal((await upload(editForm(qwen.name),generate)).status,415);
    const mixed=editForm(qwen.name);
    mixed.append('image',new Blob([Buffer.from(jpeg,'base64')],{type:'image/jpeg'}),'sample.jpg');
    mixed.append('image',new Blob([Buffer.from(png,'base64')],{type:'application/octet-stream'}),'extra.png');
    assert.equal((await upload(mixed)).status,200);
    assert.deepEqual(calls.at(-1).images,[png,jpeg,png]);
    const header='multipart/form-data; boundary="Glimmer-Edit"';
    const raw=Buffer.concat([Buffer.from('--Glimmer-Edit\r\nContent-Disposition: form-data; name="image"; filename="x.png"\r\n\r\n'),
        Buffer.from(png,'base64'),Buffer.from('\r\n--Glimmer-Edit--\r\n')]);
    assert.equal((await images.editForm(raw,header)).image,png);
    await assert.rejects(images.editForm(raw,header+'; boundary=another'));
    await assert.rejects(images.editForm(raw.subarray(0,-5),header));
    const count=calls.length;
    for (const [key,value] of [['model',alias],['file','C:/x'],['steps','1e1'],['n','01'],['strength','0x1'],
        ['prompt','duplicate'],['image','https://example.invalid/'],['images[]',new Blob([Buffer.from(png,'base64')])],
        ['image',new Blob(['invalid'],{type:'image/png'})],['image',new Blob([Buffer.from(png,'base64')],{type:'image/jpeg'})]]) {
        const form=editForm(qwen.name);
        form.append(key,value);
        assert.equal((await upload(form)).status,400,key);
    }
    assert.equal((await upload(editForm(qwen.name,'image',33))).status,400);
    assert.equal(calls.length,count);
});

test('会话按气泡保留最近 100 条，跨越图组边界时同步回收图片文件',async t=>{
    const dir=folder(t),a=new images.History(dir,'a'),b=new images.History(dir,'b');
    const first=a.begin('first',Array(10).fill(png));
    const ids=first[0].imageIDs;
    assert.equal((await a.read(ids[9])).toString('base64'),png);
    await a.append(first,png);
    await b.append(b.begin('b'),png);
    const result=a.turns().at(-1).imageID;
    for(let i=0;i<49;i++) await a.append(a.begin('a'+i),png);
    assert.equal(a.turns().length,100);
    assert.equal(a.turns()[0].content,'first');
    assert.equal(fs.readdirSync(a.dir).length,50);
    for (const id of ids) assert(!fs.existsSync(a.file(id)));
    await a.append(a.begin('next',[png]),png);
    assert.equal(a.turns().length,100);
    assert.equal(a.turns()[0].role,'assistant');
    assert.equal(a.turns().at(-3).imageIDs.length,1);
    assert(!fs.existsSync(a.file(result)));
    assert.equal(fs.readdirSync(a.dir).length,51);
    assert(!fs.existsSync(path.join(a.dir,'history.json')));
    await assert.rejects(a.read('../history.json'));
    await assert.rejects(a.read(b.turns().at(-1).imageID));
    assert.deepEqual(new images.History(dir,'a').turns(),[]);
    a.clear();
    assert(!fs.existsSync(a.dir));
    assert.equal((await b.read(b.turns().at(-1).imageID)).toString('base64'),png);
});

test('仅在明确清空后删除旧版记录，保留仍活跃的请求、其他模型和用户副本',async t=>{
    const dir=folder(t),a=new images.History(dir,'a'),b=new images.History(dir,'b');
    const saved=path.join(dir,'export.png');
    await a.append(a.begin('私密提示词'),png);
    fs.copyFileSync(a.file(a.turns().at(-1).imageID),saved);
    fs.mkdirSync(a.legacy,{recursive:true});
    fs.writeFileSync(path.join(a.legacy,'history.json'),'legacy');
    a.dispose();
    assert(!fs.existsSync(a.dir) && fs.existsSync(a.legacy));
    const stale=path.join(a.work,'glimmer-image-2147483647-lost');
    const busy=path.join(a.work,'glimmer-image-'+process.pid+'-live');
    for(const job of [stale,busy,path.join(b.work,'glimmer-image-2147483647-other')]){
        fs.mkdirSync(job,{recursive:true});
        fs.writeFileSync(path.join(job,'request.json'),'private');
    }
    const restored=new images.History(dir,'a');
    assert.equal(restored.items.length,0);
    assert(restored.hasFiles());
    restored.clear(true);
    assert(!fs.existsSync(a.legacy) && !fs.existsSync(stale));
    assert(fs.existsSync(path.join(busy,'request.json')) && b.hasFiles());
    assert.equal(fs.readFileSync(saved,'base64'),png);
});

test('启动只回收已退出进程的临时图片，跳过符号链接和未知目录',async t=>{
    const dir=folder(t),a=new images.History(dir,'a');
    await a.append(a.begin('hi'),png);
    const dead=a.dir.replace('glimmer-'+process.pid+'-','glimmer-2147483647-');
    const unknown=path.join(path.dirname(a.dir),'other');
    const another=new images.History(dir,'b').dir.replace('glimmer-'+process.pid+'-','glimmer-2147483647-');
    fs.mkdirSync(dead);
    fs.mkdirSync(unknown);
    fs.symlinkSync(unknown,another,'junction');
    const lost=path.join(a.work,'glimmer-image-2147483647-lost');
    const busy=path.join(a.work,'glimmer-image-'+process.pid+'-busy');
    const other=path.join(path.dirname(a.work),'not-a-model','glimmer-image-2147483647-lost');
    for (const d of [lost,busy,other]) {
        fs.mkdirSync(d,{recursive:true});
        fs.writeFileSync(path.join(d,'request.json'),'temporary');
    }
    images.History.cleanSessions(dir);
    assert(fs.existsSync(a.dir));
    assert(!fs.existsSync(dead));
    assert(!fs.existsSync(lost));
    assert(fs.existsSync(busy) && fs.existsSync(other));
    assert(fs.existsSync(unknown) && fs.lstatSync(another).isSymbolicLink());
});

test('清空不跟随历史和工作目录的链接，权限恢复后可重试',async t=>{
    const dir=folder(t),a=new images.History(dir,'a'),other=path.join(dir,'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other,'private.txt'),'保留');
    await a.append(a.begin('待清理'),png);
    fs.mkdirSync(path.dirname(a.work));
    fs.symlinkSync(other,a.work,'junction');
    assert.throws(()=>a.clear());
    assert.equal(a.turns().length,2);
    assert.throws(()=>a.workRoot());
    fs.unlinkSync(a.work);
    a.clear();
    assert(!a.hasFiles());
    fs.symlinkSync(other,a.dir,'junction');
    assert.throws(()=>a.clear());
    await assert.rejects(a.append(a.begin('不要写入'),png));
    assert.deepEqual(fs.readdirSync(other),['private.txt']);
});

test('反复浏览模型不累积空记录，重复设置不写盘或推送，保存失败仍可重试',async t=>{
    const home=folder(t),b=new Backend({home,dataDir:path.join(home,'data'),env:{}});
    t.after(()=>b.invoke('quit'));
    const photo={id:'photo',name:'photo',backend:'Diffusers'};
    const text={id:'text',name:'text',backend:'GGUF'};
    b.apply(text,false);
    b.s.turns=[{role:'user',content:'保留'}];
    for (let n=0;n<100;n++) {
        b.apply({...photo,id:'photo'+n},false);
        b.apply({...text,id:'text'+n},false);
    }
    b.apply(text,false);
    assert.deepEqual(b.s.turns,[{role:'user',content:'保留'}]);
    assert.equal(b.histories.size,0);
    assert.equal(b.albums.size,0);
    const save=t.mock.method(b,'save'),push=t.mock.method(b,'push');
    const context=b.s.context;
    for (let i=0;i<100;i++) await b.invoke('context',context);
    assert.equal(b.contexts.get(text.id),context);
    b.apply(photo,false);
    for (let i=0;i<100;i++) await b.invoke('imageSettings',{id:photo.id,steps:18});
    assert.equal(save.mock.callCount(),2);
    assert.equal(push.mock.callCount(),2);
    b.savePending=true;
    await b.invoke('imageSettings',{id:photo.id,steps:18});
    assert.equal(save.mock.callCount(),3);
    assert(!b.savePending);
    assert.equal(JSON.parse(fs.readFileSync(b.path)).imageSettings[0][1].steps,18);
});

test('取消首组参考图写入时回滚已写文件和空目录，下次仍能保存',async t=>{
    const a=new images.History(folder(t),'a'),controller=new AbortController();
    const open=fs.promises.open;
    const mock=t.mock.method(fs.promises,'open',async (...args)=>{
        const file=await open(...args);
        controller.abort();
        return file;
    });
    await assert.rejects(a.append(a.begin('测试',[png,png]),png,controller.signal),{name:'AbortError'});
    mock.mock.restore();
    assert(!fs.existsSync(a.dir));
    assert.equal(a.pending.size,0);
    assert.deepEqual(a.turns(),[]);
    await a.append(a.begin('重试'),png);
    assert.equal((await a.read(a.items.at(-1).imageID)).toString('base64'),png);
});

test('批量图片写入失败时回滚本次文件，保留上次结果',async t=>{
    const a=new images.History(folder(t),'a');
    await a.append(a.begin('保留'),png);
    const prior=a.turns(),pending=a.begin('测试',[png,png]);
    const [first,second]=pending.at(-2).imageIDs;
    fs.writeFileSync(a.file(second),'occupied');
    await assert.rejects(a.append(pending,png));
    assert(!fs.existsSync(a.file(first)));
    assert.equal(fs.readFileSync(a.file(second),'utf8'),'occupied');
    assert.deepEqual(a.turns(),prior);
    a.clear();
    assert(!fs.existsSync(a.dir));
});

test('十张参考图同一次推理，发送中可读，切换模型仍在，取消回滚，退出后回收',async t=>{
    const home=folder(t),dataDir=path.join(home,'prefs');
    let calls=0;
    const server=http.createServer(async (req,res)=>{
        let raw='';
        for await (const chunk of req) raw+=chunk;
        const data=JSON.parse(raw);
        calls++;
        assert.equal(req.url,edit);
        assert.equal(data.images.length,10);
        assert(data.images.every(ref=>ref===png));
        assert(!('image' in data));
        res.end(JSON.stringify({data:[{b64_json:png}]}));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const b=new Backend({home,dataDir,env:{},ports:{ollama:49318,studio:49319,internal:49327}});
    t.after(()=>{server.closeAllConnections();server.close();});
    const item={id:'photo',backend:'Diffusers',name:'photo',imageMode:'edit',imageLimit:32};
    b.apply(item,false);
    b.s.phase='ready';
    b.track={item,port:server.address().port,signal:new AbortController().signal};
    const input={prompt:'一起处理',images:Array(10).fill(png)};
    const pending=b.invoke('send',input);
    const ids=b.s.turns[0].imageIDs;
    assert.equal(ids.length,10);
    assert.equal((await b.album.read(ids[8])).toString('base64'),png);
    const done=await pending;
    assert(!done.chatRolledBack,done.error);
    assert.equal(calls,1);
    assert.deepEqual(done.turns.slice(0,2),[{role:'user',content:'',imageIDs:ids},{role:'user',content:input.prompt}]);
    assert.equal(done.turns[2].role,'assistant');
    const session=b.album.dir;
    assert.equal(fs.readdirSync(session).length,11);
    const cancelled=b.invoke('send',input);
    const discarded=b.s.turns.at(-2).imageIDs[0];
    await b.invoke('cancel');
    assert((await cancelled).chatRolledBack);
    assert.deepEqual(b.s.turns,done.turns);
    await assert.rejects(b.album.read(discarded));
    assert.equal(fs.readdirSync(session).length,11);
    b.track=null;
    b.s.phase='off';
    const other={...item,id:'other',name:'other'};
    b.apply(other,false);
    assert.equal(b.s.turns.length,0);
    assert(b.updateNeedsConfirmation(false));
    await assert.rejects(b.album.read(ids[0]));
    b.apply(item,false);
    assert.deepEqual(b.s.turns,done.turns);
    assert.equal((await b.album.read(ids[0])).toString('base64'),png);
    b.apply(other,false);
    await b.invoke('quit');
    assert(!fs.existsSync(session));
});

test('One 在图片模型耗时接近时沿用最近选择，速度优势达到三成时优先快模型，点名时保持指定模型',()=>{
    const {localTarget}=require('../Windows/model-routing.cjs');
    const text={id:'text',name:'text',backend:'GGUF'};
    const recent={id:'first',name:'example',backend:'SD.cpp',imageMode:'both'};
    const other={...recent,id:'second',name:'sd-test'};
    const state={models:[text,other,recent],selected:text,one:true,ready:true,recent:[text.id,recent.id,other.id]};
    const pick=(speed,body={})=>localTarget({...state,speed:m=>m===other?speed:10},generate,{model:alias,...body});
    assert.equal(pick(12),recent);
    assert.equal(pick(13),other);
    assert.equal(pick(20,{image_model:recent.name}),recent);
});

test('真实 Python 适配器 + 模拟 sd-cli 接通对话、休眠唤醒、本机和局域网 API，统计与历史互相独立',
    {skip:process.platform==='win32'?'该隔离脚本使用 Unix 解释器入口':false,timeout:30000},async t=>{
    const home=folder(t),dir=path.join(home,'Models'),cli=path.join(home,'sd-cli');
    const python=execFileSync('python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
    fs.mkdirSync(dir);
    checkpoint(path.join(dir,'example.safetensors'));
    fs.writeFileSync(cli,'#!'+python+'\n'+[
        'import base64, pathlib, sys, os, time',
        'assert "GLIMMER_IMAGE_KEY" not in os.environ',
        'assert "GLIMMER_IMAGE_OWNER_PIPE" not in os.environ',
        'assert pathlib.Path.cwd().parent.parent.name=="image-work"',
        'assert pathlib.Path(os.environ["TEMP"]).resolve()==pathlib.Path.cwd()',
        'assert "-m" in sys.argv',
        'if "repair" in sys.argv or "hold" in sys.argv: assert pathlib.Path(sys.argv[sys.argv.index("-m")+1]).name=="sd-test.safetensors"',
        'if "repair" in sys.argv: assert "-i" in sys.argv',
        'if "hold" in sys.argv:',
        '    root=pathlib.Path(__file__).parent',
        '    (root/"started").touch()',
        '    for _ in range(500):',
        '        if (root/"finish").exists(): break',
        '        time.sleep(0.01)',
        'expected=("512","512") if "override" in sys.argv else ("768","1024")',
        'assert (sys.argv[sys.argv.index("-W")+1],sys.argv[sys.argv.index("-H")+1])==expected',
        'if "-i" in sys.argv: assert pathlib.Path("source.png").exists()',
        'pathlib.Path("out.png").write_bytes(base64.b64decode("'+png+'"))'
    ].join('\n'),{mode:0o700});
    const options={home,dataDir:path.join(home,'data'),env:{GLIMMER_IMAGE_PYTHON:python,GLIMMER_SD_CLI:cli},
        ports:{ollama:49318,studio:49319,internal:49327}};
    const b=new Backend(options);
    t.after(async()=>b.invoke('quit'));
    await b.invoke('addFolder',dir);
    assert.equal(b.s.selected?.name,'example',b.s.error);
    await b.invoke('imageSettings',{id:b.s.selected.id,size:'768x1024',steps:20,strength:.4});
    await b.invoke('start');
    assert.equal(b.s.phase,'ready',b.s.error);
    const initial=b.track.child;
    assert(initial.stdin?.writable);
    assert.equal((await fetch('http://127.0.0.1:'+b.track.port+'/v1/models')).status,401);
    const prompt='蓝色星球';
    await b.invoke('send',{prompt});
    assert.equal(b.s.turns.length,2,b.s.error);
    assert.deepEqual(fs.readdirSync(b.album.work),[]);
    const source=await b.album.read(b.s.turns[1].imageID);
    assert.equal(source.toString('base64'),png);
    await b.invoke('idleEnabled',true);
    await b.sleep(b.track);
    assert.equal(b.s.sleeping,true);
    assert.equal(initial.exitCode,0);
    assert(!fs.existsSync(b.album.work));
    const post=(base,route,model,extra={},key)=>fetch(base+route,{method:'POST',body:JSON.stringify({model,prompt,...extra}),
        headers:{'Content-Type':'application/json',...(key&&{Authorization:'Bearer '+key})}});
    const local=b.s.endpoint;
    assert.equal((await post(local,'/v1/chat/completions','example')).status,404);
    assert.equal((await post(local,edit,'example',{image:'https://example.invalid/x'})).status,400);
    assert.equal(b.s.sleeping,true);
    assert.equal((await post(local,edit,'example',{image:'data:image/png;base64,'+png})).status,200);
    assert.equal(b.s.sleeping,false);
    const resumed=b.track.child;
    assert.notEqual(resumed,initial);
    assert(resumed.stdin?.writable);
    await b.invoke('unifiedAccess',true);
    assert.equal((await post(local,generate,'example',{prompt:''})).status,400);
    assert(b.s.unifiedAccess);
    const address='192.168.16.8';
    t.mock.method(os,'networkInterfaces',()=>({Ethernet:[{address,netmask:'255.255.255.0',internal:false}]}));
    const listen=http.Server.prototype.listen;
    t.mock.method(http.Server.prototype,'listen',function(options){
        if (options.host==='127.0.0.1') return listen.call(this,options);
        assert.equal(options.host,address);
        this.prependListener('connection',socket=>Object.defineProperty(socket,'remoteAddress',{value:'192.168.16.9'}));
        return listen.call(this,0,'127.0.0.1');
    });
    const lan=new LANShare({item:b.track.item,imageSize:()=>b.s.imageSettings.size,activate:()=>b.gateway(b.track),secret:'test-only',model:alias,
        onUsage:counts=>b.usage.record(b.s.selected,'lan',counts)});
    t.after(()=>lan.close());
    await lan.open();
    const network='http://127.0.0.1:'+lan.server.address().port;
    assert.equal((await post(network,generate,alias)).status,401);
    assert.equal((await fetch(network+edit,{method:'POST',body:editForm(alias),headers:{Authorization:'Bearer test-only'}})).status,415);
    assert.equal((await post(network,generate,'example',{},'test-only')).status,400);
    assert.equal((await post(network,generate,alias,{path:'/tmp/x'},'test-only')).status,400);
    const response=await post(network,generate,alias,{},'test-only');
    assert.equal(response.status,200);
    const result=await response.json();
    assert.equal(result.data[0].b64_json,png);
    assert.equal(result.usage.estimated,false);
    assert.equal(result.usage.completion_tokens,undefined);
    const {total,local:own,lan:shared}=b.usage.snapshot(b.s.selected).periods[0];
    assert.deepEqual([total.images,own.images,shared.images,total.calls,total.output,total.imageEstimate],[3,2,1,3,0,undefined]);
    assert(total.imageSeconds>0 && total.input===0);
    assert.equal(b.s.turns.length,2);
    lan.close();
    const original=b.s.turns.slice();
    const rejected=await b.invoke('send',{prompt,images:[png,png]});
    assert.match(rejected.error,/只支持一张/);
    assert(rejected.chatRolledBack);
    assert.deepEqual(b.s.turns,original);
    const edited=await b.invoke('send',{prompt,image:png});
    assert.equal(edited.turns.length,5,edited.error);
    assert.equal(edited.turns[2].imageIDs.length,1);
    assert.equal(edited.turns[3].content,prompt);
    const session=b.album.dir;
    assert(fs.existsSync(session));
    await b.invoke('quit');
    assert.equal(resumed.exitCode,0);
    assert(!fs.existsSync(session));
    let savedKey;
    const next=new Backend({...options,safeStorage:{isEncryptionAvailable:()=>true,
        encryptString:key=>{savedKey=key;return Buffer.from('handle');},decryptString:()=>savedKey}});
    t.after(async()=>next.invoke('quit'));
    await next.invoke('initialize');
    assert.equal(next.s.turns.length,0);
    assert(!next.album.hasFiles());
    assert.deepEqual(next.s.imageSettings,{size:'768x1024',steps:20,strength:.4});
    assert.equal(next.usage.snapshot(next.s.selected).periods[0].total.images,4);
    await next.album.append(next.album.begin('新会话'),png);
    next.s.turns=next.album.turns();
    const before=next.s.replyId;
    next.s.generating=true;
    assert(!(await next.invoke('clear')).chatCleared);
    assert.equal(next.s.turns.length,2);
    next.s.generating=false;
    assert((await next.invoke('clear')).chatCleared);
    assert.equal(next.s.replyId,before+1);
    assert.equal(next.s.turns.length,0);
    assert(!next.album.hasFiles());
    assert.equal(next.usage.snapshot(next.s.selected).periods[0].total.images,4);

    // Resolve the image preset by target even when a text model is selected.
    const engine=http.createServer(async (req,res)=>{
        if (req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'text'}]}));
        assert.equal(req.url,'/v1/chat/completions');
        let body='';
        for await (const part of req) body+=part;
        assert.equal(JSON.parse(body).model,'text');
        res.end(JSON.stringify({choices:[{message:{content:'ok'}}],usage:{prompt_tokens:3,completion_tokens:1}}));
    });
    engine.listen({port:0,host:'127.0.0.1'});
    await require('node:events').once(engine,'listening');
    t.after(()=>engine.close());
    await next.invoke('unifiedAccess',false);
    const added=await next.invoke('addService',engine.address().port);
    assert(added.addedService,added.error);
    const base=added.endpoint;
    const chat=()=>post(base,'/v1/chat/completions','text',{messages:[{role:'user',content:'hi'}]});
    assert.equal((await post(base,generate,undefined,{prompt:''})).status,400);
    assert.equal((await post(base,generate,'text')).status,404);
    assert.equal((await post(base,generate,'example',{size:'a'})).status,400);
    assert.equal(next.s.phase,'off');
    assert.equal((await chat()).status,200);
    assert.equal(next.s.selected.name,'text');
    assert.equal((await post(base,generate,'example')).status,200);
    assert.equal(next.s.selected.name,'example');
    assert.equal(next.s.endpoint,base);
    assert.equal((await post(base,generate,'example',{size:'512x512',prompt:'override'})).status,200);
    assert.equal(next.s.imageSettings.size,'768x1024');
    assert.equal(next.usage.snapshot(next.s.selected).periods[0].total.images,6);
    const child=next.track.child;
    assert.equal((await chat()).status,200);
    assert.equal(child.exitCode,0);
    assert.equal(next.s.selected.name,'text');
    assert.equal(next.usage.snapshot(next.s.selected).periods[0].local.calls,2);
    assert.equal(next.s.endpoint,base);
    const text=next.s.selected;
    const oneChat=()=>post(base,'/v1/chat/completions',alias,{messages:[{role:'user',content:'hi'}]});
    const image=next.s.models.find(m=>m.name==='example');
    // An edit-only pipeline is not a text-to-image fallback, even if it is listed first.
    next.s.models.unshift({...image,id:'only-edit',name:'only-edit',imageMode:'edit'});
    assert.equal((await post(base,generate,undefined)).status,200);
    assert(!next.s.unifiedAccess && next.s.selected===image);
    assert.equal((await oneChat()).status,200);
    assert(next.s.unifiedAccess && next.s.selected===text);
    assert.equal((await post(base,generate,alias,{path:'bad'})).status,400);
    assert.equal((await post(base,generate,'unknown')).status,404);
    assert(next.s.unifiedAccess && next.s.selected===text);
    assert.equal((await post(base,generate,alias)).status,200);
    assert(next.s.unifiedAccess && next.s.selected===image);
    const running=next.track;
    assert.equal((await post(base,edit,undefined,{image:png})).status,200);
    assert(next.s.unifiedAccess && next.track===running);
    assert.equal((await post(base,generate,'example')).status,200);
    assert(!next.s.unifiedAccess && next.track===running);
    assert.equal(next.usage.snapshot(image).periods[0].total.images,10);
    assert.equal(next.s.endpoint,base);
    await next.invoke('stop');
    assert(next.s.unifiedAccess && next.s.phase==='off');
    assert.equal((await oneChat()).status,200);
    assert(next.s.unifiedAccess && next.s.selected===text);
    assert.equal(next.usage.snapshot(text).periods[0].local.calls,4);

    const otherDir=path.join(home,'More');
    fs.mkdirSync(otherDir);
    checkpoint(path.join(otherDir,'sd-test.safetensors'));
    await next.invoke('addFolder',otherDir);
    const other=next.s.models.find(m=>m.name==='sd-test');
    assert(other,next.s.error);
    next.imageSettings.set(other.id,{size:'768x1024',steps:12,strength:.6});
    const upload=async()=>{
        const form=editForm('SD Test.safetensors');
        form.set('strength','0.45');
        return fetch(base+'/images/edits',{method:'POST',body:form});
    };
    assert.equal((await upload()).status,200);
    assert(!next.s.unifiedAccess && next.s.selected===other);
    assert.equal(next.s.phase,'ready');
    assert.equal(next.s.endpoint,base);
    const firstWorker=next.track.child;
    const held=post(base,generate,'sd_test',{prompt:'hold'});
    const waitForQueue=async count=>{
        for (let n=0;n<100 && next.oneJobs.waiting.length!==count;n++) await new Promise(done=>setTimeout(done,10));
        assert.equal(next.oneJobs.waiting.length,count);
    };
    let second,switched;
    try {
        for (let i=0;i<200 && !fs.existsSync(path.join(home,'started'));i++)
            await new Promise(resolve=>setTimeout(resolve,10));
        assert(fs.existsSync(path.join(home,'started')));
        second=post(base,generate,'sd_test');
        await waitForQueue(1);
        switched=post(base,generate,'example');
        await waitForQueue(2);
        const late=await next.invoke('send',{prompt:'late'});
        assert(late.chatRolledBack && !late.generating);
        assert.equal(next.track.child,firstWorker);
        fs.renameSync(image.path,image.path+'.moved');
    } finally {fs.writeFileSync(path.join(home,'finish'),'');}
    try {
        assert.equal((await held).status,200);
        assert.equal((await second).status,200);
        assert.equal((await switched).status,502);
        assert.equal(next.track.child,firstWorker);
    } finally {fs.renameSync(image.path+'.moved',image.path);}
    assert.equal((await post(base,generate,'example')).status,200);
    assert.equal(firstWorker.exitCode,0);
    assert.equal(next.s.selected.name,'example');
    assert.equal((await post(base,generate,'sd-test')).status,200);
    assert(next.s.selected===other && !next.s.unifiedAccess);
    assert.equal(next.usage.snapshot(other).periods[0].local.images,4);
    assert.equal(next.usage.snapshot(image).periods[0].total.images,11);
    await next.invoke('stop');
    assert(next.s.unifiedAccess && next.s.phase==='off');
    assert.equal((await post(base,generate,'example')).status,200);
    assert(!next.s.unifiedAccess && next.s.selected.name==='example');
    assert.equal(next.usage.snapshot(image).periods[0].total.images,12);
    await next.invoke('stop');
    assert(next.s.unifiedAccess && next.s.phase==='off');

    await next.invoke('oneShare',true);
    assert(next.s.oneSharing,next.s.oneShareError);
    const networkUsage=m=>next.usage.snapshot(m).periods[0].lan;
    const prior=[networkUsage(text).calls,networkUsage(image).images,networkUsage(other).images ?? 0];
    assert.deepEqual(prior,[0,1,0]);
    const listener=next.lan,token=next.shareKey(true),remote='http://127.0.0.1:'+listener.server.address().port;
    const headers={Authorization:'Bearer '+token};
    const remoteChat=()=>post(remote,'/v1/chat/completions',alias,{messages:[{role:'user',content:'hi'}]},token);
    const list=await (await fetch(remote+'/v1/models',{headers})).json();
    assert.deepEqual(list.data.map(m=>m.id),[alias]);
    assert.deepEqual(list.data[0].output_modalities,['text','image']);
    assert.equal((await post(remote,generate,alias,{},'bad')).status,401);
    assert.equal((await post(remote,generate,other.name,{},token)).status,400);
    assert.equal((await post(remote,generate,alias,{image_model:'missing'},token)).status,404);
    assert.equal((await post(remote,generate,alias,{image_model:' '},token)).status,400);
    assert.equal((await post(remote,edit,alias,{image:'file:///tmp/a'},token)).status,400);
    assert.equal(next.s.phase,'off');
    assert.equal((await remoteChat()).status,200);
    assert.equal(next.s.selected.id,text.id);
    // Both pipelines now have speed samples. Python startup jitter must not
    // preselect sd-test and skip the port-conflict switch exercised below.
    const sameRate=t.mock.method(next.usage,'speed',()=>1);
    try {assert.equal((await post(remote,generate,alias,{},token)).status,200);}
    finally {sameRate.mock.restore();}
    assert.equal(next.s.selected.id,image.id);
    const ref=editForm(alias,'image[]');
    ref.set('image_model',other.name);
    // Occupy any port the launcher probed and released just before it spawns Python.
    let probes=0;
    const rival=require('node:net').createServer(socket=>{probes++;socket.destroy();});
    t.after(()=>rival.close());
    const workRoot=images.History.prototype.workRoot;
    t.mock.method(images.History.prototype,'workRoot',function(){
        rival.listen(next.track.port,'127.0.0.1');
        return workRoot.call(this);
    },{times:1});
    const editedResponse=await fetch(remote+edit,{method:'POST',headers,body:ref});
    assert.equal(editedResponse.status,200,'One image switch returned '+editedResponse.status+' '+next.s.error);
    assert.equal(probes,0,'private probes cannot go to another listener');
    assert.notEqual(next.track.port,rival.address().port);
    assert.notEqual(next.track.port,next.track.clientPort);
    assert.equal(next.s.selected.id,other.id);
    assert.equal((await remoteChat()).status,200);
    assert.equal(next.s.selected.id,text.id);
    assert(next.lan===listener && next.s.unifiedAccess && next.shareKey(true)===token);
    assert.deepEqual([networkUsage(text).calls,networkUsage(image).images,networkUsage(other).images],
        [prior[0]+2,prior[1]+1,prior[2]+1]);
    await next.invoke('oneShare',false);
    assert(!next.lan && next.s.unifiedAccess);
});
