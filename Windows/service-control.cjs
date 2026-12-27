'use strict';
const portsAPI=require('./ports.cjs');
const {request}=require('./engine-host.cjs');
const {NoticeError}=require('./lan.cjs');

const serviceStatus=m=>String(m.status?.value ?? m.status ?? m.state ?? '').toLowerCase();
function mistralModels(items) {
    // /v1/models lists a virtual "default" before the real ID, without an alias_of field.
    if (!Array.isArray(items)) return [];
    const models=items.filter(m=>m && !m.alias_of);
    const named=models.filter(m=>m.id!=='default');
    return named.length ? named:models;
}
async function mistralOperation(port,id,signal,operation='status') {
    const result=await request(port,'/v1/models/'+operation,{model_id:id},{signal,timeout:operation==='status'?4000:15000});
    return !result.error && result.model_id===id ? result.status:undefined;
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
    const rows=mistral ? mistralModels(listing.data):listing.data?.filter(row=>row.alias_of!==model);
    const matches=rows?.filter(row=>row.id===model);
    if (matches?.length!==1 || (mistral && rows.length!==1)) {
        return '运行模型已变化 已断开连接';
    }
    if (serviceStatus(matches[0])==='unloaded' || matches[0].is_loaded===false) return;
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
        if (result.error || result.model && result.model!==model || !(result.success===true || result.unloaded===true ||
            ['unloaded','not loaded'].includes(serviceStatus(result)))) throw new NoticeError('未确认引擎卸载模型');
    } catch (error) {
        if (error.statusCode===409) throw new NoticeError('模型正在使用 请稍后停止');
        if (mistral && [401,403,404,405,501].includes(error.statusCode)) {
            return '引擎不允许卸载 已断开连接';
        }
        if (control.engine!=='inferssd' || rows.length!==1 || ![404,405,501].includes(error.statusCode)) throw error;
        // The single-model InferSSD worker has no router unload endpoint.
        if (!await portsAPI.releaseControl(control)) throw new NoticeError('未确认引擎停止');
        return;
    }
    const after=await request(port,'/v1/models',null,options);
    if (!Array.isArray(after.data) || after.data.some(r=>r.id===model && (r.is_loaded===true ||
        ['ready','loaded','running','active','serving'].includes(serviceStatus(r)))))
        throw new NoticeError('未确认引擎卸载模型');
}

module.exports={serviceStatus,mistralModels,mistralOperation,unloadControlled};
