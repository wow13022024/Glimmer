'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPairSync,sign,createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {Backend}=require('../Windows/backend.cjs');
const {Updater,releaseInfo}=require('../Windows/updater.cjs');

const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const key=Buffer.from(publicKey.export({format:'jwk'}).x,'base64url').toString('base64');
const installed={version:'1.0.6',build:'6'}, bytes=Buffer.from('mock installer, never executed');
const root='https://github.com/wow13022024/Glimmer/releases/';
const feed=root+'latest/download/glimmer-windows.json';
const exe=root+'download/v1.0.7/Glimmer-v1.0.7-Windows-x64.exe';
const metadata={version:'1.0.7',build:7,notes:'• 更新测试\n• <显示纯文本>',size:bytes.length,
    sha256:createHash('sha256').update(bytes).digest('hex')};
function signed(patch) {
    const payload=Buffer.from(JSON.stringify({...metadata,...patch}));
    return JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,privateKey).toString('base64')});
}
function fixture(t) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 更新 ')),calls=[],events=[],runs=[];
    const backend=new Backend({dataDir:dir,home:dir,env:{}});
    const updater=new Updater({backend,dir:path.join(dir,'Updates'),installed,key,
        notify:data=>events.push(data),confirm:async()=>true,quit:()=>runs.push('quit'),
        run:file=>runs.push(fs.readFileSync(file)),fetch:async(url,options)=>{
            calls.push(url);
            assert.equal(options.redirect,'manual');
            assert.equal(options.credentials,'omit');
            if (url===feed) return new Response(signed());
            if (url===exe) return Response.redirect('https://release-assets.githubusercontent.com/fake',302);
            assert.equal(url,'https://release-assets.githubusercontent.com/fake');
            return new Response(bytes);
        }});
    t.after(async()=>{
        updater.close();
        await backend.invoke('quit');
        fs.rmSync(dir,{force:true,recursive:true});
    });
    return {updater,backend,calls,events,runs,dir};
}

test('签名覆盖原始内容，版本与构建号均须递增，下载地址只能按版本派生',()=>{
    const parse=raw=>releaseInfo(raw,key,installed);
    assert.equal(parse(signed({url:'https://example.org/payload'})).url,exe);
    for (const version of ['1.0.5','1.0.6','0.99.99']) assert.equal(parse(signed({version})),null);
    assert.equal(parse(signed({version:'1.0.10'})).version,'1.0.10');
    assert.equal(parse(signed({build:6})),null);
    const tampered=JSON.parse(signed());
    tampered.payload=JSON.parse(signed({version:'9.0.0'})).payload;
    assert.throws(()=>parse(JSON.stringify(tampered)));
    assert.throws(()=>releaseInfo(signed(),Buffer.alloc(32).toString('base64'),installed));
    for (const patch of [{version:'1.0.7-beta'},{version:'1.0.7/../8'},{build:7.5},{sha256:'ab'},{size:0},
        {size:1024**3+1},{notes:42}]) assert.throws(()=>parse(signed(patch)));
});

test('自动检查默认开启，关闭后重启保留，仍可手动检查且每次仅启动一次',async t=>{
    const {updater,backend,calls,events,runs,dir}=fixture(t);
    assert.equal((await backend.invoke('state')).autoCheckUpdates,true);
    assert.equal((await backend.invoke('autoCheckUpdates','false')).autoCheckUpdates,true);
    await backend.invoke('autoCheckUpdates',false);
    await updater.start();
    await updater.check(true);
    assert.equal(updater.timer,undefined);
    assert.deepEqual(calls,[]);
    await Promise.all([updater.check(),updater.check()]);
    assert.deepEqual(events.map(x=>x.phase),['checking','available']);
    assert.deepEqual(events.at(-1),{phase:'available',version:metadata.version,automatic:false});
    const next=new Backend({home:dir,dataDir:dir,env:{}});
    assert.equal(next.s.autoCheckUpdates,false);
    await next.invoke('quit');
    await Promise.all([updater.install(),updater.install()]);
    assert.deepEqual(runs,[bytes,'quit']);
    assert.equal(calls.length,3);
    assert.equal(events.at(-1).phase,'installing');
    assert.ok(events.find(x=>x.progress===1));
});

test('启动后延迟检查，稍后提醒需等 12 小时，关闭后取消，提示不重复弹出',async t=>{
    const {updater,backend,calls,events}=fixture(t);
    const now=Date.now(),hour=3600000;
    t.mock.timers.enable({apis:['Date','setTimeout'],now});
    await updater.start();
    t.mock.timers.tick(3999);
    assert.deepEqual(calls,[]);
    t.mock.timers.tick(1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,[feed]);
    assert.equal(events[0].automatic,true);
    updater.dismiss();
    t.mock.timers.tick(12*hour-1);
    assert.deepEqual(calls,[feed]);
    t.mock.timers.tick(1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,[feed,feed]);
    updater.dismiss();
    await backend.invoke('autoCheckUpdates',false);
    updater.schedule();
    t.mock.timers.tick(13*hour);
    assert.deepEqual(calls,[feed,feed]);
    updater.fetch=async()=>new Response(signed({version:'1.0.6',build:6}));
    await updater.check();
    const n=events.length;
    updater.replay();
    assert.equal(events.length,n);
    assert.equal(events.at(-1).phase,'current');
});

test('拒绝第三方、明文、跨端口和带凭据的跳转，阻止无限重定向和超长清单',async t=>{
    const {updater,events,runs}=fixture(t);
    for (const url of ['http://github.com/wow13022024/Glimmer/releases/','https://github.com:8443/wow13022024/Glimmer/releases/',
        'https://github.com/other/repo/releases/','https://release-assets.githubusercontent.com.example.org/x',
        'https://x@objects.githubusercontent.com/y',feed]) {
        let count=0;
        updater.fetch=async()=>{count++;return Response.redirect(url,302);};
        await updater.check();
        assert.equal(count,url===feed?6:1);
        assert.equal(events.at(-1).phase,'error');
    }
    updater.fetch=async()=>new Response(Buffer.alloc(129*1024));
    await updater.check();
    assert.equal(events.at(-1).phase,'error');
    await updater.install();
    assert.deepEqual(runs,[]);
});

test('下载校验、确认前后篡改、拒绝安装和安装进程启动失败均保留当前进程',async t=>{
    const {updater,events,runs}=fixture(t);
    const fetch=updater.fetch;
    for (const body of [Buffer.alloc(bytes.length),bytes.subarray(1),Buffer.concat([bytes,bytes])]) {
        await updater.check();
        updater.fetch=async()=>new Response(body);
        await updater.install();
        updater.fetch=fetch;
        assert.equal(events.at(-1).phase,'error');
        assert.match(events.at(-1).message,/校验/);
    }
    await updater.check();
    updater.confirm=async()=>false;
    await updater.install();
    assert.equal(events.at(-1).phase,'idle');
    await updater.check();
    updater.confirm=async()=>{
        fs.writeFileSync(path.join(updater.dir,fs.readdirSync(updater.dir)[0]),'changed');
        return true;
    };
    await updater.install();
    assert.match(events.at(-1).message,/校验/);
    updater.confirm=async()=>true;
    updater.run=()=>{throw new Error('launch failed');};
    await updater.check();
    await updater.install();
    assert.equal(events.at(-1).phase,'error');
    assert.deepEqual(fs.readdirSync(updater.dir),[]);
    assert.deepEqual(runs,[]);
});

test('下载中取消、稍后提醒和主进程退出都不会启动安装程序',async t=>{
    const {updater,events,runs}=fixture(t);
    await updater.check(true);
    updater.dismiss();
    await updater.install();
    assert.deepEqual(runs,[]);
    const fetch=updater.fetch;
    for (const action of ['dismiss','close']) {
        updater.fetch=fetch;
        await updater.check();
        const gate=Promise.withResolvers();
        updater.fetch=async(url,{signal})=>{
            gate.resolve();
            return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
        };
        const job=updater.install();
        await gate.promise;
        updater[action]();
        await job;
        assert.deepEqual(runs,[]);
        assert.deepEqual(fs.readdirSync(updater.dir),[]);
        if (action==='dismiss') assert.equal(events.at(-1).phase,'idle');
    }
});

test('点击更新后空闲时直接安装，模型、草稿、跨模型会话或未知草稿状态需二次确认',async t=>{
    const {updater,backend,runs}=fixture(t);
    let prompts=0;
    updater.confirm=async()=>{prompts++;return false;};
    const attempt=async draft=>{await updater.check();await updater.install(draft);};
    await attempt(undefined);
    await attempt(true);
    backend.chatDraft=true;
    await attempt(false);
    backend.chatDraft=false;
    backend.s.phase='ready';
    await attempt(false);
    backend.s.phase='off';
    backend.s.turns=[{role:'user',content:'temporary'}];
    await attempt(false);
    backend.histories.set('other',backend.s.turns);
    backend.s.turns=[];
    await attempt(false);
    assert.equal(prompts,6);
    assert.deepEqual(runs,[]);
    backend.histories.clear();
    await attempt(false);
    assert.equal(prompts,6);
    assert.deepEqual(runs,[bytes,'quit']);
});

test('加载、共享请求、本机请求及内置生成期间不打断服务，确认后再次核对繁忙状态',{timeout:3500},async t=>{
    const {updater,backend,runs}=fixture(t);
    backend.s.phase='loading';
    assert.equal(backend.updateBusy(),true);
    backend.s.phase='ready';
    backend.s.generating=true;
    assert.equal(backend.updateBusy(),true);
    backend.s.generating=false;
    backend.lan={jobs:new Set(['remote'])};
    assert.equal(backend.updateBusy(),true);
    const first=Promise.withResolvers(),second=Promise.withResolvers();
    let approved=false;
    updater.notify=data=>{if (data.message?.includes('等待')) (approved?second:first).resolve();};
    updater.confirm=async()=>{
        approved=true;
        backend.track={closeLocal:{busy:()=>true}};
        return true;
    };
    await updater.check();
    const job=updater.install();
    await first.promise;
    assert.equal(approved,false);
    backend.lan=null;
    await second.promise;
    assert.deepEqual(runs,[]);
    backend.track=null;
    await job;
    assert.deepEqual(runs,[bytes,'quit']);
});
