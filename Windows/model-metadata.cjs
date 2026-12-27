'use strict';

const path=require('node:path');
const {existsSync}=require('node:fs');
// In the installed app the read-only rules sit beside this module.
const rules=require(existsSync(path.join(__dirname,'ModelRules.json')) ? './ModelRules.json':'../Resources/ModelRules.json');
const quantization=new RegExp(rules.quantization,'i');
const OL = 'Ollama', LIVE = 'Ollama 服务', LM = 'LM Studio', GG = 'GGUF', API = '本机 API';
const ST='Strata';
const managed=new Set(['Basalt','Basalt-Ada','Seppia','OpenVINO','InferSSD','mistral.rs']);
const apiLabels=new Map([['llama.cpp','llama.cpp'],['koboldcpp','KoboldCpp'],['vllm','vLLM'],['sglang','SGLang'],
    ['polystrata','PolyStrata'],['projectmaya','ProjectMaya'],['inferssd','InferSSD'],['basalt-ada','Basalt-Ada'],
    ['strata',ST],['llamafile','llamafile'],['mistralrs','mistral.rs'],
    ['basalt','Basalt'],['seppia','Seppia'],['ovms','OpenVINO']]);

const cleanName = name => typeof name === 'string' && !!name.trim() &&
    !/([:-]cloud|:cloud-.+)$/i.test(name) && !/[\p{Cc}\p{Bidi_Control}]/u.test(name);
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;

const validLimit=n=>Number.isInteger(n) && n>0 && n<=0x7fffffff;

// Use the same text limit for service discovery, local metadata and direct engine launches.
function contextLimit(info) {
    if (!info) return null;
    const arch=info['general.architecture'];
    if (typeof arch==='string' && validLimit(info[arch+'.context_length'])) return info[arch+'.context_length'];
    function fields(config) {
        return rules.contextFields.map(key=>key==='meta.n_ctx_train' ? config.meta?.n_ctx_train:config[key]).find(validLimit);
    }
    const text=info.text_config && fields(info.text_config);
    if (text) return text;
    if (typeof arch!=='string') {
        const keys=Object.keys(info).filter(k=>/^[^.]+\.context_length$/.test(k));
        if (keys.length===1 && validLimit(info[keys[0]])) return info[keys[0]];
    }
    return fields(info) ?? null;
}

// Some providers wrap a capability in {enabled: ...}. Never coerce 0, 1 or strings.
const capabilityFlag=value=>typeof value==='boolean' ? value:value?.enabled;

function features(info,chatService=false) {
    const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
    const strings=v=>Array.isArray(v)?v.filter(x=>typeof x==='string').map(x=>x.toLowerCase()):[];
    const caps=object(info.capabilities)?info.capabilities:{};
    const flags=new Set(strings(info.capabilities));
    const disabled=new Set();
    if (!flags.size) {
        if (info.type==='llm' || typeof info.model_type==='string' && info.model_type) flags.add('completion');
        if (object(info.vision_config)) flags.add('vision');
        if (object(info.audio_config)) flags.add('audio');
        const template=info.chat_template;
        if (typeof template==='string' && template) {
            flags.add('completion');
            if (template.includes('tools') && template.includes('tool_calls')) flags.add('tools');
            if (template.includes('enable_thinking')) flags.add('thinking');
        }
        for (const [key,value] of Object.entries(caps)) {
            const name=key.toLowerCase();
            if (capabilityFlag(value)===true || (name==='reasoning' && object(value) && !Object.hasOwn(value,'enabled'))) flags.add(name);
        }
    }
    // Only capability-bearing parameters imply support. Never display arbitrary API options.
    const params=strings(info.supported_parameters);
    for (const [key,label] of rules.capabilities) {
        if (label!=='工具' && label!=='思考') continue;
        if (params.includes(key)) flags.add(key);
        if (capabilityFlag(caps[key])===false) disabled.add(label);
    }
    // A direct provider declaration takes precedence over a legacy alias.
    if (capabilityFlag(caps.tools)===true) disabled.delete('工具');
    if (capabilityFlag(caps.reasoning)===true) disabled.delete('思考');
    const declared=[info.input_modalities,info.architecture?.input_modalities,info.modalities?.input,caps.input]
        .find(v=>Array.isArray(v) && v.length);
    const types=strings(declared ?? info.modalities);
    for (const type of types) flags.add(type);
    if (capabilityFlag(info.language_model_only)===true || capabilityFlag(caps.vision)===false ||
        (declared && types.includes('text') && !types.includes('image') && !types.includes('vision'))) disabled.add('视觉');
    // Explicit limits must not be mistaken for omitted service metadata and filled from cache.
    if (chatService && disabled.size) flags.add('text');
    const labels=new Set();
    for (const [flag,label] of rules.capabilities) {
        if (flags.delete(flag) && !disabled.has(label)) labels.add(label);
    }
    for (const flag of [...flags].sort()) if (/^[a-z][a-z0-9_-]{0,31}$/.test(flag)) labels.add(flag);
    return [...labels];
}
const engineLabels=new Map(['polystrata','projectmaya','inferssd','basalt-ada'].map(id=>[id.replace('-',''),apiLabels.get(id)]));
function readMetadata(m, info={}) {
    const knownChat=m.backend===API || m.backend===LIVE || m.backend===LM || m.capabilities?.length>0;
    const caps=features(info,knownChat);
    if (caps.length) m.capabilities=caps;
    const variant=typeof info.selected_variant==='string' && info.selected_variant.match(/@([a-z0-9_.-]{1,24})$/i);
    const quant=[info.details?.quantization_level,info.file_type,info.quantization?.name,variant?.[1]]
        .find(value=>typeof value==='string' && value && value.length<=24 && !/^unknown$/i.test(value));
    if (quant) m.quant=quant.toUpperCase();
    if (info.draft?.architecture==='DFlash2DraftModel') m.dflash=true;
    const labels=new Set([m.backend]);
    if (m.backend===API) {
        const key=String(m.apiEngine || m.owner || '').toLowerCase().replace(/[-_: ]/g,'');
        const label=engineLabels.get(key);
        if (label && cleanName(info.display_name) && info.display_name.length<=256) m.modelName=info.display_name;
        if (apiLabels.has(m.apiEngine)) labels.add(apiLabels.get(m.apiEngine));
        else if (label) labels.add(label); // Keep manual endpoint identity pinned to its port.
    }
    if (typeof info.format==='string' && /^(gguf|mlx)$/i.test(info.format)) m.format=info.format.toUpperCase();
    if (m.format) labels.add(m.format);
    const useTitle=m.backend===API || (managed.has(m.backend) && m.format!=='GGUF');
    const leaf=path.win32.basename(useTitle && m.modelName || m.name);
    if (m.backend!==GG && /(?:^|[-_: ])mlx(?=$|[-_: ])/i.test(leaf)) labels.add('MLX');
    const format=leaf.match(quantization)?.[0];
    const precision=m.quant || format || m.ggufQuant;
    if (/nvfp4/i.test(leaf)) labels.add('NVFP4');
    else if (precision) labels.add(precision.toUpperCase().replace(/^([2-8])[-_ ]?BIT$/,'$1bit'));
    if (m.dflash || /dflash2/i.test(leaf)) labels.add('DFlash2');
    m.badges=[...labels];
    return m;
}

function entry(backend, name, file = '', size = 0) {
    const id = [backend, key(file), name].join('|');
    return readMetadata({id,backend,name,path:file,size:Number(size)||0,capabilities:[]});
}

module.exports={OL,LIVE,LM,GG,API,ST,apiLabels,managed,features,capabilityFlag,readMetadata,rules,entry,cleanName,key,validLimit,contextLimit};
