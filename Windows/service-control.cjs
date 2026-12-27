'use strict';
const path=require('node:path');
const fsp=require('node:fs/promises');
const {localPath}=require('./discovery.cjs');
const {key}=require('./model-metadata.cjs');
const {mistralModels,localChat,serviceStatus}=require('./service-catalog.cjs');
const portsAPI=require('./ports.cjs');
const {request}=require('./engine-host.cjs');
const {ReplyUsage}=require('./usage.cjs');
const {NoticeError}=require('./lan.cjs');

async function mistralOperation(port,id,signal,operation='status') {
    const result=await request(port,'/v1/models/'+operation,{model_id:id},{signal,timeout:operation==='status'?4000:15000});
    return !ReplyUsage.hasError(result) && result.model_id===id ? serviceStatus(result):undefined;
}

// A missing status is allowed for a single-model server. An invalid or contradictory
// declaration cannot prove that a model is ready or that an unload succeeded.
function serviceActivity(row) {
    const loaded=row.is_loaded,ready=row.is_ready;
    if ([loaded,ready].some(v=>v!=null && typeof v!=='boolean')) return 'invalid';
    let active=false,inactive=false,pending=false;
    for (const field of [row.status,row.state]) {
        if (field==null) continue;
        switch (serviceStatus({status:field})) {
            case 'ready':case 'loaded':case 'running':case 'active':case 'serving':active=true;break;
            case 'unloaded':case 'not loaded':inactive=true;break;
            case 'loading':case 'reloading':case 'starting':case 'initializing':pending=true;break;
            default:return 'invalid';
        }
    }
    if (inactive && (active || loaded===true || ready===true)) return 'invalid';
    if (pending) return 'pending';
    if (inactive || loaded===false && !active && ready!==true) return 'unloaded';
    if (loaded===false || ready===false) return 'pending';
    return active || loaded===true || ready===true ? 'active':'unreported';
}

function requiresUnload(row) {
    const state=serviceActivity(row);
    if (state==='pending') throw new NoticeError('模型正在使用 请稍后停止');
    if (state==='invalid') throw new NoticeError('未确认引擎模型状态');
    return state!=='unloaded';
}
function loadedService(m) {
    return localChat(m) && !m.alias_of && ['active','unreported'].includes(serviceActivity(m));
}
async function mistralControl({port,signal,item},{instance,observed}) {
    const listing=await request(port,'/v1/models',null,{signal,timeout:2000});
    const rows=mistralModels(listing.data);
    if (rows.length!==1 || rows[0].id!==instance || !localPath(instance) ||
        key(path.join(instance,'config.json'))!==key(path.normalize(item.path)))
        throw new NoticeError('运行模型已变化 请刷新模型列表');
    if (observed && !loadedService(rows[0])) throw new NoticeError('模型已停止运行');
    if (serviceStatus(rows[0])!=='loaded' || !(await fsp.stat(item.path).catch(()=>null))?.isFile()) return;
    const handle=await portsAPI.acquireControl(port,'mistralrs');
    if (!handle) return;
    const status=await mistralOperation(port,instance,signal).catch(()=>null);
    if (observed && (status==='unloaded' || status==='reloading')) throw new NoticeError('模型已停止运行');
    if (status==='loaded') return handle;
}

// Ownership and readiness can change between discovery and the switch. A
// catalog de-duplicates display rows, so recheck the unmodified list here.
async function acquireService(track,plan,engine) {
    if (engine==='mistralrs') return mistralControl(track,plan);
    const {port,item,signal,upstreamKey}=track;
    const id=plan.instance || item.name;
    const listing=await request(port,'/v1/models',null,{signal,timeout:2000,upstreamKey});
    const matches=Array.isArray(listing.data) ? listing.data.filter(row=>row?.id===id && !row.alias_of):[];
    if (plan.observed && (matches.length!==1 || !loadedService(matches[0]))) throw new NoticeError('模型已停止运行');
    if (matches.length===1) return portsAPI.acquireControl(port,engine);
}

// Only an explicit stop or manual switch can release a verified external model.
// A changed owner means disconnect, not a retry against the new process.
async function unloadControlled(track) {
    const {control,port,upstreamKey}=track,model=track.instance || track.item.name;
    const options={timeout:4000,upstreamKey};
    if (!await portsAPI.verifyControl(control)) {
        return '服务进程已变化 已断开连接';
    }
    const listing=await request(port,'/v1/models',null,options);
    const mistral=control.engine==='mistralrs';
    const rows=mistral ? mistralModels(listing.data):(Array.isArray(listing.data) ? listing.data.filter(row=>row?.alias_of!==model):[]);
    const matches=rows.filter(row=>row?.id===model && !row.alias_of);
    if (matches.length!==1 || (mistral && rows.length!==1)) {
        return '运行模型已变化 已断开连接';
    }
    if (ReplyUsage.hasError(listing)) throw new NoticeError('未确认引擎模型状态');
    if (!requiresUnload(matches[0])) return;
    try {
        if (mistral) {
            // Only unload the exact verified file. Never terminate an external mistral.rs server.
            if (serviceStatus(matches[0])!=='loaded' ||
                await mistralOperation(port,model,track.signal).catch(()=>null)!=='loaded' ||
                !await portsAPI.verifyControl(control)) {
                return '运行模型已变化 已断开连接';
            }
            if (await mistralOperation(port,model,track.signal,'unload')!=='unloaded' ||
                await mistralOperation(port,model,track.signal)!=='unloaded') throw new NoticeError('未确认引擎卸载模型');
            return;
        }
        // The listener can change owners while /v1/models is in flight.
        if (!await portsAPI.verifyControl(control)) return '服务进程已变化 已断开连接';
        track.signal.throwIfAborted();
        const route=control.engine==='polystrata'?'/v1/unload':'/models/unload';
        const result=await request(port,route,{model},{...options,timeout:15000});
        if (ReplyUsage.hasError(result) || result.model && result.model!==model || !(result.success===true || result.unloaded===true ||
            ['unloaded','not loaded'].includes(serviceStatus(result)))) throw new NoticeError('未确认引擎卸载模型');
    } catch (error) {
        if (error.statusCode===409) throw new NoticeError('模型正在使用 请稍后停止');
        if (mistral && [401,403,404,405,501].includes(error.statusCode)) {
            return '引擎不允许卸载 已断开连接';
        }
        if (control.engine!=='inferssd' || rows.length!==1 || ![404,405,501].includes(error.statusCode)) throw error;
        // An unsupported unload endpoint says nothing about the worker's current model.
        if (!await portsAPI.verifyControl(control)) return '服务进程已变化 已断开连接';
        const fresh=await request(port,'/v1/models',null,{...options,signal:track.signal});
        const only=Array.isArray(fresh.data) ? fresh.data.filter(r=>r?.alias_of!==model):[];
        if (ReplyUsage.hasError(fresh) || only.length!==1 || only[0]?.id!==model || only[0].alias_of!=null)
            throw new NoticeError('模型已变化 已取消停止');
        if (!requiresUnload(only[0])) return;
        if (!await portsAPI.releaseControl(control)) throw new NoticeError('未确认引擎停止');
        return;
    }
    const after=await request(port,'/v1/models',null,options);
    if (ReplyUsage.hasError(after) || !Array.isArray(after.data) || after.data.some(r=>typeof r?.id!=='string' ||
        r.id===model && serviceActivity(r)!=='unloaded'))
        throw new NoticeError('未确认引擎卸载模型');
}

module.exports={serviceStatus,serviceActivity,loadedService,acquireService,unloadControlled};
