'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {alias,localCatalog,localTarget}=require('../Windows/model-routing.cjs');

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
    assert.deepEqual(localCatalog(state,false,alias)[0].input_modalities,['text','image']);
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
        if (row.afterMedia) models.push({id:'photo',name:'photo',backend:'Diffusers',imageMode:'both'});
        const state={models,selected:row.afterMedia ? models[3]:models[0],recent:row.afterMedia ? ['photo','base']:[],one:true,ready:row.ready===true,
            lowMemory:()=>row.low,speed:m=>row.speeds?.[models.indexOf(m)],
            contextLimit:m=>m===models[0] ? row.actual || row.saved*1024 || m.maxContext:m.maxContext};
        const body={model:row.model??alias,messages:[{role:'user',content:'字'.repeat(row.chars??1)}],...row.body};
        if (row.toolChars) body.input=[{type:'custom_tool_call',name:'read',call_id:'a',input:'字'.repeat(row.toolChars)},
            {type:'custom_tool_call_output',call_id:'a',output:'ok'},{role:'user',content:'next'}];
        assert.equal(localTarget(state,row.route??'/v1/chat/completions',body,row.exclude)?.name??null,row.pick,row.case);
    }
});
