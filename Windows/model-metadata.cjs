'use strict';

const path=require('node:path');
const {existsSync}=require('node:fs');
// In the installed app the read-only rules sit beside this module.
const rules=require(existsSync(path.join(__dirname,'ModelRules.json')) ? './ModelRules.json':'../Resources/ModelRules.json');
const {markerWords,markerGroups,groupMarkers,variantParts,quantizationPattern}=require('./model-display.js');
const quantization=new RegExp(quantizationPattern(rules),'i');
const quantizations=new RegExp(quantization,'gi');
const ablation=new RegExp('^'+rules.ablationPattern+'$','i');
const variantWord=word=>ablation.test(word) ? 'abliterated':word;
const variants=(rules.variantBadges || []).map(([label,...words])=>[label,words.map(w=>w.toLowerCase())]);
const OL = 'Ollama', LIVE = 'Ollama 服务', LM = 'LM Studio', GG = 'GGUF', API = '本机 API';
const ST='Strata';
const managed=new Set(['Basalt','Basalt-Ada','Seppia','OpenVINO','InferSSD','mistral.rs']);
const apiLabels=new Map([['llama.cpp','llama.cpp'],['koboldcpp','KoboldCpp'],['vllm','vLLM'],['sglang','SGLang'],
    ['polystrata','PolyStrata'],['projectmaya','ProjectMaya'],['inferssd','InferSSD'],['basalt-ada','Basalt-Ada'],
    ['strata',ST],['llamafile','llamafile'],['mistralrs','mistral.rs'],
    ['basalt','Basalt'],['seppia','Seppia'],['ovms','OpenVINO']]);

const cleanName = name => typeof name === 'string' && !!name.trim() &&
    !/([:-]cloud|:cloud-.+)$/i.test(name) && !/[\p{Cc}\p{Bidi_Control}]/u.test(name);
const engineIDs=new Set(rules.engineIdentifiers);
const nonTextContextPrefixes=new Set(rules.nonTextContextPrefixes);
const engineBuildSuffix=new RegExp(rules.engineBuildSuffix);
function isEngineName(value) {
    if (typeof value!=='string') return false;
    const leaf=path.win32.basename(value.trim()).trim().toLowerCase().replace(/:latest$/,'').replace(/\.(exe|app|py)$/,'');
    const known=name=>engineIDs.has(name.replace(/[ ._-]/g,''));
    return known(leaf) || (leaf.length<=256 && known(leaf.replace(engineBuildSuffix,'')));
}
const validModelTitle=value=>cleanName(value) && value.length<=256 && value.trim().toLowerCase()!=='default' && !isEngineName(value);
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;

const validLimit=n=>Number.isInteger(n) && n>0 && n<=0x7fffffff;

function quantLabel(value) {
    const tag=value.toUpperCase();
    // Keep custom engine labels intact. Only canonicalize recognized quantizations.
    if (tag.match(quantization)?.[0]!==tag) return tag;
    return (rules.precisionAliases?.[tag] ?? tag).replace(/^([2-8]|[1-8]\.\d+)[-_ ]?BITS?$/,'$1bit').replace(/[- ]/g,'_')
        .replace(/([2-8])_BIT(?=$|_)/,'$1BIT')
        .replace(/^(.+)_(AWQ|GPTQ|EXL2|HQQ|BNB)$/,'$2_$1')
        .replace(/(I?Q[1-8])_?(K)(?:_?(X{0,3}[SML]))?$/,(_,q,k,size)=>q+'_K'+(size?'_'+size:''))
        .replace(/(I?Q[1-8])(X{1,3}[SML]|NL|CH)$/,'$1_$2')
        .replace(/^UD_/,'UD-').replace(/^GSQ_RCO_/,'GSQ-RCO-');
}
function quantizationLeaf(name) {
    return path.win32.basename(name).replace(markerGroups,(_,group)=>'['+groupMarkers(group,isTechnical).join(',')+']');
}
function nameQuant(name) {
    const tag=quantizationLeaf(name).match(quantization)?.[0];
    return tag && quantLabel(tag);
}
function nameQuants(name) {
    const result=[];
    for (const tag of quantizationLeaf(name).match(quantizations) || []) {
        const label=quantLabel(tag);
        if (result.includes(label)) continue;
        const index=result.findIndex(other=>combinedPrecision(other,label));
        if (index===-1) result.push(label);
        else result[index]=combinedPrecision(result[index],label);
    }
    return result;
}

const container=v=>typeof v==='string' && /^(?:gguf|mlx|safetensors|onnx)$/i.test(v) ? v.toUpperCase():null;
const exactQuant=v=>typeof v==='string' && v.match(quantization)?.[0]===v ? quantLabel(v):null;
const variantWords=new Set(variants.flatMap(([,words])=>words));
const isTechnical=word=>variantWords.has(variantWord(word.toLowerCase())) || container(word) || exactQuant(word);
// Omni keeps its language model under the thinker. Never use the vision, audio or talker config.
function textConfigs(info) {
    return [info.text_config,info.thinker_config?.text_config].filter(config=>config && typeof config==='object' && !Array.isArray(config));
}
// Display metadata only. A precision name never enables a runtime or changes the engine ID.
function configuredQuant(info) {
    for (const scope of [info,...textConfigs(info)]) {
        const label=precisionLabel(quantSpec(scope.quantization),quantSpec(scope.quantization_config));
        if (label) return label;
    }
    return null;
}
// Only explicit precision fields may carry custom labels. file_type often describes a container.
function metadataPrecision(info,allowConfig) {
    const field=v=>typeof v==='string' ? v.trim():'';
    const explicit=[info.details?.quantization_level,info.quantization_level,info.quantization?.name]
        .map(field).find(v=>v && v.length<=24 && !/^unknown$/i.test(v) && !/[\p{Cc}\p{Cf}]/u.test(v) && !container(v));
    const file=field(info.file_type);
    const variant=field(info.selected_variant).match(/@([a-z0-9_.-]{1,24})$/i)?.[1];
    const hint=(file.length<=24 && exactQuant(file)) || exactQuant(variant);
    const declared=precisionLabel(explicit && quantLabel(explicit),hint);
    if (!declared) return allowConfig ? configuredQuant(info):null;
    return precisionLabel(declared,configuredQuant(info));
}
function quantSpec(q) {
    if (typeof q==='string') return exactQuant(q);
    if (!q || typeof q!=='object') return null;
    const source=q.quantization?.quant_algo ?? q.quant_algo ?? q.mode ?? q.quant_method ?? q.name;
    const method=typeof source==='string' ? source.trim().toLowerCase():'';
    if (typeof q.format==='string' && /^(?:nv|mx)fp4-pack-quantized$/i.test(q.format)) return q.format.slice(0,5).toUpperCase();
    if (method==='compressed-tensors' && q.config_groups && !Array.isArray(q.config_groups)) {
        // Multiple layer groups must agree. Do not guess a missing activation precision.
        let result;
        const groups=Object.values(q.config_groups);
        if (groups.length>64) return null;
        for (const group of groups) {
            const weight=group?.weights, activation=group?.input_activations;
            if (weight?.type!=='int' || !Number.isInteger(weight.num_bits)) return null;
            const bits=weight.num_bits;
            const tag=exactQuant(activation?.type==='int' && Number.isInteger(activation.num_bits)
                ? 'W'+bits+'A'+activation.num_bits:'INT'+bits);
            if (!tag || result && tag!==result) return null;
            result=tag;
        }
        return result || null;
    }
    const bits=Number.isInteger(q.bits) && q.bits>=2 && q.bits<=8 ? q.bits+'bit':null;
    if (method==='bitsandbytes' || method==='bnb') {
        const load4=q.load_in_4bit ?? q._load_in_4bit;
        if ((q.load_in_8bit ?? q._load_in_8bit)===true) return 'BNB_8BIT';
        const type=q.bnb_4bit_quant_type;
        if (load4===false) return null;
        if ((load4===true || load4===undefined) && typeof type==='string' && /^(nf4|fp4)$/i.test(type)) return 'BNB_'+type.toUpperCase();
        if (load4===true) return 'BNB_4BIT';
        return bits && 'BNB_'+bits.toUpperCase();
    }
    if (bits && /^(awq|gptq|hqq)$/.test(method)) return (method+'_'+bits).toUpperCase();
    return exactQuant(method) || bits;
}
// Combine a method and an independent precision only if they form a recognized label.
function combinedPrecision(a,b) {
    if (!a || !b) return;
    if (a==='W4A16_'+b) return a;
    if (b==='W4A16_'+a) return b;
    if (/^(?:AWQ|GPTQ|BNB|EXL2|HQQ)$/.test(b)) [a,b]=[b,a];
    if (/^(?:AWQ|GPTQ|BNB|EXL2|HQQ)$/.test(a)) return exactQuant(a+'_'+b);
    if (/^[2-8]bit$/.test(b)) [a,b]=[b,a];
    if (/^[2-8]bit$/.test(a) && b.match(/^(?:(?:UD-|GSQ-RCO-)?[IT]?Q|(?:AWQ_|GPTQ_|BNB_|HQQ_)?(?:INT|W|NF|(?:MX|NV)?FP)?)([2-8])(?:_|BIT|A\d+|$)/i)?.[1]===a[0]) return b;
}
function precisionLabel(declared,named) {
    if (!declared || !named) return declared || named;
    if (named.startsWith(declared+'_')) return named;
    const specific=s=>s.replace(/_([2-8])BIT(?=_|$)/,'_INT$1');
    if (specific(named).startsWith(specific(declared)+'_')) return named;
    const pair=combinedPrecision(declared,named);
    if (pair) return pair;
    if (declared.replace(/_([2-8])BIT$/,'_INT$1')===named) return named;
    return declared;
}
// Use the same text limit for service discovery, local metadata and direct engine launches.
function contextLimit(info) {
    if (!info) return null;
    const arch=info['general.architecture'];
    if (typeof arch==='string' && !nonTextContextPrefixes.has(arch.toLowerCase()) &&
        validLimit(info[arch+'.context_length'])) return info[arch+'.context_length'];
    function fields(config) {
        return rules.contextFields.map(key=>key==='meta.n_ctx_train' ? config.meta?.n_ctx_train:config[key]).find(validLimit);
    }
    for (const text of textConfigs(info)) {
        const limit=fields(text);
        if (limit) return limit;
    }
    if (typeof arch!=='string') {
        const keys=Object.keys(info).filter(k=>/^[^.]+\.context_length$/.test(k));
        if (keys.length===1 && !nonTextContextPrefixes.has(keys[0].split('.')[0].toLowerCase()) &&
            validLimit(info[keys[0]])) return info[keys[0]];
    }
    return fields(info) ?? null;
}

// Some providers wrap a capability in {enabled: ...}. Never coerce 0, 1 or strings.
const capabilityFlag=value=>typeof value==='boolean' ? value:value?.enabled;
const nonChatPattern=new RegExp('^(?:'+rules.nonChatNames.join('|')+')(?:$|[-_.: @])','i');
// A Hugging Face snapshot ends in a revision hash, not the repository's model name.
function modelLeaf(value) {
    const parts=value.split(/[\\/]+/).filter(Boolean);
    if (parts.at(-2)==='snapshots' && parts.at(-3)?.startsWith('models--')) return parts.at(-3).split('--').at(-1);
    return parts.at(-1) || '';
}
const ggufAuxiliary=new RegExp(rules.ggufAuxiliaryPattern || '(?!)','i');
// A hybrid model can override a name hint, but a projector or draft is never a standalone model.
function isNonChatName(value,hasChat=false) {
    if (typeof value!=='string') return false;
    let name=modelLeaf(value).trim().replaceAll(' ','-');
    // Only remove standard file tags for this check. Custom aliases and the wire ID stay intact.
    const tag=name.match(/^(.+\.gguf)(?::latest|[:@]([^:@]+))$/i);
    if (tag && (!tag[2] || exactQuant(tag[2]))) name=tag[1];
    return ggufAuxiliary.test(name) || (!hasChat && nonChatPattern.test(name));
}
const nonChatTasks=new Set(rules.nonChatTasks),chatHints=new Set(rules.chatHints),engineTasks=new Set(rules.engineTasks);
const taskKey=value=>typeof value==='string' ? value.trim().toLowerCase().replaceAll('_','-'):'';
const engineRole=value=>engineTasks.has(taskKey(value));
const excluded=value=>nonChatTasks.has(taskKey(value));
function supportsChat(item,name=item?.id,requireChatHint=false) {
    if (excluded(item?.type) || excluded(item?.task)) return false;
    const output=[item?.architecture?.output_modalities,item?.output_modalities,item?.modalities?.output,item?.capabilities?.output]
        .find(v=>Array.isArray(v) && v.length);
    if (output && !output.some(o=>typeof o==='string' && o.toLowerCase()==='text')) return false;
    const caps=item?.capabilities;
    const active=Array.isArray(caps) ? caps:[];
    let blocked=false;
    if (caps && typeof caps==='object' && !Array.isArray(caps)) {
        for (const [key,flag] of Object.entries(caps)) {
            const enabled=capabilityFlag(flag);
            if (enabled===true) active.push(key);
            if (enabled===false && chatHints.has(taskKey(key))) blocked=true;
        }
    }
    const chat=v=>chatHints.has(taskKey(v));
    if (blocked && !active.some(chat)) return false;
    // "text" may describe the input to a speech synthesizer. Look for an actual generation capability.
    const hints=[item?.type,item?.task,item?.pipeline_tag,...active];
    const generates=hints.some(v=>chat(v) && taskKey(v)!=='text');
    if (!generates && (excluded(item?.pipeline_tag) || (!output && active.some(excluded)))) return false;
    if (requireChatHint && !hints.some(chat)) return false;
    return ![name,item?.display_name,item?.alias_of,item?.root].some(v=>isNonChatName(v,generates));
}

// The language layers can differ from vision, draft weights and KV cache precision.
const languageLayer=new RegExp(rules.languageLayerPattern);
function layerPrecisions(info) {
    // A default MLX mode may coexist with a complete per-layer quantization_config.
    for (const scope of [info,...textConfigs(info)]) {
        let result;
        for (const q of [scope.quantization,scope.quantization_config]) {
            result=mixedLayers(q?.quantization ?? q,true);
            if (result) break;
        }
        result??=mixedLayers(scope);
        if (!result) continue;
        // A nested map may refine an explicit export label, never contradict it.
        const label=scope!==info && metadataPrecision(info,false);
        if (label && !result.some(value=>precisionLabel(label,value)!==label || precisionLabel(value,label)===label)) return;
        return result;
    }
}
function mixedLayers(settings,allowInline=false) {
    // MLX stores per-layer mode overrides alongside the default mode.
    const inline=settings?.quant_algo!=='MIXED_PRECISION';
    const layers=inline ? allowInline && settings:settings.quantized_layers;
    if (!layers || typeof layers!=='object' || Array.isArray(layers)) return;
    const formats=new Set();
    let count=0;
    for (const key in layers) {
        if (++count>65536) return;
        if (key.length>256 || !languageLayer.test(key)) continue;
        const raw=inline ? layers[key]?.mode:layers[key]?.quant_algo;
        if (typeof raw!=='string' || raw.length>32) continue;
        const format=raw.toUpperCase();
        formats.add(format==='W4A16_NVFP4' ? 'NVFP4':format);
        if (formats.size>16) return;
    }
    const known=new Set([...formats].map(exactQuant).filter(Boolean));
    if (!known.size) return;
    const mode=inline && settings.mode?.length<=32 && exactQuant(settings.mode);
    if (mode) known.add(mode);
    if (known.size<=16) return [...known].sort();
}

// Only exact technical tokens can enter the catalog. Tags are presentation hints, never launch options.
function detectTags(m,info) {
    const levels=layerPrecisions(info);
    if (levels) m.layerPrecisions=levels;
    const meta=info.model_info;
    const lists=[info.tags,info['general.tags'],meta?.['general.tags']];
    // A service can explicitly retract its tags. Omitted fields are partial updates.
    const replace=m.backend===LIVE && lists.some(Array.isArray);
    const tags=new Set(replace ? []:m.detectedTags?.map(variantWord)), disabled=new Set();
    const add=value=>{
        if (typeof value!=='string' || value.length>32) return;
        const word=variantWord(value.trim().toLowerCase());
        if (isTechnical(word)) tags.add(word);
    };
    for (const list of [...lists,info.capabilities]) {
        if (Array.isArray(list)) list.slice(0,64).forEach(add);
    }
    if (info.capabilities && typeof info.capabilities==='object' && !Array.isArray(info.capabilities)) {
        for (const [key,value] of Object.entries(info.capabilities)) {
            if (capabilityFlag(value)===true) add(key);
            if (capabilityFlag(value)===false) disabled.add(variantWord(key.trim().toLowerCase()));
        }
    }
    const draft=info.draft;
    if (capabilityFlag(draft)===false) disabled.add('dflash2');
    else if (draft && (draft.architecture==='DFlash2DraftModel' ||
        Array.isArray(draft.architectures) && draft.architectures.includes('DFlash2DraftModel'))) tags.add('dflash2');
    const spec=info.speculative_config;
    if (typeof spec?.method==='string' && /^(?:dflash(?:[-_]?2)?|mtp|eagle[-_]?3)$/i.test(spec.method)) {
        if (spec.enabled===false) disabled.add(spec.method.toLowerCase());
        else add(spec.method);
    }
    const runner=info.runner ?? info.details?.runner;
    if (container(runner)==='MLX') tags.add('mlx');
    const type=meta?.['general.file_type'] ?? info['general.file_type'];
    if (Number.isInteger(type) && rules.ggufTypes[type]) {
        tags.add('gguf');
        m.ggufQuant=rules.ggufTypes[type];
    }
    for (const [,words] of variants) if (words.some(word=>disabled.has(word))) for (const word of words) tags.delete(word);
    for (const word of disabled) tags.delete(word);
    if (replace || tags.size || disabled.size) m.detectedTags=[...tags].sort();
}

// Inspect only the default and tool templates. Never execute user-supplied Jinja.
function chatTemplate(value,includeTools=true) {
    if (typeof value==='string') return value.trim() ? value:'';
    if (Array.isArray(value)) value=Object.fromEntries(value.slice(0,16)
        .filter(row=>typeof row?.name==='string').map(row=>[row.name,row.template]));
    return [value?.default,includeTools && value?.tool_use].filter(v=>typeof v==='string').join('\n').trim();
}
function metadataTemplate(info) {
    const text=chatTemplate(info.chat_template ?? info.model_info?.['tokenizer.chat_template'] ?? info['tokenizer.chat_template']);
    let result='',offset=0;
    for (let start=text.indexOf('{#');start>=0;start=text.indexOf('{#',offset)) {
        result+=text.slice(offset,start);
        const end=text.indexOf('#}',start+2);
        if (end<0) return result;
        offset=end+2;
    }
    return result+text.slice(offset);
}
const reasoningOrder=Object.freeze(['none','on','minimal','low','medium','high','xhigh','max']);
function reasoningValue(value) {
    if (typeof value==='boolean') return value ? 'on':'none';
    if (typeof value!=='string') return;
    const name=value.trim().toLowerCase();
    return name==='off' ? 'none':name;
}
// undefined means the service omitted its capabilities. An explicit [] clears prior choices.
function reasoningLevels(info) {
    const caps=normalizedCapabilities(info);
    if ([caps.reasoning,info.supports_reasoning,info.supports_thinking].some(v=>capabilityFlag(v)===false) ||
        capabilityFlag(caps.reasoning)!==true && [caps.thinking,caps.reasoning_effort].some(v=>capabilityFlag(v)===false)) return [];
    function ordered(values) {
        const declared=new Set(values.slice(0,32).map(reasoningValue).filter(Boolean));
        if (declared.size===1 && declared.has('none')) return [];
        return reasoningOrder.filter(v=>declared.has(v));
    }
    // Ollama /api/show allows both booleans and names. [false] means unsupported.
    if (Array.isArray(info.thinking?.values)) return ordered(info.thinking.values);
    const fields=['supported_reasoning_efforts','reasoning_effort_levels','reasoning_levels','reasoning_efforts','reasoning_effort'];
    const nested=['allowed_options','settings','levels','efforts','effort','values','options'];
    for (const scope of [info,caps,info.model_info,info.text_config].filter(Boolean)) {
        const reasoning=scope.reasoning ?? {};
        if (capabilityFlag(reasoning.supported)===false) return [];
        if (Array.isArray(reasoning.supported_efforts) && reasoning.supported_efforts.length &&
            reasoning.supported_efforts.every(v=>typeof v==='string')) return ordered(reasoning.supported_efforts);
        // Splash separates the off switch from prompt-distinct strengths.
        if (Array.isArray(reasoning.efforts) && reasoning.efforts.every(v=>typeof v==='string') && reasoning.off===true) {
            return reasoning.efforts.length ? ordered(['none',...reasoning.efforts]):['none','on'];
        }
        for (const value of [...fields.map(k=>scope[k]),...nested.map(k=>reasoning[k])]) {
            const values=Array.isArray(value) ? value:value?.enum ?? value?.values ?? value?.levels;
            if (Array.isArray(values) && values.every(v=>typeof v==='string')) {
                return !values.length && reasoning.thinks===true ? ['on']:ordered(values);
            }
        }
    }
    // Match literal Jinja lists only, never execute a model's template.
    const template=metadataTemplate(info);
    const match=template.match(/\breasoning_effort\s+(?:not\s+)?in\s*[\[(]([^\])]{1,256})[\])]/);
    if (match) {
        const choices=match[1].split(',').map(v=>v.match(/^\s*['"]([A-Za-z]+)['"]\s*$/)?.[1]).filter(Boolean);
        if (choices.length) return ordered(choices);
    }
    if (/\benable_thinking\b/.test(template) ||
        Array.isArray(info.supported_parameters) && info.supported_parameters.includes('enable_thinking')) return ['none','on'];
}
function defaultReasoningLevel(info,levels=reasoningLevels(info)) {
    if (!levels?.length) return;
    function supported(raw) {
        const level=reasoningValue(raw);
        return levels.includes(level) ? level:undefined;
    }
    if (info.thinking?.default!==undefined) return supported(info.thinking.default);
    for (const scope of [info,normalizedCapabilities(info),info.model_info,info.text_config].filter(Boolean)) {
        const reasoning=scope.reasoning ?? {};
        for (const value of [scope.default_reasoning_effort,scope.reasoning_effort_default,scope.reasoning_effort,
            reasoning.default,reasoning.default_effort,reasoning.effort]) {
            const raw=value?.default ?? value;
            if (typeof raw==='string') return supported(raw);
        }
        if (typeof reasoning.thinks==='boolean') return supported(reasoning.thinks ? 'on':'none');
    }
    const template=metadataTemplate(info);
    const effort=template.match(/\breasoning_effort\s*(?:\|\s*default\s*\(|if\s+reasoning_effort\s+is\s+not\s+none\s+else)\s*['"]([A-Za-z]+)['"]/);
    if (effort) return supported(effort[1]);
    const toggle=template.match(/\benable_thinking\s*\|\s*default\s*\(\s*(true|false)\s*\)/);
    if (toggle) return supported(toggle[1]==='true' ? 'on':'none');
}
const canonicalCapability=v=>v.trim().toLowerCase().replaceAll('-','_');
const media=['视觉','音频','视频'];
const mediaInputs=new Set(['图像',...media,...rules.capabilities.filter(([,label])=>media.includes(label)).map(([key])=>key)]);
// The managed OVMS launch uses text_generation, even if the source model was multimodal.
function runtimeCapabilities(backend,labels) {
    if (backend!=='OpenVINO') return labels;
    return labels.filter(label=>typeof label==='string' && !mediaInputs.has(canonicalCapability(label)));
}
function normalizedCapabilities(info) {
    const caps=Object.create(null);
    if (info.capabilities && typeof info.capabilities==='object' && !Array.isArray(info.capabilities)) for (const [key,value] of Object.entries(info.capabilities)) {
        const name=canonicalCapability(key);
        if (capabilityFlag(caps[name])!==false) caps[name]=value;
    }
    return caps;
}
function features(info,chatService=false) {
    const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
    const strings=v=>Array.isArray(v)?v.filter(x=>typeof x==='string').map(canonicalCapability).filter(Boolean):[];
    const caps=normalizedCapabilities(info);
    const flags=new Set(strings(info.capabilities));
    const disabled=new Set();
    if (!flags.size && (info.type==='llm' || typeof info.model_type==='string' && info.model_type)) flags.add('completion');
    // Omni encoders can live under the thinker. Output decoders are not chat inputs.
    for (const name of ['vision','audio','video']) {
        const key=name+'_config',encoder=Object.hasOwn(info,key)?info[key]:info.thinker_config?.[key];
        if (object(encoder) && capabilityFlag(encoder)!==false) flags.add(name);
    }
    const template=metadataTemplate(info);
    if (template) {
        flags.add('completion');
        if (template.includes('tools') && template.includes('tool_calls')) flags.add('tools');
        if (/\b(?:enable_thinking|reasoning_effort)\b/.test(template)) flags.add('thinking');
    }
    for (const [name,value] of Object.entries(caps)) {
        if (capabilityFlag(value)===true || (name==='reasoning' && object(value) && !Object.hasOwn(value,'enabled'))) flags.add(name);
    }
    // Only capability-bearing parameters imply support. Never display arbitrary API options.
    const params=strings(info.supported_parameters);
    if (capabilityFlag(info.supports_reasoning)===true || capabilityFlag(info.supports_thinking)===true) flags.add('thinking');
    for (const [key,label] of rules.capabilities) {
        if (media.includes(label)) {
            if (key.startsWith('supports_')) {
                if (capabilityFlag(info[key])===true) flags.add(key);
                if (capabilityFlag(info[key])===false) disabled.add(label);
            }
        } else if (label==='工具' || label==='思考') {
            if (params.includes(key)) flags.add(key);
        } else continue;
        if (capabilityFlag(caps[key])===false) disabled.add(label);
    }
    // A direct provider declaration takes precedence over a legacy alias.
    if (capabilityFlag(caps.tools)===true) disabled.delete('工具');
    if (capabilityFlag(caps.reasoning)===true) disabled.delete('思考');
    if (capabilityFlag(info.supports_reasoning)===false || capabilityFlag(info.supports_thinking)===false) disabled.add('思考');
    const declared=[info.input_modalities,info.architecture?.input_modalities,info.modalities?.input,caps.input]
        .map(strings).find(v=>v.length);
    const types=declared ?? strings(info.modalities);
    // Image input can mean reference pictures for editing without chat vision.
    if (['image_edit','image_editing','image_to_image','image_to_video','video_generation'].some(k=>flags.has(k)) &&
        !rules.capabilities.some(([key,label])=>label==='视觉' && key!=='image' && flags.has(key))) disabled.add('视觉');
    for (const type of types) flags.add(type);
    for (const key of ['image_edit','image_editing','image_to_image','image_to_video','image_generation','video_generation','audio_generation']) flags.delete(key);
    if (capabilityFlag(info.language_model_only)===true) for (const label of media) disabled.add(label);
    if (declared?.includes('text')) {
        const allowed=rules.capabilities.filter(([key])=>types.includes(key)).map(([,label])=>label);
        for (const label of media) if (!allowed.includes(label)) disabled.add(label);
    }
    // Explicit limits must not be mistaken for omitted service metadata and filled from cache.
    if (chatService && disabled.size) flags.add('text');
    const labels=new Set();
    for (const [flag,label] of rules.capabilities) {
        if (flags.delete(flag) && !disabled.has(label)) labels.add(label);
    }
    for (const flag of [...flags].sort()) if (/^[a-z][a-z0-9_-]{0,31}$/.test(flag) && !container(flag) && !exactQuant(flag) && !variantWords.has(variantWord(flag))) labels.add(flag);
    return [...labels];
}
const engineLabels=new Map(['polystrata','projectmaya','inferssd','basalt-ada'].map(id=>[id.replace('-',''),apiLabels.get(id)]));
engineLabels.set('splash','Splash'); // Display only. A server's owner never changes its routing or launch plan.
function readMetadata(m, info={}) {
    // Old caches may contain a runner label instead of the model's own title.
    if (isEngineName(m.modelName)) delete m.modelName;
    if (!m.modelName && managed.has(m.backend) && /\.(basalt|seppia)$/i.test(m.path) && isEngineName(m.name)) {
        const file=path.win32.parse(m.path).name.replace(/-01$/,'');
        if (validModelTitle(file)) m.modelName=file;
    }
    const knownChat=m.backend===API || m.backend===LIVE || m.backend===LM || m.capabilities?.length>0;
    const caps=runtimeCapabilities(m.backend,features(info,knownChat));
    if (caps.length) m.capabilities=caps;
    else if (m.capabilities) m.capabilities=runtimeCapabilities(m.backend,m.capabilities);
    const levels=reasoningLevels(info);
    if (levels!==undefined) {
        m.reasoningLevels=levels;
        m.defaultReasoningLevel=defaultReasoningLevel(info,levels);
    }
    if (m.reasoningLevels?.length===0 && m.capabilities?.includes('思考')) m.capabilities=m.capabilities.filter(v=>v!=='思考');
    if (m.reasoningLevels?.length && !m.imageMode && !m.capabilities?.includes('思考')) m.capabilities=[...(m.capabilities ?? []),'思考'];
    if (typeof m.quant==='string') m.quant=quantLabel(m.quant);
    else if (m.quant!=null) delete m.quant;
    if (Object.keys(info).length) {
        const quant=metadataPrecision(info,!m.quant && !m.ggufQuant);
        if (quant) m.quant=quant;
        detectTags(m,info);
    }
    const engine=m.backend===API && String(m.apiEngine || m.owner || '').toLowerCase().replace(/[-_: ]/g,'');
    const label=engineLabels.get(engine);
    const labels=new Set(label==='Splash' ? [label,m.backend]:[m.backend]);
    if (m.backend===API) {
        if (validModelTitle(info.display_name) && (label || isEngineName(m.name))) m.modelName=info.display_name;
        if (apiLabels.has(m.apiEngine)) labels.add(apiLabels.get(m.apiEngine));
        else if (label) labels.add(label); // Keep manual endpoint identity pinned to its port.
    }
    const format=container(info.format) || container(info.model_format) || container(info.details?.format) || container(info.file_type);
    if (format) m.format=format;
    // Match the Mac catalog: an MLX Ollama export uses its runner as the format badge.
    const mlxExport=(m.backend===OL || m.backend===LIVE) && m.detectedTags?.includes('mlx');
    if (m.format && !(mlxExport && m.format==='SAFETENSORS')) labels.add(m.format);
    const useTitle=m.backend===API || (managed.has(m.backend) && m.format!=='GGUF');
    const base=value=>variantParts(path.win32.basename(value),quantization)[0];
    const leaf=base(useTitle && m.modelName || m.name);
    // A friendly service title often omits the file format and quantization in its ID.
    const other=m.modelName && m.modelName!==m.name ? base(useTitle ? m.name:m.modelName):'';
    const markers=markerWords(leaf,isTechnical);
    const hinted=new Set();
    for (const word of m.detectedTags || []) {
        const quant=exactQuant(word);
        if (quant) hinted.add(quant);
        else markers.add(word);
    }
    if (other) for (const word of markerWords(other,isTechnical)) markers.add(word);
    if (m.backend!==GG && markers.has('mlx')) labels.add('MLX');
    for (const token of ['gguf','safetensors','onnx']) if (markers.has(token)) labels.add(token.toUpperCase());
    let names=nameQuants(leaf);
    if (!names.length && other) names=nameQuants(other);
    const named=names[0];
    const fallback=hinted.size===1 ? hinted.values().next().value:hinted.size===2 ? combinedPrecision(...hinted):undefined;
    const precision=precisionLabel(m.quant,named || m.ggufQuant || fallback);
    let layers=m.layerPrecisions || [];
    // Older MLX entries can retain the default mode but omit the language layer overrides.
    if (!layers.length && labels.has('MLX') && m.quant==='MXFP8' &&
        (names.includes('NVFP4') || names.includes('W4A16_NVFP4'))) layers=['NVFP4','MXFP8'];
    if (!layers.length && !m.quant && names.length>1) layers=names;
    // Prefer the named format when confirmed by the language layers. A detailed
    // W4A16_NVFP4 label already includes NVFP4, so don't add it a second time.
    const detailed=layers.includes('NVFP4') && [named,precision].includes('W4A16_NVFP4');
    const match=layers.find(q=>q===named || /^[2-8]bit$/.test(named) && combinedPrecision(named,q)===q);
    const primary=detailed ? 'W4A16_NVFP4':match || (layers.includes('NVFP4') ? 'NVFP4':precision);
    if (primary) labels.add(primary);
    for (const label of layers) if (!detailed || label!=='NVFP4') labels.add(label);
    const dflash=m.dflash || markers.has('dflash2');
    if (!m.imageMode && m.backend!=='Diffusers' && m.backend!=='SD.cpp') {
        // Variants may also be declared in the file name, header or service capabilities.
        for (const value of m.capabilities || []) if (typeof value==='string') markers.add(value.toLowerCase());
        for (const word of markers) if (ablation.test(word)) markers.add('abliterated');
        for (const [label,words] of variants) if (words.some(word=>markers.has(word))) labels.add(label);
    }
    if (dflash) labels.add('DFlash2');
    m.badges=[...labels];
    return m;
}

const entryID=(backend,name,file)=>[backend,key(file),name].join('|');
function entry(backend, name, file = '', size = 0) {
    const id = entryID(backend,name,file);
    return readMetadata({id,backend,name,path:file,size:Number(size)||0,capabilities:[]});
}

module.exports={OL,LIVE,LM,GG,API,ST,apiLabels,managed,features,runtimeCapabilities,chatTemplate,capabilityFlag,reasoningOrder,reasoningLevels,defaultReasoningLevel,readMetadata,rules,entry,entryID,cleanName,isEngineName,modelLeaf,isNonChatName,ggufAuxiliary,engineRole,supportsChat,validModelTitle,key,validLimit,contextLimit,nameQuant,exactQuant,configuredQuant,detectTags};
