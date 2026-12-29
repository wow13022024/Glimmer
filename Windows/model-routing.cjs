'use strict';

const images=require('./images.cjs');
const {OL,LIVE,LM,GG,API,managed,apiLabels,rules,validLimit,nameQuant}=require('./model-metadata.cjs');
const {displayTitle,featureLabels,capabilityLabel}=require('./model-display.js').createModelDisplay(rules);
const {ollamaAlternate}=require('./ports.cjs');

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
function contextDemand(route,body) {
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
    return {needed:Math.max(floor,Math.ceil(input/3)+(validLimit(output)?output:0)),continuation};
}

function adaptiveChoice(state,choices,demand,low,excludedID,reason) {
    if (demand) {
        const fit=[],possible=[];
        for (const m of choices) {
            const capacity=state.contextLimit?.(m) ?? m.maxContext;
            if (validLimit(capacity)) {
                if (capacity<demand.needed) continue;
                fit.push(m);
            }
            possible.push(m);
        }
        // A missing limit is not proof of a mismatch. Prefer known capacity
        // for long requests, without displacing a live service on short ones.
        if (fit.length && demand.needed>8192) choices=fit;
        else if (possible.length) choices=possible;
        else return excludedID===undefined ? preferred(state,choices):undefined;
    }
    if (reason && choices.some(thinking)) choices=choices.filter(thinking);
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
const thinking=m=>supports(m,'思考');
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
function usesReasoning(body) {
    const template=body.chat_template_kwargs;
    const effort=body.reasoning_effort ?? body.reasoning?.effort ?? body.think ??
        body.enable_thinking ?? template?.enable_thinking ?? template?.reasoning_effort;
    if (effort!=null) return effort===true || ['minimal','low','medium','high','xhigh'].includes(effort);
    if (typeof body.thinking?.type==='string') return ['enabled','adaptive'].includes(body.thinking.type);
    const flag=body.thinking ?? body.reasoning?.enabled;
    if (flag!=null) return flag===true;
    return validLimit(body.reasoning_budget_tokens ?? body.thinking_token_budget ?? body.thinking_budget ?? body.thinking_budget_tokens);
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
    if (video || image_edit || !remote && choices.some(vision)) input.push('image');
    if (agent && choices.some(m=>supports(m,'音频'))) input.push('audio');
    if (agent && choices.some(m=>supports(m,'视频'))) input.push('video');
    if (image_edit) output.push('image');
    if (video) output.push('video');
    const architecture={input_modalities:input,output_modalities:output};
    return {id,object:'model',created:0,owned_by:remote ? 'local':'glimmer',...architecture,
        architecture,supported_parameters:tools ? ['tools']:[],capabilities:{input,output,tools,image_generation,image_edit,
            ...(video && {video_generation:true})}};
}
// Badges may originate in a private engine's free-form metadata. Publish
// only recognized formats, engines and variant/quantization labels.
const agentLabels=new Set(featureLabels([OL,LIVE,LM,GG,API,...managed,...apiLabels.values(),
    'Diffusers','SD.cpp','SAFETENSORS','ONNX','MLX','DFlash2',...(rules.variantBadges || []).map(([label])=>label),
    ...rules.ggufTypes.filter(Boolean)]));
function agentVariant(m,id,ambiguous) {
    const title=displayTitle(m),output=modality(m);
    const name=!title || /^(?:[a-z]:|file:|\/|~\/)|\\|(?:^|\/)\.\.\//i.test(title) ? id:title;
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
        info.capabilities.chat_vision=items.some(vision);
        if (items.some(thinking)) info.capabilities.reasoning=true;
        if (id!==alias && validLimit(text?.maxContext)) info.max_context=text.maxContext;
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
        return item;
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
        const inputs=image ? []:chatInputs(route,body),tools=!image && usesTools(body),reason=!image && usesReasoning(body);
        const supportsInputs=m=>inputs.every(label=>supports(m,label));
        const adaptive=id===alias && route!=='/api/show' && (image || mayWake(route,body));
        if (!adaptive && excludedID!==undefined) return;
        const demand=adaptive && !image ? contextDemand(route,body):null;
        // Native references and token IDs are meaningful only to the original engine.
        if (owner || route==='/v1/responses' && nonempty(body.previous_response_id) ||
            route==='/api/generate' && Array.isArray(body.context) && body.context.length) {
            if (excludedID!==undefined) return;
            const choices=localChoices(state,native).filter(accepts);
            const original=owner ? choices.find(owner):preferred(state,choices);
            if (!original || !supportsInputs(original) && !unreportedInputs(original)) return;
            const limit=state.contextLimit?.(original) ?? original.maxContext;
            if (validLimit(limit) && demand?.needed>limit) return;
            return original;
        }
        const low=adaptive && state.lowMemory?.();
        // Keep an admitted target if it still fits, even after another stream switched models.
        if (queued && !localChoices(state,native).includes(queued)) return;
        const preferredItem=queued ?? (excludedID===undefined ? selected:undefined);
        if (preferredItem && accepts(preferredItem) && supportsInputs(preferredItem) &&
            (!tools || toolModel(preferredItem)) && (!reason || thinking(preferredItem))) {
            if (!adaptive) return preferredItem;
            const limit=state.contextLimit?.(preferredItem) ?? preferredItem.maxContext;
            const fits=!demand || demand.needed<=(validLimit(limit) ? limit:8192);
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
        if (reason && candidates.some(thinking)) candidates=candidates.filter(thinking);
        return preferred(state,candidates);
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

module.exports={alias,ollama,vision,modelInfo,localCatalog,localTarget,matchesSource,mayWake,usesReasoning,Invalid,requireValid};
