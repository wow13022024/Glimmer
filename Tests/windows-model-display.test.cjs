'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {rules,entry,readMetadata,contextLimit}=require('../Windows/model-metadata.cjs');
const {createModelDisplay}=require('../Windows/model-display.js');

test('共用名称规则，显示标签增减时重新判断哪些特性可省去',()=>{
    const display=createModelDisplay(rules);
    for (const [name,badges,title] of require('./model-titles.json')) {
        const item={name,badges};
        assert.equal(display.displayTitle(item),title);
        assert.equal(item.name,name);
    }
    const qwen=entry('GGUF','qwen4-35b-a3b-Q4_K_M');
    assert.equal(display.displayTitle(qwen),'Qwen4 35B-A3B');
    assert.equal(display.displayTitle(qwen,['GGUF']),'Qwen4 35B-A3B-Q4_K_M');
    assert.equal(display.displayTitle(qwen),'Qwen4 35B-A3B');
});

test('GGUF 表与其他常用精度在横线、服务后缀和括号写法下保留模型身份',()=>{
    const {families,extraPrecisions}=require('./model-search.json');
    const precisions=new Set([...rules.ggufTypes.filter(Boolean),...extraPrecisions]);
    const display=createModelDisplay(rules);
    for (const stem of families) {
        const title=display.displayTitle(entry('LM Studio',stem));
        for (const tag of precisions) {
            for (const name of [stem+'-'+tag,stem+'@'+tag.toLowerCase(),stem+' ['+tag+']']) {
                display.update([entry('LM Studio',name)]);
                const [row]=display.search('');
                assert.equal(row.title,title,name);
                assert.equal(row.features,'LM STUDIO · '+tag,name);
                assert.equal(row.model.name,name);
            }
        }
    }
});

test('主界面简写量化，选择列表保留全称，搜索支持两种写法',()=>{
    const display=createModelDisplay(rules);
    for (const [full,short] of require('./model-badges.json')) {
        assert.equal(display.compactBadge(full),short,full);
    }
    const versions=['UD-Q4_K_XL','Q4_K_M','Q5_K_S'].map(q=>entry('GGUF','Orbit-7B-'+q));
    display.update(versions);
    assert.deepEqual(display.search('').map(r=>r.features),['GGUF · UD-Q4_K_XL','GGUF · Q4_K_M','GGUF · Q5_K_S']);
    for (const q of ['UD-4BIT','ud 4bit','UD-Q4_K_XL']) {
        assert.deepEqual(display.search(q).map(r=>r.model.id),[versions[0].id],q);
    }
    assert.deepEqual(display.search('4bit').map(r=>r.model.id),versions.slice(0,2).map(m=>m.id));
    assert.deepEqual(display.search('5BIT').map(r=>r.model.id),[versions[2].id]);
});

test('去审查仅作独立特性，同名模型保留原始 ID、搜索与明确选模',()=>{
    const {localCatalog,localTarget,alias}=require('../Windows/model-routing.cjs');
    const display=createModelDisplay(rules);
    const models=['qwen4-35b-a3b-ud-q4_k_xl','qwen4-35b-a3b-abliterated-ud-q4-k-xl']
        .map(name=>entry('Strata',name));
    const [standard,variant]=models;
    assert.deepEqual(variant.badges,['Strata','UD-Q4_K_XL','ABLITERATED']);
    assert.deepEqual(standard.badges,['Strata','UD-Q4_K_XL']);
    display.update(models);
    assert.deepEqual(display.search('Qwen4 35B-A3B').map(r=>r.title),['Qwen4 35B-A3B','Qwen4 35B-A3B']);
    for(const q of ['去审查','abliterated',variant.name]) {
        assert.deepEqual(display.search(q).map(r=>r.model.id),[variant.id]);
    }
    assert.deepEqual(display.search('UD-Q4_K_XL').map(r=>r.model.id),models.map(m=>m.id));
    const state={models,selected:standard,one:true,recent:[],ready:true};
    const catalog=localCatalog(state,false,undefined,{agent:true});
    for (const m of models) {
        assert.equal(catalog.find(row=>row.id===m.name).name,'Qwen4 35B-A3B');
        assert.strictEqual(localTarget(state,'/v1/chat/completions',{model:alias,text_model:m.name}),m);
    }
    const replaced={...state,models:[variant],selected:variant};
    assert.equal(localTarget(replaced,'/v1/chat/completions',{model:alias,text_model:standard.name}),undefined);
});

test('引擎声明的去审查仅在技术行出现一次，保留工具和视觉能力',()=>{
    const item=readMetadata(entry('本机 API','Orbit-7B-Q4-K-M-DFlash2'),
        {capabilities:['text','uncensored','abliterated','tools','vision']});
    const display=createModelDisplay(rules);
    display.update([item]);
    const [row]=display.search('去审查');
    assert.equal(row.features,'本机 API · Q4_K_M · ABLITERATED · DFLASH2');
    assert.equal(row.inputs,'文本 · 视觉 · 工具');
    assert(!readMetadata(entry('本机 API','Orbit-7B'),{capabilities:{uncensored:false}}).badges.includes('ABLITERATED'));
});

test('成对括号仅移除已显示的完整技术词，名称中的相似字符不改变精度',()=>{
    const display=createModelDisplay(rules);
    for (const [suffix,labels] of [
        ['(Abliterated) [UD-Q4_K_XL]',['UD-Q4_K_XL','ABLITERATED']],
        ['（去审查）【UD-Q4-K-XL】',['UD-Q4_K_XL','ABLITERATED']],
        ['(MLX) [NVFP4] 【DFlash2】',['MLX','NVFP4','DFlash2']],
        ...['UD-4BIT','UD-4-bit','UD_4BIT'].map(tag=>[tag,['UD-4BIT']])
    ]) {
        const item=entry('本机 API','Orbit-7B '+suffix);
        assert.deepEqual(item.badges,['本机 API',...labels],suffix);
        assert.equal(display.displayTitle(item),'Orbit 7B',suffix);
    }
    for (const suffix of ['DFlash20-NVFP4X','DFlash2.1-NVFP4.2','(Uncensored Plus)','[Trial NVFP4 Demo]']) {
        assert.deepEqual(entry('GGUF','Orbit-7B-'+suffix+'-Q4_K_M').badges,['GGUF','Q4_K_M']);
    }
});

test('特性词按完整单词匹配，保留发布者、版本及 GGUF 的激活参数量',()=>{
    const display=createModelDisplay(rules);
    for (const name of ['abliterated/Orbit-7B','BlueBird-UncensoredPlus','qwen4-notabliterated','Aurora-未去审查版']) {
        assert(!entry('GGUF',name).badges.includes('ABLITERATED'),name);
    }
    const model=readMetadata({...entry('GGUF','qwen4-35b-a3b-abliterated-UD-Q4-K-XL'),modelName:'Qwen4 35B Uncensored'});
    assert.equal(model.badges.filter(b=>b==='ABLITERATED').length,1);
    assert.equal(display.displayTitle(model),'Qwen4 35B-A3B');
    assert.equal(display.displayTitle({...model,modelName:'Qwen4 32B Uncensored'}),'Qwen4 32B');
    assert.equal(display.displayTitle({...model,modelName:'Qwen4 35B Coder Uncensored'}),'Qwen4 35B Coder');
    for (const name of ['Lab/Orbit-7b-UnCeNsOrEd','Lab/Orbit-7b-去审查','Lab/Orbit-7b.ABLITERATED:latest']) {
        const item=entry('GGUF',name);
        assert(item.badges.includes('ABLITERATED'),name);
        assert.equal(display.displayTitle(item),'Lab/Orbit 7B');
    }
});

test('模型图标按输出能力区分图片、视频和对话，缺少类型依据时保留方框',()=>{
    const {modelIcon}=createModelDisplay(rules);
    const api=entry('本机 API','Qwen-Image');
    assert.equal(modelIcon(api),'box');
    assert.equal(modelIcon({...api,owner:'unknown',capabilities:['embedding']}),'box');
    for (const owner of ['mistral.rs','ProjectMaya','Splash','basalt-ada']) {
        assert.equal(modelIcon({...api,owner}),'square-text');
    }
    for (const capability of ['文本','视觉','image','chat-vision','video','工具','reasoning','insert']) {
        assert.equal(modelIcon({...api,capabilities:[capability]}),'square-text');
    }
    assert.equal(modelIcon(entry('GGUF','Lab')),'square-text');
    assert.equal(modelIcon({...api,capabilities:['文生图','图生视频']}),'video');
    assert.equal(modelIcon({...api,capabilities:['文本','图像编辑']}),'image');
    for (const imageMode of ['both','strength','edit','video']) {
        assert.equal(modelIcon({...api,imageMode,capabilities:['视觉','文本']}),imageMode==='video'?'video':'image');
    }
});

test('同一模型在刷新后补齐能力或更换输出模式，列表同步替换图标',()=>{
    const display=createModelDisplay(rules);
    const api=entry('本机 API','Local');
    for (const [patch,symbol] of [[{},'box'],[{apiEngine:'vllm'},'square-text'],
        [{},'box'],[{owner:'Splash'},'square-text'],[{imageMode:'edit'},'image'],[{imageMode:'video'},'video']]) {
        assert(display.update([{...api,...patch}]));
        assert.equal(display.modelIcon(display.search('')[0].model),symbol);
        assert(!display.update([{...api,...patch}]));
    }
});

test('模型快照只刷新有变动的搜索条目，保留同名模型和原始 ID',()=>{
    const display=createModelDisplay(rules);
    const a=entry('GGUF','qwen4-35b-a3b-Q4_K_M','a');
    const b=entry('GGUF',a.name,'b');
    assert(display.update([a,b]));
    const [first,second]=display.search('');
    assert.deepEqual(display.search('',b.id),[second,first]);
    assert.deepEqual(display.search('qwen4',b.id),[second,first]);
    assert.deepEqual(display.search(''),[first,second],'置顶仅影响当前视图，不能重排索引');
    assert(!display.update(structuredClone([a,b])));
    assert.strictEqual(display.search('QWEN4 35B A3B')[0],first);
    assert.deepEqual(display.search('q4_k_m').map(r=>r.model.id),[a.id,b.id]);
    const changed=readMetadata({...a,modelName:'Aurora-next-v2.1-7b'},{capabilities:['image','tools']});
    assert(display.update([changed,structuredClone(b)]));
    assert.strictEqual(display.search('qwen4_35b_a3b')[1],second);
    assert.equal(display.search('aurora_next v2.1')[0].title,'Aurora-Next-V2.1 7B');
    assert.equal(display.search('v21').length,0);
    assert.equal(display.search('视觉')[0].model.id,a.id);
    assert.deepEqual(display.search('视觉',b.id).map(row=>row.model.id),[a.id]);
    assert(display.update([b]));
    assert.strictEqual(display.search('')[0],second);
    assert.equal(display.search('视觉').length,0);
    assert.deepEqual(display.search('  ').map(r=>r.model.id),[b.id]);
});

test('友好标题不覆盖服务 ID 中的技术标签，重排复用未变的记录',()=>{
    const display=createModelDisplay(rules);
    const {aliases,aliasQueries}=require('./model-search.json');
    const items=aliases.map(quant=>readMetadata({...entry('本机 API','qwen3-8b-'+quant),modelName:'Qwen3 8B'}));
    display.update(items);
    const rows=display.search('');
    for (const [query,indices] of aliasQueries) {
        assert.deepEqual(display.search(query).map(r=>r.model.id),indices.map(i=>items[i].id),query);
    }
    display.update(structuredClone(items).reverse());
    display.search('').forEach((row,i)=>assert.strictEqual(row,rows[rows.length-1-i]));
});

test('名称、引擎、技术标签和能力支持组合搜索，同一条记录必须满足全部条件',()=>{
    const display=createModelDisplay(rules);
    const {names,queries}=require('./model-search.json');
    const models=names.map((n,i)=>readMetadata(entry(i===0?'Strata':'GGUF',n),
        {capabilities:i===1?['text','vision','tools']:['text']}));
    display.update(models);
    for (const [query,expected] of queries) {
        assert.deepEqual(display.search(query).map(r=>r.model.id),expected.map(i=>models[i].id),query);
    }
    const negative=['Uncensored/Orbit-7B','Orbit-未去审查版','Orbit-7B-AbliteratedPlus','Orbit-NVFP4x-DFlash20'];
    display.update([...models,...negative.map(n=>entry('GGUF',n))]);
    for (const term of ['uncensored','去审查','abliterated']) {
        assert.deepEqual(display.search(term).map(r=>r.model.id),[models[0].id],term);
    }
    for (const term of ['DFlash2','NVFP4']) assert.equal(display.search(term).length,0,term);
    for (const name of negative) assert.equal(display.search(name)[0].model.name,name);
});

test('按引擎名搜索，同名服务不会改变本机地址和调用 ID',()=>{
    const display=createModelDisplay(rules);
    const items=['PolyStrata','ProjectMaya','Basalt-Ada','InferSSD'].map((owner,i)=>
        readMetadata({...entry('本机 API','opaque'),owner,servicePort:30000+i},{display_name:'glm-5.3-flash'}));
    display.update(items);
    for (const [i,query] of ['poly strata','Project Maya','BasaltAda','infer_ssd'].entries()) {
        const matches=display.search(query);
        assert.equal(matches.length,1);
        assert.equal(matches[0].title,'GLM-5.3-Flash');
        assert.equal(matches[0].model.servicePort,30000+i);
        assert.equal(matches[0].model.name,'opaque');
        assert.equal(matches[0].model.apiEngine,undefined);
    }
});

test('Ollama 刷新区分标签缺失、明确撤回和单项禁用，保留混合精度',()=>{
    const {combine}=require('../Windows/service-catalog.cjs');
    const base={name:'Orbit-7B',size:42,digest:'a'.repeat(64),servicePort:17889,details:{quantization_level:'Q4_K_M'}};
    const previous=combine([],{models:[{...base,tags:['abliterated','DFlash2']}]});
    previous[0].layerPrecisions=['Q4_K_M','Q6_K'];
    for (const [fields,labels] of require('./model-capabilities.json').serviceTags) {
        const expected=['Ollama 服务','Q4_K_M','Q6_K',...labels];
        const [fresh]=combine([],{models:[{...base,...fields}]},null,null,previous);
        assert.deepEqual(fresh.badges,expected,JSON.stringify(fields));
        const detail=readMetadata({...previous[0]},fields);
        assert.deepEqual(detail.badges,expected,JSON.stringify(fields));
        assert.equal(fresh.id,previous[0].id);
    }
});

test('多模态上下文读取语言模型配置，排除视觉与语音组件的上限',()=>{
    for (const [name,info,expected] of require('./model-capabilities.json').contextLimits) {
        assert.equal(contextLimit(info),expected,name);
    }
});

test('聊天读图与参考图分开识别，明确禁用的能力不由模板补回',()=>{
    for (const [name,info,expected] of require('./model-capabilities.json').metadata) {
        assert.deepEqual(readMetadata(entry('本机 API',name),info).capabilities,expected,name);
    }
});

test('服务模型量化后缀与位数，保留完整调用 ID 和更具体的规格',()=>{
    const display=createModelDisplay(rules);
    for (const [name,info,title,badges] of require('./model-capabilities.json').variants) {
        const model=readMetadata(entry('LM Studio',name),info);
        assert.equal(model.name,name);
        assert.deepEqual(model.badges,badges,name);
        assert.equal(display.displayTitle(model),title,name);
    }
});

test('同一份 MLX 配置同时提供默认精度和逐层精度时保留两个可搜索的标签',()=>{
    const display=createModelDisplay(rules);
    const [name,info]=require('./model-capabilities.json').variants.find(([id])=>id==='qwen4:35b-a3b-dflash2-nvfp4');
    const model=readMetadata(entry('Ollama 服务',name),{...info,runner:'mlx'});
    assert.equal(model.name,name);
    assert.deepEqual(model.badges,['Ollama 服务','MLX','NVFP4','MXFP8','DFlash2']);
    assert.equal(display.displayTitle(model),'Qwen4 35B-A3B');
    display.update([model]);
    for (const query of ['4bit','8bit','MXFP8','NVFP4']) assert.equal(display.search(query).length,1,query);
});

test('相同模型按引擎区分，重读旧缓存和 API 名称时保留调用标识',()=>{
    const {combine}=require('../Windows/service-catalog.cjs');
    const display=createModelDisplay(rules);
    const id='Qwen4-35B-A3B-NVFP4-Abliterated65';
    const ollama=entry('Ollama','qwen4:35b-a3b-dflash2-nvfp4','C:\\Models\\manifest');
    const saved={...ollama,detectedTags:['mlx'],quant:'MXFP8',badges:['MLX','MXFP8','DFlash2']};
    const [splash]=combine([],null,null,{models:[{id,owned_by:'splash',servicePort:9090,runner:'mlx',
        quantization:{mode:'mxfp8',bits:8,'model.language_model.layers.0.mlp.switch_mlp.down_proj':{mode:'nvfp4',bits:4}},
        draft:{architecture:'DFlash2DraftModel'}}]});
    display.update([readMetadata(saved),readMetadata(splash)]);
    assert.equal(saved.id,ollama.id);
    assert.equal(saved.name,ollama.name);
    assert.equal(saved.path,ollama.path);
    assert.equal(splash.id,'本机 API|9090|'+id);
    assert.equal(splash.name,id);
    assert.equal(splash.apiEngine,undefined);
    assert.deepEqual(display.search('Qwen4 NVFP4 MXFP8').map(row=>[row.title,row.features]),[
        ['Qwen4 35B-A3B','OLLAMA · MLX · NVFP4 · MXFP8 · DFLASH2'],
        ['Qwen4 35B-A3B','SPLASH · 本机 API · 127.0.0.1:9090 · MLX · NVFP4 · MXFP8 · ABLITERATED · DFLASH2']
    ]);
    for (const query of ['splash','去审查','Abliterated','Abliterated65',id]) {
        assert.deepEqual(display.search(query).map(row=>row.model.id),[splash.id],query);
    }
    assert.deepEqual(display.search('ollama').map(row=>row.model.id),[saved.id]);
});

test('数字消融标识只匹配独立词，能力行不重复显示标签',()=>{
    const display=createModelDisplay(rules);
    for (const suffix of ['Abliterated65Plus','NotAbliterated65','Abliterated101','Abliterated65.1','[Trial Abliterated65]']) {
        const item=entry('GGUF','Orbit-7B-'+suffix);
        assert.deepEqual(item.badges,['GGUF'],suffix);
        assert(display.displayTitle(item).includes(suffix),suffix);
    }
    const item=readMetadata(entry('本机 API','Orbit-7B'),{capabilities:['text','abliterated65','tools']});
    display.update([item]);
    assert.equal(display.search('去审查')[0].inputs,'文本 · 工具');
    display.update([readMetadata({...entry('本机 API','Orbit-7B'),capabilities:['文本','abliterated65','工具']})]);
    assert.equal(display.search('去审查')[0].inputs,'文本 · 工具');
    const old=readMetadata({...entry('本机 API','Orbit-7B'),detectedTags:['Abliterated65']});
    assert.deepEqual(old.badges,['本机 API','ABLITERATED']);
    assert.deepEqual(readMetadata(old,{capabilities:{uncensored:false}}).badges,['本机 API']);
});

test('不同量化分别保留，同一精度缩写折叠，不混合服务别名与底层 ID',()=>{
    const display=createModelDisplay(rules);
    for (const suffix of ['NVFP4-W4A16_NVFP4','W4A16_NVFP4-NVFP4']) {
        const item=entry('Ollama','Orbit-7B-'+suffix+'-4bit-MXFP8-Abliterated65-DFlash2');
        assert.deepEqual(item.badges,['Ollama','W4A16_NVFP4','MXFP8','ABLITERATED','DFlash2']);
        assert.equal(display.displayTitle(item),'Orbit 7B');
    }
    const api=readMetadata({...entry('本机 API','Orbit-7B-Q4_K_M'),modelName:'Orbit-7B-INT8'});
    assert.deepEqual(api.badges,['本机 API','INT8']);
    const inline=readMetadata(entry('LM Studio','Orbit-7B'),{quantization:{bits:4,
        'model.layers.0.mlp':{mode:'nvfp4'},'vision.layers.1.mlp':{mode:'int8'}}});
    assert.deepEqual(inline.badges,['LM Studio','NVFP4']);
});

test('Ollama 分次声明运行方式和权重类型时，匿名别名与原名保留同一组特性',()=>{
    const {variants}=require('./model-capabilities.json');
    const [,weights]=variants.find(([name,info])=>name==='qwen4-35b-a3b' && info.quantization?.quant_algo==='MIXED_PRECISION');
    for (const name of ['alias:latest','qwen4:35b-a3b-dflash2-nvfp4']) {
        const model=entry('Ollama 服务',name);
        readMetadata(model,{runner:'mlx',quantization:{mode:'mxfp8',bits:8}});
        readMetadata(model,weights);
        readMetadata(model,{model_format:'safetensors',draft:{architecture:'DFlash2DraftModel'},capabilities:['completion','vision','tools','thinking']});
        assert.deepEqual(model.badges,['Ollama 服务','MLX','NVFP4','MXFP8','DFlash2']);
        assert.deepEqual(model.capabilities,['文本','视觉','工具','思考']);
        assert.equal(model.name,name);
    }
});

test('双端共用能力声明与 One 选模用例，显式限制优先，组合输入保留视觉和工具',()=>{
    const {models:fixtures,requests}=require('./model-capabilities.json');
    const {localTarget,alias}=require('../Windows/model-routing.cjs');
    const models=fixtures.map(([name,info,expected])=>{
        const model=readMetadata(entry('Ollama 服务',name),info);
        assert.deepEqual(model.capabilities,expected,name);
        return model;
    });
    const state={models,selected:models[0],ready:true,one:true,recent:[]};
    for (const [route,body,expected] of requests)
        assert.equal(localTarget(state,route,{model:alias,...body})?.name,expected,JSON.stringify(body));
});

test('本机 Agent 目录保留检测到的格式与精度，不公开自定义备注',()=>{
    const {localCatalog}=require('../Windows/model-routing.cjs');
    const m=readMetadata(entry('本机 API','orbit-7b'),{format:'onnx',quantization_level:'int4_sym',tags:['private/path']});
    const [item]=localCatalog({selected:m,models:[m],one:true,ready:true,recent:[]},false,m.name,{agent:true});
    assert.equal(item.id,'orbit-7b');
    assert.equal(item.name,'Orbit 7B');
    assert.deepEqual(item.variants[0].features,['本机 API','ONNX','INT4_SYM']);
});
