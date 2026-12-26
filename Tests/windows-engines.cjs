'use strict';
// node Tests/windows-engines.cjs <directory containing ollama.exe or the macOS ollama binary>
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {Backend}=require('../Windows/backend.cjs');
const ports=require('../Windows/ports.cjs');

test('Windows 后端首开自动识别磁盘 GGUF、Ollama，实际启动并独立记录本机用量',{timeout:120000},async t=>{
    const input=process.argv[2] || process.env.HALO_TEST_ENGINE;
    assert.ok(input,'请指定包含 Ollama 的引擎目录');
    const engine=path.resolve(input);
    const windows=process.platform==='win32';
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 本机 '));
    let app;
    t.after(async()=>{
        await app?.invoke('quit');
        fs.rmSync(home,{recursive:true,force:true});
    });
    const env={HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMPDIR:home,TEMP:home,TMP:home};
    if (windows) env.PATH=[engine,path.join(engine,'lib/ollama')].join(path.delimiter);
    else {
        const runtime=path.join(home,'Engine/Ollama');
        fs.mkdirSync(path.join(runtime,'lib/ollama'),{recursive:true});
        for (const exe of ['ollama','lib/ollama/llama-server'])
            fs.symlinkSync(path.join(engine,exe),path.join(runtime,exe+'.exe'));
    }
    const models=path.join(home,'Models');
    fs.mkdirSync(models);
    execFileSync(windows?'python':'python3',[path.join(__dirname,'tiny.py'),path.join(models,'Tiny.gguf'),path.join(home,'.ollama/models'),'--repeat']);
    // Do not probe the host's API services, index or private model libraries.
    t.mock.method(ports,'listeners',async()=>[]);
    const blank=http.createServer((req,res)=>res.writeHead(404).end());
    blank.listen(0,'127.0.0.1');
    await once(blank,'listening');
    t.after(()=>blank.close());
    const port=blank.address().port;
    // Keep the test engine off the macOS suite's default internal port during handovers.
    const opts={dataDir:path.join(home,'prefs'),resourcesDir:home,home,env,ports:{ollama:port,studio:port,internal:31525}};
    app=new Backend(opts);
    const {models:found,folders}=await app.invoke('initialize');
    await app.invoke('unifiedAccess',true);
    await app.invoke('idleMinutes',5);
    await app.invoke('idleEnabled',true);
    assert.deepEqual(folders,[]);
    assert.deepEqual(found.map(m=>m.backend).sort(),['GGUF','Ollama']);
    const totals=async b=>(await b.usageReport(true)).periods[2].local;
    let fixed,continuedSince;
    for (const m of found) {
        const selected=await app.invoke('select',m.id);
        const state=continuedSince ? selected : await app.invoke('start');
        assert.equal(state.selected.id,m.id);
        if (continuedSince) assert.equal(state.readySince,continuedSince);
        assert.equal(state.phase,'ready',state.error);
        assert(state.unifiedAccess && !state.oneShareEnabled && !state.sharing && !state.oneSharing && !app.lan);
        assert.equal(state.borrowed,false);
        fixed??=state.endpoint;
        assert.equal(state.endpoint,fixed);
        assert.equal((await totals(app)).calls,0);
        const request=model=>fetch(state.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model,messages:[{role:'user',content:'Hello'}],max_tokens:2,stream:false})});
        const reply=await request(m.name);
        assert.equal(reply.status,200);
        assert(!app.s.unifiedAccess && app.s.endpoint===fixed);
        assert(!app.lan,'本机调用不能自动开启网络共享');
        const {usage}=await reply.json(),local=await totals(app);
        assert.equal(local.calls,1);
        assert.equal(local.reported,1);
        assert.ok(local.input>0 && local.output>0);
        assert.equal(local.input+local.cache+local.output,usage.total_tokens);
        const child=app.track.child;
        await app.sleep(app.track);
        assert.equal(app.s.sleeping,true);
        assert(child.exitCode!==null || child.signalCode!==null);
        assert.deepEqual((await (await fetch(fixed+'/v1/models')).json()).data.map(item=>item.id),
            [m.name,...found.filter(item=>item.id!==m.id).map(item=>item.name),'Glimmer One']);
        assert(app.s.sleeping && !app.s.unifiedAccess);
        const stream=await fetch(state.endpoint+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({model:'Glimmer One',messages:[{role:'user',content:'Time'}],max_tokens:64,
                stream:true,stream_options:{include_usage:true}})});
        assert.equal(stream.status,200);
        assert.equal(app.s.sleeping,false);
        assert(app.s.unifiedAccess && app.s.endpoint===fixed && !app.lan);
        assert.notEqual(app.track.child,child);
        const events=(await stream.text()).split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(5)));
        const {timings}=events.find(e=>e.timings);
        const count=events.findLast(e=>e.usage).usage.completion_tokens;
        assert.ok(timings.predicted_ms>0 && count>1);
        const combined=await totals(app);
        assert.equal(combined.calls,2);
        assert.equal(combined.timedTokens-local.timedTokens,count);
        assert.ok(Math.abs(combined.seconds-local.seconds-timings.predicted_ms/1000)<1e-8);
        continuedSince=app.s.readySince;
        assert(continuedSince>0);
    }
    const stopped=await app.invoke('stop');
    assert.equal(stopped.phase,'off');
    assert.equal(stopped.readySince,null);
    await app.invoke('quit');
    app=new Backend(opts);
    await app.invoke('initialize');
    for (const m of found) {
        await app.invoke('select',m.id);
        assert.equal((await totals(app)).calls,2);
    }
});
