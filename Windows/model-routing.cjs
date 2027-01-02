'use strict';

const images=require('./images.cjs');
const {OL,LIVE,LM,GG,API,managed,apiLabels,rules,validLimit,nameQuant,reasoningOrder}=require('./model-metadata.cjs');
const {displayTitle,featureLabels,capabilityLabel}=require('./model-display.js').createModelDisplay(rules);
const {ollamaAlternate,valid}=require('./ports.cjs');
const {RequestError}=require('./scheduler.cjs');

class Invalid extends Error {}
function requireValid(ok) {if (!ok) throw new Invalid();}

// Only a verified One listener can route across the catalog. Single-model
// sharing stays pinned to its selected engine.
const alias='Glimmer One';
const ollama=item=>item?.backend===OL || item?.backend===LIVE;
const modality=m=>images.video(m) ? 'video':images.enabled(m) ? 'image':'text';
const routeKey=m=>modality(m)+':'+m.name;
function localChoices({selected,models},native=false,ambiguous) {
    if (!selected) return [];
    const unique=new Map();
    // The API route disambiguates same-named text, image and video models.
    for (const m of models) {
        // Non-Ollama engines cannot conflict on a native /api/ route.
        if (native && !ollama(m)) continue;
        const id=routeKey(m),duplicate=unique.has(id);
        if (duplicate) ambiguous?.add(id);
        unique.set(id,duplicate ? null:m);
    }
    // An already selected entry disambiguates duplicate file/service IDs.
    const current=!native || ollama(selected);
    if (current) unique.delete(routeKey(selected));
    const choices=Array.from(unique.values()).filter(m=>m && m.name!==alias);
    if (current) choices.unshift(selected);
    return choices;
}
function preferred(state,choices) {
    if (choices.length<2) return choices[0];
    if (choices[0]===state.selected) return state.selected;
    for (const recent of state.recent) {
        const match=choices.find(m=>m.id===recent);
        if (match) return match;
    }
    return choices[0];
}

// A routing estimate only. Count the longest prompt in a batch and never
// charge inline media bytes as text or change the engine's token budget.
function contextDemand(route,body,budget) {
    const bytes=v=>typeof v==='string' ? Buffer.byteLength(v):0;
    const text=v=>Array.isArray(v) ? v.reduce((n,p)=>n+bytes(p?.text)+bytes(p?.refusal),0):bytes(v);
    const schema=v=>v && typeof v==='object' ? bytes(JSON.stringify(v)):0;
    const native=route.startsWith('/api/');
    let input=bytes(body.system)+bytes(body.instructions)+schema(body.tools)+schema(body.functions)+
        schema(body.response_format)+schema(body.text?.format);
    // Native Ollama uses format for an inline schema. A plain "json" flag costs no prompt text.
    if (native) input+=schema(body.format);
    if (route==='/api/generate') input+=bytes(body.template);
    let continuation=route==='/v1/responses' && nonempty(body.previous_response_id);
    if (route==='/api/generate' || route==='/v1/completions') {
        let longest=bytes(body.prompt);
        if (Array.isArray(body.prompt)) {
            if (typeof body.prompt[0]==='number') longest=body.prompt.length*3;
            else for (const p of body.prompt) longest=Math.max(longest,Array.isArray(p)? p.length*3:bytes(p));
        }
        input+=longest+bytes(body.suffix);
        if (route==='/api/generate' && Array.isArray(body.context) && body.context.length) {
            input+=body.context.length*3;
            continuation=true;
        }
    } else {
        const vars=route==='/v1/responses' && nonempty(body.prompt?.id) && body.prompt.variables;
        if (vars && typeof vars==='object' && !Array.isArray(vars)) {
            for (const v of Object.values(vars)) input+=text(v)+bytes(v?.text);
        }
        const messages=route==='/v1/responses' ? body.input:body.messages;
        input+=bytes(messages);
        if (Array.isArray(messages)) for (const m of messages) {
            input+=12+text(m?.content)+text(m?.output)+text(m?.input)+bytes(m?.text)+bytes(m?.arguments)+bytes(m?.refusal)+
                schema(m?.tool_calls)+schema(m?.function_call);
            if (m?.role==='assistant') input+=bytes(m.reasoning_content)+bytes(m.thinking)+text(m.reasoning);
            if (route==='/v1/responses' && m?.type==='reasoning') input+=text(m.summary);
            if (['assistant','tool','function'].includes(m?.role) || toolOutput(m?.type)) continuation=true;
        }
    }
    const output=native ? body.options?.num_predict:body.max_completion_tokens??body.max_output_tokens??body.max_tokens;
    const floor=native && validLimit(body.options?.num_ctx) ? body.options.num_ctx:0;
    // A total output cap includes thinking. Only reserve a separate budget if it will reach the engine.
    const tokens=Math.ceil(input/3),cap=validLimit(output)?output:undefined;
    const basic=Math.max(floor,tokens+(cap ?? 0)),full=Math.max(floor,tokens+(cap ?? budget));
    return {needed:m=>reasoningUnsupported(m)?basic:full,continuation};
}

// Resolve explicit strengths only after media, tools and context. A stale
// Agent catalog must not turn a light request into an expensive default.
function checkEffort(levels,effort) {
    if (effort && levels.length && !levels.includes(effort))
        throw new RequestError(422,'当前可用模型不支持此思考档位 请刷新模型列表或省略档位');
}
function pinned(item,effort) {
    if (item && effort) checkEffort(declaredStrengths(item),effort);
    return item;
}
function reasoningCandidates(choices,{enabled,effort}) {
    if (!enabled) return choices;
    const capable=choices.filter(thinking);
    if (effort) {
        const exact=capable.filter(m=>m.reasoningLevels?.includes(effort));
        if (exact.length) return exact;
        for (const item of capable) checkEffort(declaredStrengths(item),effort);
    }
    return capable.length ? capable:choices;
}
function adaptiveChoice(state,choices,demand,low,excludedID,reason) {
    if (demand) {
        const fit=[],possible=[];
        let knownLongFit=false;
        for (const m of choices) {
            const capacity=state.contextLimit?.(m) ?? m.maxContext;
            const needed=demand.needed(m);
            if (validLimit(capacity)) {
                if (capacity<needed) continue;
                if (needed>8192) knownLongFit=true;
                fit.push(m);
            } else if (needed<=8192) fit.push(m);
            possible.push(m);
        }
        // A missing limit is not proof of a mismatch. Prefer known capacity
        // for long requests, without displacing a live service on short ones.
        if (knownLongFit) choices=fit;
        else if (possible.length) choices=possible;
        else return excludedID===undefined ? pinned(preferred(state,choices),reason.effort):undefined;
    }
    choices=reasoningCandidates(choices,reason);
    if (excludedID!==undefined) choices=choices.filter(m=>m.id!==excludedID);
    const first=preferred(state,choices);
    if (choices.length<2 || demand?.continuation) return first;
    if (low) {
        // On-disk weights are a relative hint, never a RAM requirement.
        const light=choices.reduce((a,m)=>m.size>0 && m.size<a.size ? m:a,first);
        return light.size<=first.size*0.75 ? light:first;
    }
    if ((first===state.selected && state.ready) || !state.speed) return first;
    const baseline=state.speed(first);
    if (!(baseline>0)) return first;
    let best=first,rate=baseline;
    for (const m of choices) {
        if (m===first) continue;
        const speed=state.speed(m);
        if (speed>rate) {best=m;rate=speed;}
    }
    return rate>=baseline*1.3 ? best:first;
}
// Older catalogs may store capability aliases instead of the picker's labels.
const supports=(m,label)=>!images.enabled(m) && Array.isArray(m.capabilities) &&
    m.capabilities.some(value=>value===label || typeof value==='string' && capabilityLabel(value)===label);
const unreportedInputs=m=>!['文本','视觉','音频','视频'].some(label=>supports(m,label));
const vision=m=>supports(m,'视觉');
const toolModel=m=>supports(m,'工具');
// Older Strata Qwen4 endpoints accept effort but omit it from /v1/models.
// This is a wire default only. Never invent slider positions from a name.
const strataQwen=m=>m.reasoningLevels===undefined &&
    (m.backend==='Strata' || m.apiEngine==='strata' || m.owner==='strata') &&
    /(?:^|[^a-z0-9])qwen[-_ ]?4(?:$|[^a-z0-9])/i.test(m.name);
const thinking=m=>!images.enabled(m) && (Array.isArray(m.reasoningLevels)
    ? m.reasoningLevels.some(value=>value!=='none' && reasoningOrder.includes(value))
    : supports(m,'思考') || strataQwen(m));
const toolOutput=type=>type==='function_call_output' || type==='custom_tool_call_output';
const hasObjects=items=>Array.isArray(items) && items.some(v=>v && typeof v==='object' && !Array.isArray(v));
function usesTools(body) {
    const choice=body.tool_choice ?? body.function_call;
    if (choice==='none') return false;
    if (choice==='required' || hasObjects(body.tools) || hasObjects(body.functions)) return true;
    // An agent may repeat only its named choice, omitting the declaration list.
    if (choice && (body.tool_choice==null || choice.type==='function' || choice.type==='custom')) {
        const name=choice.function?.name ?? choice.name;
        if (typeof name==='string' && name.trim()) return true;
    }
    // A follow-up can contain just the result of the previous tool call.
    const history=body.messages ?? body.input;
    return Array.isArray(history) && history.some(m=>m?.role==='tool' || m?.role==='function' ||
        toolOutput(m?.type) || m?.type==='function_call' || m?.type==='custom_tool_call' ||
        (m?.role==='assistant' && (hasObjects(m.tool_calls) ||
            typeof m.function_call?.name==='string' && m.function_call.name.length>0)));
}
const budgetKeys=['reasoning_budget_tokens','thinking_token_budget','thinking_budget','thinking_budget_tokens'];
const reasoningUnsupported=item=>Array.isArray(item?.reasoningLevels) && !item.reasoningLevels.length;
const strengthOrder=reasoningOrder.filter(level=>level!=='none' && level!=='on');
function declaredStrengths(item) {
    if (images.enabled(item) || !Array.isArray(item?.reasoningLevels)) return [];
    return strengthOrder.filter(level=>item.reasoningLevels.includes(level));
}
function effortOptions(item) {
    const levels=declaredStrengths(item);
    return levels.length>=2 ? levels:[];
}
function preferredStrength(item,levels,choice) {
    return [choice,item.defaultReasoningLevel,'high','medium'].find(value=>levels.includes(value)) ?? levels.at(-1);
}
function requestedEffort(body,levels=strengthOrder) {
    for (const value of [body.reasoning_effort,body.reasoning?.effort,body.think,body.chat_template_kwargs?.reasoning_effort]) {
        if (typeof value==='string' && levels.includes(value.toLowerCase())) return value.toLowerCase();
    }
}
function applyReasoning(body,item,route,choice,one=false) {
    const native=route==='/api/chat' || route==='/api/generate';
    if (!native && route!=='/v1/responses' && route!=='/v1/chat/completions') return;
    // Tools or media can force One onto a non-thinking engine. Missing metadata is inconclusive.
    if (one && reasoningUnsupported(item)) {
        for (const key of ['reasoning_effort','reasoning','thinking','think','enable_thinking',...budgetKeys]) delete body[key];
        const template=body.chat_template_kwargs;
        if (template && typeof template==='object' && !Array.isArray(template)) {
            delete template.reasoning_effort;
            delete template.enable_thinking;
            if (!Object.keys(template).length) delete body.chat_template_kwargs;
        }
        return;
    }
    if (!thinking(item)) return;
    const levels=declaredStrengths(item);
    // Wake can replace stale catalog levels with the engine's actual scale.
    if (one) checkEffort(levels,requestedEffort(body));
    const requested=requestedEffort(body,strataQwen(item) ? strengthOrder:levels);
    // Clients use several spellings. Strip contradictory switches only on a
    // reasoning model, preserving positive budgets, summaries and other options.
    const template=body.chat_template_kwargs,reasoning=body.reasoning;
    const templateLevel=template?.reasoning_effort!=null;
    delete body.reasoning_effort;
    if (body.think!=null) body.think=true;
    if (body.enable_thinking!=null) body.enable_thinking=true;
    if (body.thinking && typeof body.thinking==='object') {
        if (body.thinking.enabled!=null) body.thinking.enabled=true;
        if (body.thinking.type!=null && body.thinking.type!=='adaptive') body.thinking.type='enabled';
    } else if (body.thinking!=null) body.thinking=true;
    for (const option of [body.thinking,reasoning]) {
        if (option && typeof option==='object' && !validLimit(option.budget_tokens)) delete option.budget_tokens;
    }
    for (const key of budgetKeys) if (!validLimit(body[key])) delete body[key];
    if (template && typeof template==='object') {
        delete template.reasoning_effort;
        if (template.enable_thinking!=null) template.enable_thinking=true;
        if (!Object.keys(template).length) delete body.chat_template_kwargs;
    }
    if (reasoning && typeof reasoning==='object') {
        delete reasoning.effort;
        if (reasoning.enabled!=null) reasoning.enabled=true;
        if (!Object.keys(reasoning).length) delete body.reasoning;
    } else if (reasoning!==true) delete body.reasoning;
    const effort=requested ?? preferredStrength(item,levels,choice) ?? (strataQwen(item) ? 'high':undefined);
    if (native) body.think=effort ?? true;
    else if (!effort) body.chat_template_kwargs={...body.chat_template_kwargs,enable_thinking:true};
    else {
        if (route==='/v1/responses') body.reasoning={...body.reasoning,effort};
        else body.reasoning_effort=effort;
        // MLX renders the prompt from template kwargs. An Ollama MLX badge alone is not an MLX server.
        if (templateLevel || item.backend===API && /^mlx(?:[-_.]v?lm)?$/i.test(item.apiEngine || item.owner))
            body.chat_template_kwargs={...body.chat_template_kwargs,reasoning_effort:effort,enable_thinking:true};
    }
    // Only an explicit, accepted, adjustable level can change a saved choice.
    if (levels.length>1) return requested;
}
// Budget aliases describe the same allowance. Rebuild only these numeric fields for LAN requests.
function reasoningBudget(body,fields) {
    let limit=0;
    for (const key of budgetKeys) {
        const value=body[key];
        if (!validLimit(value)) continue;
        if (fields) fields[key]=value;
        limit=Math.max(limit,value);
    }
    for (const key of ['thinking','reasoning']) {
        const value=body[key]?.budget_tokens;
        if (!validLimit(value)) continue;
        if (fields) fields[key]={budget_tokens:value};
        limit=Math.max(limit,value);
    }
    return limit;
}
function reasoningRequest(body) {
    const effort=requestedEffort(body),budgetFields={};
    const budget=reasoningBudget(body,budgetFields);
    return {effort,enabled:usesReasoning(body,effort,budget),budget,budgetFields};
}
function usesReasoning(body,level=requestedEffort(body),budget=reasoningBudget(body)) {
    if (level) return true;
    const template=body.chat_template_kwargs,thinking=body.thinking;
    const effort=body.reasoning_effort ?? body.reasoning?.effort ?? body.think ??
        body.enable_thinking ?? template?.enable_thinking ?? template?.reasoning_effort;
    if (effort!=null) return effort===true || typeof effort==='string' && strengthOrder.includes(effort.toLowerCase());
    if (typeof thinking?.type==='string') return ['enabled','adaptive'].includes(thinking.type);
    const flag=(thinking && typeof thinking==='object' && !Array.isArray(thinking) ? thinking.enabled:thinking) ?? body.reasoning?.enabled;
    if (flag!=null) return flag===true;
    return budget>0;
}
const nonempty=v=>typeof v==='string' && /\S/u.test(v);
// An inline media header alone must not trigger a model switch.
function mediaValue(value) {
    if (typeof value!=='string' || !/^data:/i.test(value)) return nonempty(value);
    const comma=value.indexOf(',');
    return comma>=0 && nonempty(value.slice(comma+1));
}
const references=v=>Array.isArray(v) && v.length>0 && v.every(mediaValue);
// Routing and wake checks must agree on what constitutes a media input.
function mediaInput(p) {
    const url=v=>mediaValue(v?.url ?? v) || nonempty(p.file_id);
    switch (p?.type) {
        case 'input_image': case 'image_url': return url(p.image_url) ? '视觉':null;
        case 'input_audio': case 'audio_url': return mediaValue(p.input_audio?.data) || url(p.audio_url) ? '音频':null;
        case 'input_video': case 'video_url': return url(p.video_url) ? '视频':null;
        case 'file': case 'input_file': {
            // Only inspect the inline MIME header, never guess from a filename or fetch a URL.
            const file=p.file ?? p,data=file.file_data ?? file.file_url;
            if (typeof data!=='string') return null;
            const kind=/^data:(image|audio|video)\/[\w.+-]+(?:;[^,]*)?,\S/i.exec(data.slice(0,256))?.[1];
            return kind ? {image:'视觉',audio:'音频',video:'视频'}[kind.toLowerCase()]:null;
        }
        default: return null;
    }
}
function chatInputs(route,body) {
    if (route==='/api/generate') return references(body.images) ? ['视觉']:[];
    if (route==='/api/chat') return Array.isArray(body.messages) && body.messages.some(m=>references(m?.images)) ? ['视觉']:[];
    const parts=route==='/v1/responses' ? body.input:route==='/v1/chat/completions' ? body.messages:null;
    const required=new Set();
    function inspect(p) {
        const label=mediaInput(p);
        if (label) required.add(label);
    }
    const vars=route==='/v1/responses' && nonempty(body.prompt?.id) && body.prompt.variables;
    if (vars && typeof vars==='object' && !Array.isArray(vars)) Object.values(vars).forEach(inspect);
    for (const item of Array.isArray(parts) ? parts:[]) {
        inspect(item);
        if (Array.isArray(item?.content)) item.content.forEach(inspect);
        if (route==='/v1/responses' && toolOutput(item?.type) && Array.isArray(item.output)) item.output.forEach(inspect);
    }
    return [...required];
}

// A blank text part is common alongside an image, but cannot wake a model by itself.
function contentInput(value,allowBlankText=false) {
    if (!Array.isArray(value)) return allowBlankText ? typeof value==='string':nonempty(value);
    let present=allowBlankText && value.length>0;
    for (const part of value) {
        if (['text','input_text','output_text'].includes(part?.type)) {
            if (typeof part.text!=='string') return false;
            present ||= nonempty(part.text);
        } else if (part?.type==='file' || part?.type==='input_file') {
            const file=part.file ?? part;
            if (!nonempty(file.file_id) && !mediaValue(file.file_data) && !mediaValue(file.file_url)) return false;
            present=true;
        } else if (part?.type==='refusal' && nonempty(part.refusal) || mediaInput(part)) present=true;
        else return false;
    }
    return present;
}
const ollamaInput=(value,images)=>images==null || Array.isArray(images) && !images.length ?
    nonempty(value):(value==null || typeof value==='string') && references(images);
// Some clients prepend optional empty instructions. Always validate the last message and media.
function messageInput(m,hasNext,native=false) {
    const optional=hasNext && (m?.role==='system' || m?.role==='developer') &&
        (m.images==null || Array.isArray(m.images) && !m.images.length);
    if (native) return optional ? typeof m.content==='string':ollamaInput(m.content,m.images);
    return contentInput(m?.content,optional);
}
function chatHistoryInput(messages,native) {
    if (!Array.isArray(messages) || !messages.length) return false;
    const calls=new Set(),unresolved=new Set();
    // Native Ollama may omit IDs. Each call in this tool batch permits one named result.
    const nativeCalls=new Map();
    for (const [index,m] of messages.entries()) {
        if (!nonempty(m?.role)) return false;
        if (native && m.role!=='tool') nativeCalls.clear();
        if (m.role==='assistant' && nonempty(m.function_call?.name)) continue;
        const content=messageInput(m,index+1<messages.length,native);
        if (m.role==='assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            for (const tool of m.tool_calls) {
                const name=tool?.function?.name;
                const named=nonempty(name) || nonempty(tool?.custom?.name);
                if (!nonempty(tool?.id)) {
                    if (!named) return false;
                    if (native && tool.id==null && nonempty(name)) nativeCalls.set(name,(nativeCalls.get(name) || 0)+1);
                    continue;
                }
                calls.add(tool.id);
                // Some agents omit the tool name in replayed history. A bare ID alone cannot wake a model.
                if (!named && !content) unresolved.add(tool.id);
            }
            continue;
        }
        if (m.role==='tool' && calls.delete(m.tool_call_id)) {
            unresolved.delete(m.tool_call_id);
            if (typeof m.content==='string') continue; // A matched result may be empty.
        }
        if (native && m.role==='tool' && m.tool_call_id==null && nativeCalls.get(m.tool_name)) {
            nativeCalls.set(m.tool_name,nativeCalls.get(m.tool_name)-1);
            if (typeof m.content==='string' && (m.images==null || Array.isArray(m.images) && !m.images.length)) continue;
        }
        // A refusal can replace assistant text in history, never the new request.
        if (!native && m.role==='assistant' && index+1<messages.length && nonempty(m.refusal) &&
            (m.content==null || typeof m.content==='string') && m.images==null) continue;
        if (!content) return false;
    }
    return unresolved.size===0;
}
function mayWake(route,body) {
    if (!nonempty(body.model) || body.stream!=null && typeof body.stream!=='boolean') return false;
    if (route==='/api/generate') return ollamaInput(body.prompt,body.images);
    if (route==='/v1/completions') {
        const tokens=v=>Array.isArray(v) && v.length>0 && v.every(x=>Number.isSafeInteger(x) && x>=0);
        const p=body.prompt;
        return nonempty(p) || Array.isArray(p) && p.length>0 && (p.every(nonempty) || tokens(p) || p.every(tokens));
    }
    if (route==='/v1/responses') {
        const calls=new Set();
        if (nonempty(body.prompt?.id) || nonempty(body.input)) return true;
        return Array.isArray(body.input) && body.input.length>0 && body.input.every((item,index)=>{
            const type=item?.type;
            if (toolOutput(type)) {
                const matched=calls.delete(item.call_id) || nonempty(body.previous_response_id);
                return nonempty(item.call_id) && (contentInput(item.output) || matched && typeof item.output==='string');
            }
            if (type==='function_call' || type==='custom_tool_call') {
                if (!nonempty(item.name)) return false;
                if (nonempty(item.call_id)) calls.add(item.call_id);
                return true;
            }
            if (type==='item_reference' || type==='reasoning') return nonempty(item.id) || nonempty(item.encrypted_content);
            if (type==='message' || type==null) return messageInput(item,index+1<body.input.length);
            return contentInput([item]);
        });
    }
    return (route==='/api/chat' || route==='/v1/chat/completions') && chatHistoryInput(body.messages,route==='/api/chat');
}
function modelInfo(id,choices,chat,remote=false,agent=false) {
    const video=choices.some(images.video);
    const pictures=choices.filter(m=>images.enabled(m) && m.imageMode && !images.video(m));
    const image_edit=pictures.length>0,image_generation=pictures.some(m=>m.imageMode!=='edit');
    const tools=choices.some(toolModel);
    const input=['text'],output=chat ? ['text']:[];
    if (video || image_edit || choices.some(vision)) input.push('image');
    if (choices.some(m=>supports(m,'音频'))) input.push('audio');
    if (choices.some(m=>supports(m,'视频'))) input.push('video');
    if (image_edit) output.push('image');
    if (video) output.push('video');
    const architecture={input_modalities:input,output_modalities:output};
    // One can switch engines after discovery. Only advertise shared named levels.
    const thinkers=choices.filter(thinking);
    const levels=declaredStrengths(thinkers[0]).filter(level=>thinkers.every(m=>m.reasoningLevels?.includes(level)));
    return {id,...(levels.length && {reasoning_levels:levels}),object:'model',created:0,owned_by:remote ? 'local':'glimmer',...architecture,
        architecture,supported_parameters:tools ? ['tools']:[],capabilities:{input,output,tools,image_generation,image_edit,
            ...(video && {video_generation:true}),...(agent && {chat_vision:choices.some(vision)}),
            ...(agent && chat && {pdf_text:true}),...(agent && thinkers.length && {reasoning:true})}};
}
// Badges may originate in a private engine's free-form metadata. Publish
// only recognized formats, engines and variant/quantization labels.
const agentLabels=new Set(featureLabels([OL,LIVE,LM,GG,API,...managed,...apiLabels.values(),
    'Diffusers','SD.cpp','SAFETENSORS','ONNX','MLX','DFlash2',...(rules.variantBadges || []).map(([label])=>label),
    ...rules.ggufTypes.filter(Boolean)]));
// Keep path-shaped and private engine IDs callable locally but out of client discovery.
function privateAgentValue(value) {
    return value.includes('://') || value.includes('\\') ||
        /^(?:[a-z]:\/|file:|https?:|data:|localhost:|\/|~\/|(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?:[:/]|$))|(?:^|\/)\.\.(?:\/|$)|:[^ ]*@/i.test(value);
}
function agentModelID(id,imageTool=false) {
    if (Buffer.byteLength(id)>256 || privateAgentValue(id) || ['__proto__','prototype','constructor'].includes(id)) return false;
    // Only structured image settings can carry folder tags such as (1) and [8bit].
    const checked=imageTool ? id.replace(/\([一-鿿A-Za-z0-9_.+ -]+\)|\[[一-鿿A-Za-z0-9_.+ -]+\]/gu,'_'):id;
    return /^(?:(?:hf\.co\/)?[一-鿿A-Za-z0-9_][一-鿿A-Za-z0-9_.-]*\/)?[一-鿿A-Za-z0-9_][一-鿿A-Za-z0-9_.:+@ -]*$/u.test(checked);
}
function agentVariant(m,id,ambiguous) {
    const title=displayTitle(m),output=modality(m);
    const name=!title || privateAgentValue(title) || typeof m.modelName==='string' && privateAgentValue(m.modelName) ? id:title;
    const features=featureLabels([m.backend,...(m.badges || [])].filter(v=>typeof v==='string'))
        .filter(v=>agentLabels.has(v) || nameQuant(v)?.toUpperCase()===v);
    return {name,output,features,...(ambiguous.has(routeKey(m)) ? {requires_selection:true}:{selector:output+'_model'})};
}
function localCatalog(state,native=false,requested,{agent=false}={}) {
    const ambiguous=agent && requested!==alias ? new Set():undefined;
    const choices=localChoices(state,native,ambiguous);
    if (!choices.length) return [];
    function row(id,items) {
        if (native) return {name:id,model:id};
        const text=items.find(m=>!images.enabled(m));
        const info=modelInfo(id,items,!!text,false,agent);
        if (!agent) return info;
        info.name=id;
        if (id!==alias) {
            const variants=items.map(m=>agentVariant(m,id,ambiguous));
            // The selected engine comes first internally. Publish a stable name across switches.
            info.variants=variants.sort((a,b)=>info.output_modalities.indexOf(a.output)-info.output_modalities.indexOf(b.output));
            info.name=variants[0].name;
        }
        if (text) {
            // Keep the hardware maximum separate from the configured or running context.
            const limits=items.filter(m=>!images.enabled(m)).map(m=>{
                const value=state.contextLimit ? state.contextLimit(m):m.maxContext;
                return validLimit(m.maxContext) && validLimit(value) ? Math.min(m.maxContext,value):value;
            });
            if (limits.every(validLimit)) info.context_length=limits.reduce((a,b)=>Math.min(a,b));
            if (id!==alias && validLimit(text.maxContext)) info.max_context=text.maxContext;
            if (info.reasoning_levels) {
                const effort=m=>preferredStrength(m,declaredStrengths(m),state.reasoningChoice?.(m));
                const first=items.find(thinking),choice=effort(first);
                // Without a selected thinker, One can only report a unanimous choice.
                if (info.reasoning_levels.includes(choice) && (id!==alias || first===state.selected ||
                    items.every(m=>m===first || !thinking(m) || effort(m)===choice))) info.reasoning_effort=choice;
            }
        }
        if (id!==alias) {
            if (privateAgentValue(id)) info.agent_eligible=false;
            for (const item of items.filter(images.enabled)) {
                const defaults=state.mediaDefaults?.(item);
                if (images.video(item)) {
                    info.video_parameters={...(defaults ?? images.savedOptions(undefined,item)),sizes:item.videoSizes ?? rules.videoSizes,max_reference_images:1};
                } else if (item.imageMode) {
                    const {size,steps}=images.options({size:defaults});
                    info.image_parameters={size,steps,supports_strength:item.imageMode==='strength',max_reference_images:item.imageLimit ?? 1};
                }
            }
        }
        return info;
    }
    // Agent detail queries and the One LAN listing need only one public row.
    if (requested!==undefined) {
        const items=requested===alias ? choices:choices.filter(m=>m.name===requested);
        return items.length ? [row(requested,items)]:[];
    }
    const groups=Map.groupBy(choices,m=>m.name);
    groups.delete(alias);
    const names=state.one ? [alias,...groups.keys()]:[...groups.keys(),alias];
    return names.map(id=>row(id,id===alias ? choices:groups.get(id)));
}
// Discovery is regenerated from the same authorized catalog used for routing.
const discoveryPath='/v1/opencode/models',bootstrapPath='/v1/opencode.json';
const groupID='glimmer-windows',groupName='Glimmer · Windows';
function agentConnection(data,port) {
    const one=data.find(m=>m.id===alias),model=one || data[0],caps=model?.capabilities;
    const routes={};
    const route=(path,selector)=>one ? {path,selector}:{path};
    if (model?.output_modalities.includes('text')) routes.chat=route('/chat/completions','text_model');
    if (caps?.image_generation) routes.image_generation=route('/images/generations','image_model');
    if (caps?.image_edit) routes.image_edit=route('/images/edits','image_model');
    if (caps?.video_generation) routes.video_generation=route('/videos/generations','video_model');
    return {provider_id:'glimmer',provider_name:groupName,platform:'Windows',
        base_url:'http://127.0.0.1:'+port+'/v1',protocol:'openai-compatible',authentication:'none',
        group_id:groupID,group_by:'base_url',opencode:{config:bootstrapPath,discovery:discoveryPath},...(one && {unified_model:alias}),routes};
}
// Only the live loopback listener and routable IDs belong on the clipboard.
function agentConnectionText(port,state) {
    if (!valid(port) || !state?.selected) return;
    const data=localCatalog(state);
    const {base_url:base,routes}=agentConnection(data,port);
    if (!Object.keys(routes).length) return;
    const path=require('node:path'),fs=require('node:fs');
    const file=path.join(__dirname,'AgentHelper.txt');
    let setup;
    try {setup=fs.readFileSync(fs.existsSync(file)?file:path.join(__dirname,'../Resources/AgentHelper.txt'),'utf8').trim();}
    catch {return;}
    if (!setup) return;
    const lines=[setup,'',
        '分组  '+groupName+'（'+groupID+'）',
        '本机 API  '+base+'（OpenAI 兼容）',
        '认证  无需密钥，客户端必填时使用 glimmer',
        '统一模型 ID  '+alias,
        '实时模型清单  GET '+base+'/models'
    ];
    for (const [key,label] of [['chat','对话'],['image_generation','生图'],['image_edit','编辑图片'],['video_generation','生成视频']])
        if (routes[key]) lines.push(label+'  POST '+base+routes[key].path);
    if (routes.chat) lines.push('Codex  POST '+base+'/responses（仅在引擎支持 Responses 时使用独立提供商和配置，不替换登录账号）');
    if (routes.chat || routes.image_generation) lines.push('OpenCode 分组配置  GET http://127.0.0.1:'+port+bootstrapPath+'（支持时合并 providers，保留 discovery 和图片条目）');
    const ids={};
    let budget=2048;
    for (const {id,output_modalities} of data) {
        if (id===alias) continue;
        // Omit the snapshot rather than present a partial list or paste untrusted free text.
        const bytes=Buffer.byteLength(id);
        budget-=output_modalities.length*(bytes+3);
        if (budget<0 || !agentModelID(id)) {
            budget=-1;
            break;
        }
        for (const mode of output_modalities) (ids[mode]??=[]).push(id);
    }
    const snapshot=JSON.stringify(ids);
    if (budget>=0 && Object.keys(ids).length && Buffer.byteLength(snapshot)<=2048) lines.push('各输出类型的模型 ID  '+snapshot);
    else lines.push('模型 ID 清单已省略，请读取实时模型清单。');
    return lines.join('\n');
}
function openCodeConfig(port,state) {
    const provider={name:groupName,package:'@opencode/ai/providers/openai-compatible',
        settings:{baseURL:'http://127.0.0.1:'+port+'/v1',apiKey:'glimmer'},
        discovery:{format:'openrouter',path:discoveryPath}};
    // Keep one upstream ID for port matching. Named image tools pin the engine in the body.
    const rows=state ? localCatalog(state,false,undefined,{agent:true}):[];
    const one=rows.find(row=>row.id===alias);
    if (one?.capabilities.image_generation) {
        const reserved=new Set(rows.map(row=>row.id));
        const used=new Set(rows.filter(row=>row.output_modalities.includes('text')).map(row=>row.id));
        provider.models={};
        function add(row,id) {
            const base=id ?? 'Glimmer One Image';
            let key=base;
            for (let n=1;used.has(key) || (key!==base && reserved.has(key));n++) key=base+(n===1?' Image':' Image '+n);
            used.add(key);
            provider.models[key]={type:'image',modelID:alias,
                package:'@opencode/ai/providers/openai-compatible/images',settings:{apiKey:'glimmer'},
                capabilities:{tools:false,input:row.capabilities.image_edit?['text','image']:['text'],output:['image']},
                ...(id && {body:{image_model:id}})};
        }
        add(one);
        for (const row of rows) {
            const {id}=row;
            if (!row.capabilities.image_generation || !row.variants?.some(v=>v.selector==='image_model') || !agentModelID(id,true)) continue;
            add(row,id);
        }
    }
    return {$schema:'https://opencode.ai/config.json',providers:{[groupID]:provider}};
}
function openCodeRows(rows) {
    return rows.filter(r=>r.output_modalities.includes('text') && !privateAgentValue(r.id)).map(r=>{
        const caps=r.capabilities,params=[];
        if (caps.tools) params.push('tools','tool_choice');
        if (caps.reasoning) params.push('reasoning');
        const input=r.input_modalities.filter(m=>m!=='image' || caps.chat_vision);
        input.push('file');
        return {id:r.id,name:r.name || r.id,architecture:{input_modalities:input,output_modalities:['text']},
            ...(caps.reasoning && {reasoning:{supported_efforts:r.reasoning_levels ?? []}}),
            supported_parameters:params,...(r.context_length && {context_length:r.context_length})};
    });
}
function namedImage(models,id) {
    if (typeof id!=='string' || !id.trim() || id===alias) throw new Invalid();
    const matches=models.filter(m=>images.enabled(m) && m.name===id);
    if (matches.length) return matches.length===1 ? matches[0]:undefined;
    const target=images.aliasTarget(models,id);
    // A distinct display alias must not bypass a duplicate public model ID.
    if (target && !models.some(m=>m!==target && m.name===target.name)) return target;
}
function matchesSource(fresh,item) {
    return fresh.backend===item.backend && fresh.name===item.name && fresh.path===item.path &&
        fresh.servicePort===item.servicePort && fresh.owner===item.owner && fresh.apiEngine===item.apiEngine &&
        fresh.digest===item.digest && fresh.manifest?.digest===item.manifest?.digest && fresh.manifest?.file===item.manifest?.file &&
        fresh.imageMode===item.imageMode && fresh.imagePipeline===item.imagePipeline && (item.size===0 || fresh.size===item.size);
}
function localTarget(state,route,body,excludedID,owner,queued) {
    const {selected,one,instance,ready}=state;
    const native=route.startsWith('/api/'),image=images.routes.includes(route);
    const video=route===images.videoRoute;
    const compatible=m=>(!native || ollama(m)) && image===images.enabled(m) && video===images.video(m);
    const id=Object.hasOwn(body,'model') ? body.model:body.name;
    if (excludedID!==undefined && (body.model!==alias || ['text_model','image_model','video_model'].some(k=>Object.hasOwn(body,k)))) return;
    // OpenCode converts aspect ratios to multiples of 16. Align
    // One requests without expanding the supported range.
    if (image && !video && body.model===alias && typeof body.size==='string') {
        if (body.size==='auto') delete body.size;
        else if (/^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(body.size)) {
            const dims=body.size.split('x').map(Number);
            if (dims.every(n=>n>=512 && n<=1536 && n%16===0))
                body.size=dims.map(n=>Math.round(n/64)*64).join('x');
        }
    }
    if (native && body.name!==undefined && body.name!==id) return;
    const hint=video ? 'video_model':'image_model';
    requireValid(!Object.hasOwn(body,video ? 'image_model':'video_model'));
    if (Object.hasOwn(body,'text_model')) {
        const name=body.text_model;
        requireValid(route==='/v1/chat/completions' && body.model===alias && !Object.hasOwn(body,'image_model') &&
            typeof name==='string' && name.trim() && name!==alias);
        // A saved client choice must not depend on which duplicate is currently selected.
        const matches=state.models.filter(m=>m.name===name && compatible(m));
        if (!selected || matches.length!==1 || selected.name===name && compatible(selected) && selected!==matches[0]) return;
        const item=matches[0];
        if (chatInputs(route,body).some(label=>!supports(item,label)) && !unreportedInputs(item)) return;
        return pinned(item,requestedEffort(body));
    }
    if (Object.hasOwn(body,hint)) {
        requireValid(image);
        // A hint names one public catalog entry. Never fall back to another
        // model or pass a routing field through to the engine.
        const models=state.models.filter(compatible);
        const target=namedImage(models,body[hint]);
        if (!target || !localChoices(state).includes(target)) return;
        if (id!==undefined && id!==alias) requireValid(namedImage(models,id)===target);
        return target;
    }
    if (id===alias || (image && id===undefined)) {
        if (id===alias && route!=='/api/show' && body.model!==alias) return;
        const accepts=m=>{
            if (!compatible(m)) return false;
            if (!image) return true;
            if (video) return body.size===undefined || !m.videoSizes || m.videoSizes.includes(body.size);
            if (route===images.routes[0]) return m.imageMode!=='edit';
            return (body.strength===undefined || m.imageMode==='strength') &&
                (!Array.isArray(body.images) || body.images.length<=m.imageLimit);
        };
        const inputs=image ? []:chatInputs(route,body),tools=!image && usesTools(body);
        const reason=image ? {}:reasoningRequest(body);
        const supportsInputs=m=>inputs.every(label=>supports(m,label));
        const adaptive=id===alias && route!=='/api/show' && (image || mayWake(route,body));
        if (!adaptive && excludedID!==undefined) return;
        const demand=adaptive && !image ? contextDemand(route,body,reason.budget):null;
        // Native references and token IDs are meaningful only to the original engine.
        if (owner || route==='/v1/responses' && nonempty(body.previous_response_id) ||
            route==='/api/generate' && Array.isArray(body.context) && body.context.length) {
            if (excludedID!==undefined) return;
            const choices=localChoices(state,native).filter(accepts);
            const original=owner ? choices.find(owner):preferred(state,choices);
            if (!original || !supportsInputs(original) && !unreportedInputs(original)) return;
            const limit=state.contextLimit?.(original) ?? original.maxContext;
            if (validLimit(limit) && demand?.needed(original)>limit) return;
            return pinned(original,reason.effort);
        }
        const low=adaptive && state.lowMemory?.();
        // Keep an admitted target if it still fits, even after another stream switched models.
        if (queued && !localChoices(state,native).includes(queued)) return;
        const preferredItem=queued ?? (excludedID===undefined ? selected:undefined);
        if (preferredItem && accepts(preferredItem) && supportsInputs(preferredItem) &&
            (!tools || toolModel(preferredItem)) && (!reason.enabled || thinking(preferredItem)) &&
            (!reason.effort || preferredItem.reasoningLevels?.includes(reason.effort))) {
            if (!adaptive) return preferredItem;
            const limit=state.contextLimit?.(preferredItem) ?? preferredItem.maxContext;
            const fits=!demand || demand.needed(preferredItem)<=(validLimit(limit) ? limit:8192);
            if (fits && (queued || demand?.continuation || (ready && !low))) return preferredItem;
        }
        let candidates=localChoices(state,native).filter(accepts);
        if (inputs.length) {
            const known=candidates.filter(supportsInputs);
            // A service with no input declarations is a last resort. Partial support is insufficient.
            candidates=known.length ? known:candidates.filter(unreportedInputs);
        }
        // Keep input and tool constraints ahead of an optional reasoning preference.
        if (tools && candidates.some(toolModel)) candidates=candidates.filter(toolModel);
        if (adaptive) return adaptiveChoice(state,candidates,demand,low,excludedID,reason);
        return preferred(state,reasoningCandidates(candidates,reason));
    }
    if (id===undefined) {
        if (one) return;
        if (!ready) throw new Invalid();
        return compatible(selected) ? selected:undefined;
    }
    if (body.model===undefined && route!=='/api/show' && (!ready || id!==selected?.name)) throw new Invalid();
    if (typeof id!=='string' || !id || !selected) return;
    if (id===selected?.name && compatible(selected)) return selected;
    // Match direct calls without building the full agent catalogue every time.
    // Duplicate exact matches must never fall through to a different alias.
    const matches=state.models.filter(m=>m.name===id && compatible(m));
    if (matches.length) return matches.length===1 ? matches[0]:undefined;
    if (image) {
        const target=images.aliasTarget(state.models.filter(compatible),id);
        return target && localChoices(state).includes(target) ? target:undefined;
    }
    if (ready && id===instance && selected?.backend!=='mistral.rs' && compatible(selected)) return selected;
    const alternate=ollamaAlternate(id);
    if (alternate) return localChoices(state,native).find(m=>ollama(m) && m.name===alternate);
}

module.exports={agentConnection,agentConnectionText,bootstrapPath,chatInputs,supports,effortOptions,preferredStrength,
    applyReasoning,budgetKeys,reasoningRequest,requestedEffort,openCodeConfig,openCodeRows,discoveryPath,
    alias,ollama,vision,modelInfo,localCatalog,localTarget,matchesSource,mayWake,usesReasoning,Invalid,requireValid};
