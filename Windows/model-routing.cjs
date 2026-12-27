'use strict';

const images=require('./images.cjs');
const {OL,LIVE}=require('./model-metadata.cjs');

class Invalid extends Error {}
function requireValid(ok) {if (!ok) throw new Invalid();}

// Only a verified One listener can route across the catalog. Single-model
// sharing stays pinned to its selected engine.
const alias='Glimmer One';
const ollama=item=>item?.backend===OL || item?.backend===LIVE;
function localChoices({selected,models}) {
    if (!selected) return [];
    const unique=new Map();
    // The API route disambiguates same-named text, image and video models.
    const key=m=>(images.video(m) ? 'video:':images.enabled(m) ? 'image:':'text:')+m.name;
    for (const m of models) {
        const id=key(m);
        unique.set(id,unique.has(id) ? null:m);
    }
    // An already selected entry disambiguates duplicate file/service IDs.
    unique.delete(key(selected));
    return [selected,...Array.from(unique.values()).filter(m=>m && m.name!==alias)];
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
const vision=m=>!images.enabled(m) && m.capabilities?.includes('视觉');
const toolModel=m=>!images.enabled(m) && m.capabilities?.includes('工具')===true;
function usesTools(body) {
    if (body.tool_choice==='none' || (body.tool_choice===undefined && body.function_call==='none')) return false;
    if (Array.isArray(body.tools) && body.tools.length || Array.isArray(body.functions) && body.functions.length) return true;
    // A follow-up can contain just the result of the previous tool call.
    const history=body.messages ?? body.input;
    return Array.isArray(history) && history.some(m=>m?.role==='tool' || m?.role==='function' ||
        m?.type==='function_call_output' || m?.type==='function_call' ||
        (m?.role==='assistant' && (m.function_call?.name || Array.isArray(m.tool_calls) && m.tool_calls.length)));
}
function usesReasoning(body) {
    const effort=body.reasoning_effort ?? body.reasoning?.effort ?? body.think ??
        body.enable_thinking ?? body.chat_template_kwargs?.enable_thinking;
    return effort===true || ['minimal','low','medium','high','xhigh'].includes(effort);
}
function visualInput(route,body) {
    const nonempty=v=>typeof v==='string' && !!v.trim();
    const references=v=>Array.isArray(v) && v.some(nonempty);
    if (route==='/api/generate') return references(body.images);
    if (route==='/api/chat') return Array.isArray(body.messages) && body.messages.some(m=>references(m?.images));
    const parts=route==='/v1/responses' ? body.input:route==='/v1/chat/completions' ? body.messages:null;
    const picture=p=>['input_image','image_url'].includes(p?.type) &&
        (nonempty(p.image_url?.url ?? p.image_url) || nonempty(p.file_id));
    return Array.isArray(parts) && parts.some(m=>picture(m) || Array.isArray(m?.content) && m.content.some(picture));
}
function modelInfo(id,choices,chat,remote=false) {
    const video=choices.some(images.video);
    const pictures=choices.filter(m=>images.enabled(m) && m.imageMode && !images.video(m));
    const image_edit=pictures.length>0,image_generation=pictures.some(m=>m.imageMode!=='edit');
    const tools=choices.some(toolModel);
    const input=['text'],output=chat ? ['text']:[];
    if (video || image_edit || !remote && choices.some(vision)) input.push('image');
    if (image_edit) output.push('image');
    if (video) output.push('video');
    const architecture={input_modalities:input,output_modalities:output};
    return {id,object:'model',created:0,owned_by:remote ? 'local':'glimmer',...architecture,
        architecture,supported_parameters:tools ? ['tools']:[],capabilities:{input,output,tools,image_generation,image_edit,
            ...(video && {video_generation:true})}};
}
function localCatalog(state,native=false,requested) {
    const choices=localChoices(state).filter(m=>!native || ollama(m));
    if (!choices.length) return [];
    const row=(id,items)=>native ? {name:id,model:id}:modelInfo(id,items,items.some(m=>!images.enabled(m)));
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
    const compatible=m=>image===images.enabled(m) && video===images.video(m);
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
            if (!image) return !native || ollama(m);
            if (video) return body.size===undefined || !m.videoSizes || m.videoSizes.includes(body.size);
            if (route===images.routes[0]) return m.imageMode!=='edit';
            return (body.strength===undefined || m.imageMode==='strength') &&
                (!Array.isArray(body.images) || body.images.length<=m.imageLimit);
        };
        const visual=!image && visualInput(route,body),tools=!image && usesTools(body),reason=!image && usesReasoning(body);
        const thinking=m=>m.capabilities?.includes('思考');
        // The current selection already resolves duplicate names and has first priority.
        if (selected && accepts(selected) && (!visual || vision(selected)) &&
            (!tools || toolModel(selected)) && (!reason || thinking(selected))) return selected;
        let candidates=localChoices(state).filter(accepts);
        if (visual) {
            const known=candidates.filter(vision);
            // A local service may omit input modalities. Only try it when no known vision model exists.
            candidates=known.length ? known:candidates.filter(m=>!m.capabilities?.includes('文本'));
        }
        // Keep vision and tool constraints ahead of an optional reasoning preference.
        if (tools && candidates.some(toolModel)) candidates=candidates.filter(toolModel);
        if (reason && candidates.some(thinking)) candidates=candidates.filter(thinking);
        return preferred(state,candidates);
    }
    if (id===undefined) {
        if (one) return;
        if (!ready) throw new Invalid();
        return selected;
    }
    if (body.model===undefined && route!=='/api/show' && (!ready || id!==selected?.name)) throw new Invalid();
    if (typeof id!=='string' || !id) return;
    if (id===selected?.name && compatible(selected)) return selected;
    const choices=localChoices(state).filter(compatible);
    const direct=choices.find(m=>m.name===id);
    if (direct) return direct;
    if (state.models.some(m=>m.name===id && compatible(m))) return;
    if (image) {
        const target=images.aliasTarget(state.models.filter(compatible),id);
        return choices.includes(target) ? target:undefined;
    }
    if (ready && id===instance && selected?.backend!=='mistral.rs') return selected;
    const matches=choices.filter(m=>ollama(m) && (id+':latest'===m.name || m.name+':latest'===id));
    if (matches.length===1) return matches[0];
}

module.exports={alias,ollama,vision,modelInfo,localCatalog,localTarget,Invalid,requireValid};
