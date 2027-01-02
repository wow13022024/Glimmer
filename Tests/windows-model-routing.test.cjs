'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {alias,localCatalog,localTarget,effortOptions,applyReasoning}=require('../Windows/model-routing.cjs');

test('Agent-Helper 按实际能力复制本机分组，过滤私有数据，不切换模型',()=>{
    const {agentConnectionText,openCodeRows,Invalid}=require('../Windows/model-routing.cjs');
    const a={id:'a',name:'owner/qwen4:35b',backend:'GGUF',path:'C:\\private\\weights',apiKey:'token-secret'};
    const b={id:'b',name:'canvas',backend:'Diffusers',imageMode:'edit'};
    const twin={id:'c',name:'Twin',backend:'GGUF'};
    const state={selected:a,models:[a,b,twin,{...twin,id:'d'}],one:false};
    const copy=()=>agentConnectionText(11744,state);
    assert.equal(agentConnectionText(0,state),undefined);
    assert.equal(agentConnectionText(11744,{models:[]}),undefined);
    const mixed=copy();
    for (const field of ['glimmer-windows','Glimmer · Windows','Glimmer One','context_length','group_id','写入并验证配置','保留其他服务','text_model','/v1/opencode.json'])
        assert.ok(mixed.includes(field),field);
    assert.match(mixed,/Responses[^。]*原始模型 ID[^。]*不传 text_model/);
    assert.match(mixed,/Chat Completions[^。]*Glimmer One[^。]*text_model/);
    assert.equal(localTarget(state,'/v1/responses',{model:a.name,input:'Hi'}),a);
    assert.throws(()=>localTarget(state,'/v1/responses',{model:alias,text_model:a.name,input:'Hi'}),Invalid);
    assert.equal(localTarget(state,'/v1/chat/completions',{model:alias,text_model:a.name}),a);
    assert.ok(mixed.includes('11744/v1/images/edits') && mixed.includes('owner/qwen4:35b'));
    assert.doesNotMatch(mixed,/token-secret|private|Twin|images\/generations/);
    assert.equal(state.one,false);
    assert.equal(state.selected,a);
    state.selected=b;
    state.models=[b];
    const edit=copy();
    assert.ok(edit.includes('/images/edits') && edit.includes('canvas'));
    assert.doesNotMatch(edit,/OpenCode|Codex|\/chat\/|images\/generations/);
    const spaced={...a,name:'org/Qwen4 35B-A3B:4bit'};
    state.models=[b,spaced];
    assert.ok(copy().includes(spaced.name) && copy().includes(b.name));
    const discovered=()=>openCodeRows(localCatalog(state,false,undefined,{agent:true}));
    assert.ok(discovered().some(row=>row.id===spaced.name));
    for (const name of ['/Users/secret/model.gguf','C:/secret/model.gguf','https://private/token','file:private.gguf',
                        '127.0.0.1:14567','operator:pass@host','../private/model','a'.repeat(257)]) {
        state.models=[b,{...a,name}];
        const value=copy();
        assert.ok(value.includes('11744/v1/models') && !value.includes(name) && !value.includes(b.name));
        if (name.length<=256) {
            assert.ok(localCatalog(state).some(row=>row.id===name));
            assert.deepEqual(discovered().map(row=>row.id),[alias]);
            state.models=[b,{...a,modelName:name}];
            assert.equal(discovered().find(row=>row.id===a.name).name,a.name);
        }
    }
    state.models=[b,...Array.from({length:110},(_,i)=>({...a,name:'owner/model-123456789-'+i}))];
    assert.ok(copy().includes('11744/v1/models') && !copy().includes(b.name));
});

test('OpenCode 图片工具按原始 ID 绑定，避开对话模型与重名，保留统一端口',t=>{
    const {openCodeConfig,openCodeRows}=require('../Windows/model-routing.cjs');
    const {configs,oneBinding,dedicated}=require('../Windows/ports.cjs');
    const fs=require('node:fs'),path=require('node:path');
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'glimmer-bootstrap-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const text={id:'a',backend:'GGUF',name:'Brush'};
    const a={id:'paint',name:text.name,backend:'Diffusers',imageMode:'both'};
    const b={...a,id:'photo',name:'Brush Image'};
    const models=[text,a,b,{...a,name:'editor',imageMode:'edit'},{...a,name:'movie',imageMode:'video'},
        ...['/private/weights','__proto__','{env:SECRET}','https://private/user'].map(name=>({...a,id:name,name}))];
    const state={models,selected:a,one:false};
    const provider=()=>openCodeConfig(11744,state).providers['glimmer-windows'];
    for (const selected of [a,b]) {
        state.selected=selected;
        const tools=provider().models;
        assert.deepEqual(Object.keys(tools).sort(),['Brush Image','Brush Image 2','Glimmer One Image']);
        assert.equal(tools['Glimmer One Image'].body,undefined);
        assert.deepEqual(openCodeRows(localCatalog(state,false,undefined,{agent:true})).map(m=>m.id),['Brush',alias]);
        for (const [key,target] of [['Brush Image 2',a],['Brush Image',b]]) {
            const tool=tools[key];
            assert.equal(tool.type,'image');
            assert.equal(tool.modelID,alias);
            assert.equal(tool.body.image_model,target.name);
            const request={model:tool.modelID,...tool.body,prompt:'test',size:'1360x768'};
            assert.equal(localTarget(state,'/v1/images/generations',request),target);
            assert.equal(request.size,'1344x768');
        }
    }
    const file=path.join(dir,'opencode.json');
    fs.writeFileSync(file,JSON.stringify(openCodeConfig(11744,state)));
    const entry=oneBinding(configs(dir,{OPENCODE_CONFIG:file}),alias,models);
    assert.equal(entry.port,11744);
    assert.ok(dedicated(entry));
    models.push({...b,id:'other'});
    assert.equal(provider().models['Brush Image'],undefined);
    state.models=[text,{...a,name:'editor',imageMode:'edit'}];
    state.selected=text;
    assert.equal(provider().models,undefined);
});

test('OpenCode 图片配置保留括号目录名，仍过滤私有 ID 和配置表达式',()=>{
    const {openCodeConfig,agentConnectionText}=require('../Windows/model-routing.cjs');
    const pictures=['Qwen-Image-Turbo (1)','owner/Qwen-Image [8bit]','[8bit] Qwen-Image'].map(name=>({id:name,name,backend:'Diffusers',imageMode:'both'}));
    const state={selected:pictures[0],models:[...pictures],one:true};
    assert.ok(!agentConnectionText(11744,state).includes(pictures[0].name));
    for (const name of ['C:/private/model (1)','model [8bit] {env:SECRET}','x({file:private})','ip:secret@host (1)'])
        state.models.push({...pictures[0],id:name,name});
    const tools=openCodeConfig(11744,state).providers['glimmer-windows'].models;
    assert.deepEqual(Object.keys(tools).sort(),['Glimmer One Image',...pictures.map(m=>m.name)].sort());
    for (const item of pictures) {
        const tool=tools[item.name];
        assert.equal(tool.body.image_model,item.name);
        assert.equal(localTarget(state,'/v1/images/generations',{model:tool.modelID,...tool.body,prompt:'test'}),item);
    }
});

test('本机 Agent 汇总不同模型的工具与思考能力，单项、详情和网络列表按各自范围返回',()=>{
    const agent={id:'a',backend:'GGUF',name:'agent',capabilities:['文本','工具']};
    const reasoner={id:'b',backend:'GGUF',name:'reasoner',capabilities:['文本','思考']};
    const state={models:[agent,reasoner],selected:agent,one:true,recent:[]};
    const rows=localCatalog(state,false,undefined,{agent:true});
    assert.deepEqual(rows.map(m=>m.capabilities.reasoning),[true,undefined,true]);
    assert.deepEqual(rows.map(m=>m.capabilities.tools),[true,true,false]);
    for (const row of rows) assert.deepEqual(localCatalog(state,false,row.id,{agent:true}),[row]);
    assert.equal(localCatalog(state,false,alias)[0].capabilities.reasoning,undefined);
});

test('旧缓存中英文能力别名的展示与 One 实际选模一致',()=>{
    const plain={id:'a',name:'plain',backend:'GGUF',capabilities:['text']};
    const agent={id:'b',name:'agent',backend:'GGUF',capabilities:['completion','tool_calling']};
    const reader={id:'c',name:'reader',backend:'GGUF',capabilities:['text','CHAT_VISION','thinking']};
    const state={selected:plain,models:[plain,agent,reader],one:true,ready:true,recent:[]};
    const pick=fields=>localTarget(state,'/v1/chat/completions',{model:alias,...fields});
    const messages=[{content:[{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}];
    assert.equal(pick({messages}),reader);
    assert.equal(pick({messages,text_model:'plain'}),undefined);
    assert.equal(pick({tool_choice:'required'}),agent);
    assert.equal(pick({thinking:true}),reader);
    const one=localCatalog(state,false,alias,{agent:true})[0];
    assert(one.capabilities.tools && one.capabilities.chat_vision && one.capabilities.reasoning);
});

test('One 识别续轮的强制工具选择，视觉和明确点名优先，关闭和空选择不触发切换',()=>{
    const plain={id:'a',name:'plain',backend:'GGUF',capabilities:['文本']};
    const agent={id:'b',name:'tools',backend:'GGUF',capabilities:['文本','工具']};
    const reader={id:'c',name:'reader',backend:'GGUF',capabilities:['文本','视觉']};
    const state={selected:plain,models:[plain,agent,reader],one:true,ready:true,recent:[]};
    const pick=(fields,route='/v1/chat/completions')=>localTarget(state,route,{model:alias,...fields});
    const choice={type:'function',function:{name:'lookup'}};
    assert.equal(pick({tool_choice:'required'}),agent);
    assert.equal(pick({tool_choice:choice}),agent);
    assert.equal(pick({tool_choice:{type:'function',name:'lookup'}},'/v1/responses'),agent);
    assert.equal(pick({function_call:{name:'lookup'}}),agent);
    assert.equal(pick({tool_choice:'none',function_call:{name:'lookup'}}),plain);
    assert.equal(pick({tool_choice:{type:'function',name:' '}}),plain);
    assert.equal(pick({tool_choice:'auto'}),plain);
    assert.equal(pick({tool_choice:choice,text_model:plain.name}),plain);
    assert.equal(pick({tool_choice:'required',input:[{type:'input_image',file_id:'file'}]},'/v1/responses'),reader);
});

test('原生接口只在 Ollama 中判重，One 选模与列表一致，其他入口保持原有身份',()=>{
    const gguf={id:'a',name:'same',backend:'GGUF',capabilities:['文本']};
    const native={id:'b',name:'same',backend:'Ollama',capabilities:['文本','视觉','工具']};
    const plain={id:'c',name:'plain',backend:'Ollama',capabilities:['文本']};
    const state={selected:gguf,models:[gguf,native,plain],one:true,ready:true,recent:[plain.id]};
    const tags=()=>localCatalog(state,true).map(row=>row.name);
    const chat=(model,fields={})=>localTarget(state,'/api/chat',{model,...fields});
    const openai=(model,fields={})=>localTarget(state,'/v1/chat/completions',{model,...fields});
    assert.deepEqual(tags(),[alias,'same','plain']);
    assert.equal(chat('same'),native);
    assert.equal(chat('same:latest'),native);
    assert.equal(localTarget(state,'/api/show',{name:'same'}),native);
    assert.equal(localTarget(state,'/api/generate',{model:alias,images:['AA==']}),native);
    assert.equal(chat(alias,{tools:[{type:'function'}]}),native);
    assert.equal(chat(alias),plain);
    assert.equal(openai('same'),gguf);
    assert.equal(openai(alias,{text_model:'same'}),undefined);
    assert.equal(localTarget(state,'/api/chat',{}),undefined);
    state.one=false;
    assert.equal(localTarget(state,'/api/chat',{}),undefined);
    state.models.push({...native,id:'d',backend:'Ollama 服务'});
    assert.deepEqual(tags(),['plain',alias]);
    assert.equal(chat('same'),undefined);
    assert.equal(chat('same:latest'),undefined);
    state.selected=native;
    assert.equal(localTarget(state,'/api/chat',{}),native);
    assert.deepEqual(tags(),['same','plain',alias]);
    assert.equal(chat('same'),native);
});

test('本机分组按对话、图片和视频分别标记可用选择器，不混淆同名量化或泄露私有标签',()=>{
    const {entry}=require('../Windows/model-metadata.cjs');
    const text=entry('GGUF','qwen4-35b-a3b-Q4_K_M','C:\\private\\model.gguf');
    const image={id:'i',name:text.name,backend:'Diffusers',imageMode:'both',badges:['SAFETENSORS']};
    const video={...image,id:'v',imageMode:'video'};
    text.badges.push('/private/name','token-secret','C:\\private','127.0.0.1:1234');
    const state={models:[image,text,video],selected:video,one:true,ready:true,recent:[]};
    const list=()=>localCatalog(state,false,undefined,{agent:true});
    const [one,row]=list();
    const {openCodeConfig,openCodeRows}=require('../Windows/model-routing.cjs');
    const config=openCodeConfig(11600,state);
    const profile=config.providers['glimmer-windows'];
    assert.equal(profile.name,'Glimmer · Windows');
    assert.equal(profile.models['Glimmer One Image'].type,'image');
    assert.equal(profile.models['Glimmer One Image'].modelID,alias);
    assert.deepEqual(openCodeRows(list()).map(r=>r.id),[alias,text.name]);
    assert.doesNotMatch(JSON.stringify(config),/token-secret|private/);
    assert.equal(profile.models[text.name+' Image'].body.image_model,image.name);
    assert.equal(profile.models[text.name],undefined);
    assert.equal(one.variants,undefined);
    assert.deepEqual(row.variants.map(v=>v.output),['text','image','video']);
    assert.deepEqual(row.variants[0],{name:'Qwen4 35B-A3B',output:'text',features:['GGUF','Q4_K_M'],selector:'text_model'});
    assert.doesNotMatch(JSON.stringify(row),/private|token-secret|127\.0\.0\.1/i);
    assert.deepEqual(row,localCatalog(state,false,row.id,{agent:true})[0]);
    assert.equal(localCatalog(state,false,row.id)[0].variants,undefined);
    for (const [index,route,target] of [[0,'chat/completions',text],[1,'images/generations',image],[2,'videos/generations',video]]) {
        const v=row.variants[index];
        assert.equal(localTarget(state,'/v1/'+route,{model:alias,[v.selector]:row.id}),target);
    }
    state.models.push({...text,id:'duplicate'});
    state.selected=text;
    const duplicate=list()[1].variants;
    assert.equal(duplicate[0].requires_selection,true);
    assert.equal(duplicate[0].selector,undefined);
    assert.equal(duplicate[1].selector,'image_model');
    assert.equal(localTarget(state,'/v1/chat/completions',{model:alias,text_model:text.name}),undefined);
});

test('Ollama 最新标签只对未带标签的模型生效，避免错误唤醒或绑定 OpenCode',()=>{
    const {binding}=require('../Windows/ports.cjs');
    for (const [name,id,valid] of [
        ['qwen:4bit','qwen:4bit:latest',false],['qwen:latest','qwen:latest:latest',false],
        ['registry:123/library/qwen:latest','registry:123/library/qwen',true],['qwen','qwen:latest',true]
    ]) {
        const item={backend:'Ollama',name,id:'model'};
        const state={selected:item,models:[item],one:true,ready:false,recent:[]};
        const provider={models:[id]};
        for (const route of ['/api/chat','/v1/chat/completions']) {
            assert.equal(localTarget(state,route,{model:id}),valid ? item:undefined,id);
        }
        assert.equal(binding([provider],item),valid ? provider:undefined,id);
    }
});

test('One 本机音视频输入匹配对话能力，视频生成与网络共享不混用',()=>{
    const text={id:'t',name:'text',backend:'GGUF',capabilities:['text']};
    const audio={...text,id:'a',name:'audio',capabilities:['text','audio']};
    const reader={...text,id:'v',name:'movie',capabilities:['text','video']};
    const movie={id:'m',name:'movie',backend:'Diffusers',imageMode:'video'};
    const omni={...text,id:'o',name:'omni',capabilities:['文本','视觉','音频','视频','工具']};
    const state={selected:text,models:[text,movie,audio,reader,omni],one:true,ready:true,recent:[]};
    const sound={type:'input_audio',input_audio:{data:'AQ==',format:'wav'}};
    const clip={type:'video_url',video_url:{url:'data:video/mp4;base64,AA=='}};
    const pick=(content,extra={})=>localTarget(state,'/v1/chat/completions',{model:alias,messages:[{role:'user',content}],...extra});
    assert.equal(pick([sound]),audio);
    assert.equal(pick([clip]),reader);
    assert.equal(pick([sound,clip]),omni);
    assert.equal(pick([sound],{tools:[{}]}),omni);
    assert.equal(pick([sound],{text_model:text.name}),undefined);
    assert.equal(pick([{type:'input_audio',input_audio:{data:' '}}]),text);
    assert.equal(localTarget(state,'/v1/responses',{model:alias,input:[{type:'input_video',file_id:'clip'}]}),reader);
    assert.equal(localTarget(state,'/v1/videos/generations',{model:alias}),movie);
    const info=localCatalog(state,false,alias,{agent:true})[0];
    assert.deepEqual(info.input_modalities,['text','image','audio','video']);
    assert.deepEqual(info.architecture.input_modalities,info.input_modalities);
    assert.deepEqual(info.capabilities.input,info.input_modalities);
    assert.deepEqual(info.output_modalities,['text','video']);
    assert.deepEqual(localCatalog(state,false,alias)[0].input_modalities,info.input_modalities);
    state.models.pop();
    assert.equal(pick([sound,clip]),undefined);
    assert.equal(pick([sound,{type:'image_url',image_url:'file'}]),undefined);
});

test('同名图片和视频在 Agent 分组中按输出类型固定名称，切换不改变详情',()=>{
    const image={id:'i',name:'same',modelName:'Canvas',backend:'Diffusers',imageMode:'both'};
    const video={...image,id:'v',modelName:'Movie',imageMode:'video'};
    for(const selected of [image,video]){
        const state={selected,models:[video,image],one:true,recent:[]};
        const row=localCatalog(state,false,undefined,{agent:true})[1];
        assert.equal(row.name,'Canvas');
        assert.deepEqual(row.variants.map(v=>v.name),['Canvas','Movie']);
        assert.deepEqual(localCatalog(state,false,'same',{agent:true}),[row]);
    }
});

test('旧目录仅声明一种媒体能力时，指定模型也须满足全部输入，完全未知时允许尝试',()=>{
    const vision={id:'v',name:'see',backend:'GGUF',capabilities:['CHAT_VISION']};
    const unknown={id:'u',name:'unknown',backend:'本机 API',capabilities:['tools']};
    const state={selected:vision,models:[vision,unknown],one:true,recent:[]};
    const input={type:'image_url',image_url:{url:'file'}},audio={type:'input_audio',input_audio:{data:'AQ=='}};
    const pick=(text_model,content)=>localTarget(state,'/v1/chat/completions',{model:alias,text_model,messages:[{role:'user',content}]});
    assert.equal(pick('see',[input]),vision);
    assert.equal(pick('see',[input,audio]),undefined);
    assert.equal(pick('see',[audio]),undefined);
    assert.equal(pick('unknown',[audio]),unknown);
});

test('One 根据内嵌文件类型匹配对话模型，不把附件名或外部链接当成媒体依据',()=>{
    const chat=(name,...caps)=>({id:name,name,backend:'GGUF',capabilities:['文本',...caps]});
    const plain=chat('plain'),image=chat('image','视觉'),audio=chat('audio','音频'),video=chat('video','视频');
    const omni=chat('omni','视觉','音频','视频','工具');
    const state={selected:plain,models:[plain,image,audio,video,omni],one:true,recent:[]};
    const file=type=>({type:'file',file:{file_data:'data:'+type+';base64,AQ=='}});
    const pick=(content,opts={})=>localTarget(state,'/v1/chat/completions',{model:alias,messages:[{role:'user',content}],...opts});
    const response=opts=>localTarget(state,'/v1/responses',{model:alias,...opts});
    const clip={type:'input_file',file_url:'data:video/mp4;base64,AQ=='};
    assert.equal(pick([file('image/jpeg')]),image);
    assert.equal(pick([file('AUDIO/wav')]),audio);
    assert.equal(pick([file('image/png'),file('audio/ogg')]),omni);
    assert.equal(pick([file('video/mp4')],{text_model:'plain'}),undefined);
    assert.equal(response({input:[clip]}),video);
    assert.equal(response({prompt:{id:'p',variables:{clip}}}),video);
    assert.equal(response({input:[{type:'function_call_output',call_id:'id',output:[clip]}]}),omni);
    assert.equal(pick([file('application/pdf'),{type:'file',file:{filename:'x.png',file_url:'https://example.invalid/x.png'}}]),plain);
});

test('同名图片或视频的显示别名不能绕过 One 选择器判重，手选后仍可直接使用',()=>{
    for (const [imageMode,selector,route] of [['both','image_model','/v1/images/generations'],['video','video_model','/v1/videos/generations']]) {
        const current={id:'a',name:'same',modelName:'Canvas',backend:'Diffusers',imageMode};
        const other={...current,id:'b',modelName:'Brush'};
        const state={selected:current,models:[current,other],one:true,recent:[]};
        const choose=name=>localTarget(state,route,{model:alias,[selector]:name});
        assert.equal(choose('same'),undefined);
        assert.equal(choose('Canvas'),undefined);
        assert.equal(localTarget(state,route,{model:'same'}),current);
        assert.equal(localTarget(state,route,{model:alias}),current);
        state.models.pop();
        assert.equal(choose('Canvas'),current);
    }
});

test('One 按实际上下文、内存与历史速度选模，保持会话和备选约束',()=>{
    for (const row of require('./one-routing.json')) {
        const models=['base','light','fast'].map((name,i)=>({name,id:name,backend:'Ollama',
            size:[100,row.lightSize??50,120][i],maxContext:[row.baseLimit??8192,4096,32768][i],
            capabilities:i===0 && row.tools ? ['文本','工具','思考']:['文本']}));
        if (row.fastTools) models[2].capabilities.push('工具');
        row.levels?.forEach((levels,i)=>models[i].reasoningLevels=levels);
        if (row.afterMedia) models.push({id:'photo',name:'photo',backend:'Diffusers',imageMode:'both'});
        const state={models,selected:row.afterMedia ? models[3]:models[0],recent:row.afterMedia ? ['photo','base']:[],one:true,ready:row.ready===true,
            lowMemory:()=>row.low,speed:m=>row.speeds?.[models.indexOf(m)],
            contextLimit:m=>m===models[0] ? row.actual || row.saved*1024 || m.maxContext:m.maxContext};
        const body={model:row.model??alias,messages:[{role:'user',content:'字'.repeat(row.chars??1)}],...row.body};
        if (row.toolChars) body.input=[{type:'custom_tool_call',name:'read',call_id:'a',input:'字'.repeat(row.toolChars)},
            {type:'custom_tool_call_output',call_id:'a',output:'ok'},{role:'user',content:'next'}];
        const pick=()=>localTarget(state,row.route??'/v1/chat/completions',body,row.exclude);
        if (row.error) assert.throws(pick,{statusCode:row.error},row.case);
        else assert.equal(pick()?.name??null,row.pick,row.case);
    }
});

test('One 当前未选择思考模型时只报告一致的档位，保留每个模型的独立选择',()=>{
    const a={id:'a',name:'A',backend:'GGUF',reasoningLevels:['low','high']};
    const b={...a,id:'b',name:'B'};
    const photo={id:'p',name:'photo',backend:'Diffusers',imageMode:'strength'};
    const plain={id:'c',name:'plain',backend:'GGUF',capabilities:['文本']};
    const state={selected:photo,models:[a,b,photo,plain],one:true,recent:['b'],reasoningChoice:m=>m===a?'high':'low'};
    const one=()=>localCatalog(state,false,alias,{agent:true})[0];
    assert.equal(localTarget(state,'/v1/chat/completions',{model:alias,messages:[{role:'user',content:'Hi'}]}),b);
    for (const selected of [photo,plain]) {
        state.selected=selected;
        const rows=localCatalog(state,false,undefined,{agent:true});
        assert.deepEqual(one().reasoning_levels,['low','high']);
        assert.equal(one().reasoning_effort,undefined);
        assert.equal(rows[0].reasoning_effort,undefined);
        assert.deepEqual(rows.filter(r=>['A','B'].includes(r.id)).map(r=>r.reasoning_effort),['high','low']);
    }
    state.selected=b;
    assert.equal(one().reasoning_effort,'low');
    state.selected=photo;
    state.reasoningChoice=()=>'high';
    assert.equal(one().reasoning_effort,'high');
});

test('One 仅公布可共用的思考档位，不伪造默认选择或影响单模型',()=>{
    const {openCodeRows}=require('../Windows/model-routing.cjs');
    const a={id:'a',name:'A',backend:'GGUF',reasoningLevels:['none','low','high']};
    const b={id:'b',name:'B',backend:'GGUF',reasoningLevels:['medium','high','xhigh']};
    const state={selected:a,models:[a,b],one:true,recent:[],reasoningChoice:()=>'low'};
    const catalog=()=>localCatalog(state,false,undefined,{agent:true});
    assert.deepEqual(catalog().map(m=>m.reasoning_levels),[['high'],['low','high'],['medium','high','xhigh']]);
    assert.equal(catalog()[0].reasoning_effort,undefined);
    state.selected=b;
    assert.deepEqual(localCatalog(state)[0].reasoning_levels,['high']);
    b.reasoningLevels=['medium','xhigh'];
    assert.deepEqual(openCodeRows(catalog())[0].reasoning.supported_efforts,[]);
    assert.equal(catalog()[0].reasoning_effort,undefined);
    b.reasoningLevels=['none','on'];
    assert.equal(catalog()[0].reasoning_levels,undefined);
    delete b.reasoningLevels;
    Object.assign(b,{name:'Qwen4-35B',backend:'Strata',capabilities:['文本']});
    assert.equal(catalog()[0].reasoning_levels,undefined);
    assert.equal(localTarget(state,'/v1/chat/completions',{model:alias,think:true,messages:[{role:'user',content:'Hi'}]}),b);
    assert.throws(()=>applyReasoning({reasoning_effort:'xhigh'},a,'/v1/chat/completions','low',true),{statusCode:422});
});

test('只有客户端显式要求思考时才引导 One 选模，模型偏好不改变调度',()=>{
    const text={id:'t',name:'t',backend:'GGUF',capabilities:['文本','工具']};
    const smart={id:'s',name:'s',backend:'GGUF',capabilities:['文本','思考']};
    const vision={id:'v',name:'v',backend:'GGUF',capabilities:['文本','视觉']};
    const state={selected:text,models:[text,smart,vision],one:true,ready:true,reasoningEffort:'medium'};
    const pick=fields=>localTarget(state,'/v1/chat/completions',{model:alias,messages:[{role:'user',content:'Hi'}],...fields});
    assert.equal(pick(),text);
    assert.equal(pick({reasoning_effort:'medium'}),smart);
    assert.equal(pick({reasoning_effort:'none'}),text);
    assert.equal(pick({chat_template_kwargs:{enable_thinking:false}}),text);
    assert.equal(pick({tools:[{type:'function'}]}),text);
    assert.equal(pick({messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}]}),vision);
    const {openCodeRows}=require('../Windows/model-routing.cjs');
    const list=()=>openCodeRows(localCatalog(state,false,undefined,{agent:true}));
    assert.deepEqual(list()[0].architecture.input_modalities,['text','image','file']);
    assert.ok(list()[0].supported_parameters.includes('reasoning'));
    state.models.pop();
    assert.deepEqual(list().map(m=>m.id),[alias,'t','s']);
    assert.deepEqual(list()[0].architecture.input_modalities,['text','file']);
});

test('One 选中明确不支持思考的工具模型时仅剔除思考参数，保留点名和能力未知请求',()=>{
    const a={id:'a',name:'thinker',backend:'GGUF',reasoningLevels:['low','high']};
    const b={id:'b',name:'worker',backend:'GGUF',capabilities:['文本','工具'],reasoningLevels:[]};
    const state={selected:a,models:[a,b],one:true,ready:true,recent:[]};
    const chat='/v1/chat/completions';
    const base={model:alias,messages:[{role:'user',content:'Hi'}],tool_choice:'required',max_tokens:32};
    const body={...base,reasoning_effort:'low',thinking_budget:8,chat_template_kwargs:{enable_thinking:true,reasoning_effort:'low',other:1}};
    const target=localTarget(state,chat,body);
    assert.equal(target,b);
    assert.equal(applyReasoning(body,target,chat,'auto',true),undefined);
    assert.deepEqual(body,{...base,chat_template_kwargs:{other:1}});
    for (const [route,fields] of [['/v1/responses',{reasoning:{effort:'low'}}],['/api/chat',{think:'low'}],
        ['/api/generate',{think:true}], [chat,{reasoning_effort:'low',enable_thinking:true,thinking:{type:'enabled'},chat_template_kwargs:{reasoning_effort:'low'}}]]) {
        for (const [model,one] of [[b,false],[{...b,reasoningLevels:undefined},true],[b,true]]) {
            const input=structuredClone(fields);
            applyReasoning(input,model,route,'auto',one);
            assert.deepEqual(input,one && model===b ? {}:fields);
        }
    }
});

test('思考强度至少需要两种可调档位，只有开关或固定值也保持开启',()=>{
    const model={id:'a',backend:'GGUF',name:'test',capabilities:['文本','思考']};
    const send=(choice,body={},route='/v1/chat/completions')=>{
        applyReasoning(body,model,route,choice);
        return body;
    };
    assert.deepEqual(effortOptions(model),[]);
    const enabled={chat_template_kwargs:{enable_thinking:true}};
    assert.deepEqual(send('high'),enabled);
    model.reasoningLevels=['high'];
    assert.deepEqual(effortOptions(model),[]);
    assert.deepEqual(send('auto'),{reasoning_effort:'high'});
    model.reasoningLevels=['on','none','on','bogus'];
    assert.deepEqual(effortOptions(model),[]);
    assert.deepEqual(send('none',{chat_template_kwargs:{custom:1,enable_thinking:false}}),
        {chat_template_kwargs:{custom:1,enable_thinking:true}});
    assert.deepEqual(send('auto'),enabled);
    assert.deepEqual(send('auto',{},'/api/chat'),{think:true});
    assert.deepEqual(send('none',{think:false},'/api/generate'),{think:true});
    assert.deepEqual(send('on',{think:false}),{...enabled,think:true});
    assert.deepEqual(send('high'),enabled);
    model.reasoningLevels=['none','minimal','high','max'];
    assert.deepEqual(effortOptions(model),['minimal','high','max']);
    assert.deepEqual(send('auto'),{reasoning_effort:'high'});
    assert.deepEqual(send('low'),{reasoning_effort:'high'});
    assert.deepEqual(send('max'),{reasoning_effort:'max'});
    assert.deepEqual(send('minimal',{reasoning:{summary:'auto'}},'/v1/responses'),{reasoning:{summary:'auto',effort:'minimal'}});
    assert.deepEqual(send('none'),{reasoning_effort:'high'});
    assert.deepEqual(send('high',{reasoning_effort:'none'}),{reasoning_effort:'high'});
    assert.deepEqual(send('high',{},'/api/generate'),{think:'high'});
    assert.deepEqual(send('high',{},'/api/show'),{});
    assert.deepEqual(effortOptions({...model,backend:'Diffusers'}),[]);
    model.capabilities=['文本'];
    model.reasoningLevels=[];
    assert.deepEqual(send('max'),{});
});

test('关闭字段不覆盖模型思考，保留有效正强度、正预算、其他模板与输出上限',()=>{
    const model={id:'t',name:'Qwen4',backend:'Strata',capabilities:['文本','思考'],
        reasoningLevels:['none','medium','xhigh'],defaultReasoningLevel:'xhigh'};
    const send=(args,choice='auto')=>{
        applyReasoning(args,model,'/v1/chat/completions',choice);
        return args;
    };
    assert.deepEqual(send({think:false,enable_thinking:false,thinking:{type:'disabled'},reasoning:{enabled:false,effort:'none'},
        chat_template_kwargs:{enable_thinking:false,reasoning_effort:'off',custom:true},thinking_budget:0,max_tokens:4}),
        {reasoning_effort:'xhigh',think:true,enable_thinking:true,thinking:{type:'enabled'},reasoning:{enabled:true},
            chat_template_kwargs:{custom:true,reasoning_effort:'xhigh',enable_thinking:true},max_tokens:4});
    assert.deepEqual(send({reasoning_effort:'off',reasoning:{effort:'medium'}}),{reasoning_effort:'medium'});
    assert.deepEqual(send({reasoning_effort:'low'},'medium'),{reasoning_effort:'medium'});
    assert.deepEqual(send({think:false,thinking_budget:384}),{think:true,thinking_budget:384,reasoning_effort:'xhigh'});
    assert.deepEqual(send({thinking:{type:'enabled',budget_tokens:128}}),
        {thinking:{type:'enabled',budget_tokens:128},reasoning_effort:'xhigh'});
    assert.deepEqual(send({thinking:{enabled:false,budget_tokens:0}}),{thinking:{enabled:true},reasoning_effort:'xhigh'});
    model.defaultReasoningLevel='none';
    assert.deepEqual(send({}),{reasoning_effort:'medium'});
    model.reasoningLevels=['minimal','low'];
    assert.deepEqual(send({}),{reasoning_effort:'low'});
    model.reasoningLevels=[];
    model.capabilities=['文本'];
    assert.deepEqual(send({}),{});
});

test('MLX 服务同步模板与接口强度，Ollama 使用 MLX 权重时仍走自身协议',()=>{
    const model={id:'t',name:'Qwen4',backend:'本机 API',reasoningLevels:['low','high']};
    for (const owner of ['mlx','mlx_lm','mlx-vlm','MLX.LM']) {
        const body={reasoning_effort:'LOW',chat_template_kwargs:{keep:'yes',enable_thinking:false}};
        applyReasoning(body,{...model,owner},'/v1/chat/completions','high');
        assert.deepEqual(body,{reasoning_effort:'low',chat_template_kwargs:{keep:'yes',reasoning_effort:'low',enable_thinking:true}});
    }
    const body={};
    applyReasoning(body,{...model,backend:'Ollama 服务',badges:['MLX'],owner:'mlx'},'/v1/chat/completions','high');
    assert.deepEqual(body,{reasoning_effort:'high'});
});

test('Agent-Helper 区分模型上限、配置值和已加载的上下文，统一入口仅承诺公共能力',()=>{
    const {openCodeRows}=require('../Windows/model-routing.cjs');
    const a={id:'a',name:'A',backend:'GGUF',maxContext:32768,reasoningLevels:['high','none','low']};
    const b={id:'b',name:'B',backend:'GGUF',maxContext:65536};
    const image={id:'img',name:'canvas',backend:'Diffusers',imageMode:'strength'};
    const video={id:'vid',name:'movie',backend:'Diffusers',imageMode:'video',videoSizes:['704x448']};
    const state={selected:a,models:[a,b,image,video],one:true,contextLimit:m=>m===a ? 16384:m.maxContext,
        reasoningChoice:()=>'low',mediaDefaults:m=>m===image?'1024x1024':{size:'704x448',seconds:4}};
    const catalog=()=>localCatalog(state,false,undefined,{agent:true});
    const [one,first,,pic,film]=catalog();
    assert.equal(one.context_length,16384);
    assert.equal(one.reasoning_effort,'low');
    assert.deepEqual(one.reasoning_levels,['low','high']);
    assert.deepEqual(openCodeRows(catalog()).map(r=>r.reasoning?.supported_efforts),[['low','high'],['low','high'],undefined]);
    assert.deepEqual(localCatalog(state)[0].reasoning_levels,['low','high']);
    assert.equal(localCatalog(state)[0].reasoning_effort,undefined);
    assert.equal(first.context_length,16384);
    assert.equal(first.max_context,32768);
    assert.deepEqual(first.reasoning_levels,['low','high']);
    assert.equal(first.reasoning_effort,'low');
    assert.equal(pic.image_parameters.size,'1024x1024');
    assert.equal(pic.image_parameters.supports_strength,true);
    assert.equal(film.video_parameters.seconds,4);
    assert.equal(pic.context_length,undefined);
    assert.equal(localCatalog(state)[0].context_length,undefined);
    state.contextLimit=m=>m===a ? 8192:m.maxContext;
    assert.deepEqual(openCodeRows(catalog()).map(m=>m.context_length),[8192,8192,65536]);
    state.contextLimit=m=>m===a ? 65536:undefined;
    assert.equal(catalog()[0].context_length,undefined);
    assert.equal(catalog()[1].context_length,32768);
});
