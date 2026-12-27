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
// These are chat inputs, not requests to start a media generator.
function chatInputs(route,body) {
    const nonempty=v=>typeof v==='string' && /\S/u.test(v);
    const references=v=>Array.isArray(v) && v.some(nonempty);
    if (route==='/api/generate') return references(body.images) ? ['视觉']:[];
    if (route==='/api/chat') return Array.isArray(body.messages) && body.messages.some(m=>references(m?.images)) ? ['视觉']:[];
    const parts=route==='/v1/responses' ? body.input:route==='/v1/chat/completions' ? body.messages:null;
    if (!Array.isArray(parts)) return [];
    const required=new Set();
    const url=v=>nonempty(v?.url ?? v);
    function inspect(p) {
        switch (p?.type) {
            case 'input_image': case 'image_url':
                if (url(p.image_url) || nonempty(p.file_id)) required.add('视觉');
                break;
            case 'input_audio': case 'audio_url':
                if (nonempty(p.input_audio?.data) || url(p.audio_url) || nonempty(p.file_id)) required.add('音频');
                break;
            case 'input_video': case 'video_url':
                if (url(p.video_url) || nonempty(p.file_id)) required.add('视频');
                break;
        }
    }
    for (const item of parts) {
        inspect(item);
        if (Array.isArray(item?.content)) item.content.forEach(inspect);
        if (route==='/v1/responses' && toolOutput(item?.type) && Array.isArray(item.output)) item.output.forEach(inspect);
    }
    return [...required];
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
    return images.aliasTarget(models,id);
}
function localTarget(state,route,body) {
    const {selected,one,instance,ready}=state;
    const native=route.startsWith('/api/'),image=images.routes.includes(route);
    const video=route===images.videoRoute;
    const compatible=m=>(!native || ollama(m)) && image===images.enabled(m) && video===images.video(m);
    const id=Object.hasOwn(body,'model') ? body.model:body.name;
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
        // The current selection already resolves duplicate names and has first priority.
        if (selected && accepts(selected) && supportsInputs(selected) &&
            (!tools || toolModel(selected)) && (!reason || thinking(selected))) return selected;
        let candidates=localChoices(state,native).filter(accepts);
        if (inputs.length) {
            const known=candidates.filter(supportsInputs);
            // A service with no input declarations is a last resort. Partial support is insufficient.
            candidates=known.length ? known:candidates.filter(unreportedInputs);
        }
        // Keep input and tool constraints ahead of an optional reasoning preference.
        if (tools && candidates.some(toolModel)) candidates=candidates.filter(toolModel);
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

module.exports={alias,ollama,vision,modelInfo,localCatalog,localTarget,Invalid,requireValid};
