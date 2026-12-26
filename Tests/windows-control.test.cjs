'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {acquireControl,verifyControl,releaseControl}=require('../Windows/ports.cjs');

// All calls supply a simulated system runner. No host process is ever targeted.
const root='C:\\Windows',port=48123;
const reply=(engine='polystrata')=>engine+' 48123 5123 639321012345678901 127.0.0.1\r\n';

test('专用服务均须重新核验进程、启动时间、账户、引擎及唯一监听后才能停止',async()=>{
    for (const engine of ['polystrata','projectmaya','basalt-ada','inferssd','mistralrs']) {
        const calls=[];
        const run=async (exe,args)=>{
            calls.push({exe,args});
            return reply(engine);
        };
        const handle=await acquireControl(port,engine,root,run);
        assert(Object.isFrozen(handle));
        assert.equal(handle.started,'639321012345678901');
        assert.equal(await verifyControl(handle),true);
        assert.equal(await releaseControl({...handle}),false);
        const worker=engine==='inferssd';
        assert.equal(await releaseControl(handle),worker);
        assert.equal(await releaseControl(handle),false);
        assert.equal(await verifyControl(handle),!worker);
        assert.equal(calls.length,3);
        for (const [i,{exe,args}] of calls.entries()) {
            assert.equal(exe,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
            assert.deepEqual(args.slice(0,-1),['-NoProfile','-NonInteractive','-Command']);
            const script=args.at(-1);
            for (const guard of ['$target.Count -ne 1','Where-Object OwningProcess -eq $owner','GetOwnerSid',
                'WindowsIdentity]::GetCurrent().User.Value','$p.SessionId','$null=$p.Handle',
                '$p.StartTime.ToUniversalTime().Ticks',"$engine -ne '"+engine+"'"]) assert(script.includes(guard),guard);
            if (i>0) for (const guard of ['$owner -ne 5123','$started -ne 639321012345678901',"$address -ne '127.0.0.1'"])
                assert(script.includes(guard),guard);
            assert.doesNotMatch(script,/Stop-Process|taskkill|TerminateProcess|ProcessTree|RunAs/i);
            if (!worker || i<2) assert.doesNotMatch(script,/\.Kill\(|CloseMainWindow\(/);
            else {
                const stop=script.indexOf('$p.Kill()');
                assert(stop>0);
                for (const guard of ['ParentProcessId=$owner','Get-NetUDPEndpoint','$live.Count -ne 1',
                    '$_.State -notin','$p.HasExited','$p.CloseMainWindow()']) assert(script.slice(0,stop).includes(guard),guard);
                assert(script.indexOf('$p.WaitForExit(3000)')>stop);
                assert(script.lastIndexOf('Get-NetTCPConnection -State Listen')>stop);
            }
        }
    }
});

test('独占引擎仍有连接时停止失败，允许核对同一进程后重试',async()=>{
    let attempts=0;
    const handle=await acquireControl(port,'inferssd',root,async(_,args)=>{
        if (args.at(-1).includes('$p.Kill()') && ++attempts===1) return '';
        return reply('inferssd');
    });
    assert.equal(await releaseControl(handle),false);
    assert.equal(await verifyControl(handle),true);
    assert.equal(await releaseControl(handle),true);
    assert.equal(await verifyControl(handle),false);
    assert.equal(attempts,2);
});

test('进程替换、端口改绑、系统查询失败或返回多行时不能取得或确认控制权',async()=>{
    for (const bad of [null,'',reply()+reply(),reply('basalt-ada'),reply().replace('48123','48124'),
        reply().replace('5123','4'),reply().replace('127.0.0.1','192.168.0.1')]) {
        assert.equal(await acquireControl(port,'polystrata',root,async()=>bad),undefined);
    }
    for (const bad of ['',null,reply('projectmaya'),reply().replace('5123','5124'),reply().replace('901','902'),
        reply().replace('127.0.0.1','0.0.0.0')]) {
        let count=0;
        const handle=await acquireControl(port,'polystrata',root,async()=>count++===0?reply():bad);
        assert(handle);
        assert.equal(await verifyControl(handle),false);
        assert.equal(await releaseControl(handle),false);
    }
    let triggered=false;
    for (const args of [[port,'strata',root],[port,'inferssd;exit',root],[80,'inferssd',root],[port,'inferssd','\\\\share\\windows']])
        assert.equal(await acquireControl(...args,async()=>{triggered=true;}),undefined);
    assert(!triggered);
    assert.equal(await acquireControl(port,'polystrata',root,async()=>{throw new Error('offline');}),undefined);
});
