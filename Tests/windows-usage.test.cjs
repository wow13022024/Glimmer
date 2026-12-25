'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const test=require('node:test');
const {UsageBook,responseCounts,ReplyUsage}=require('../Windows/usage.cjs');

test('分帧接收速度与用量，保留准确计时及缓存命中，不能混用不同输出量',()=>{
    const usage={prompt_tokens:30,completion_tokens:15,prompt_tokens_details:{cached_tokens:18}};
    const timing={timings:{predicted_n:15,predicted_ms:250,prompt_n:14,cache_n:16}};
    for (const events of [[timing,{usage}],[{usage},timing],[{timings:{predicted_n:15,predicted_per_second:60}},{usage}],
        [{timings:{predicted_ms:250}},{usage}],[{usage},{stats:{tokens_per_second:60}}]]) {
        const meter=new ReplyUsage();
        for (const event of events) meter.update(event);
        assert.deepEqual(meter.result(),{calls:1,reported:1,input:12,cache:18,output:15,timedTokens:15,seconds:0.25});
    }
    const meter=new ReplyUsage();
    meter.update(timing);
    meter.update({usage:{...usage,completion_tokens:16}});
    assert.equal(meter.result().seconds,0);
    assert.equal(responseCounts({...timing,usage:{...usage,completion_tokens:16}}).seconds,0);
    assert.equal(responseCounts({usage,timings:{predicted_ms:true}}).seconds,0);
    assert.equal(responseCounts({timings:{prompt_n:7,predicted_n:1,predicted_ms:0.001,predicted_per_second:0}}).seconds,0);
});

test('仅多段实际输出可估算生成速度，排除排队、首字等待和尾帧延迟，重启后保留估算标记',t=>{
    const usage={prompt_tokens:30,completion_tokens:11};
    const first={choices:[{delta:{reasoning_content:'thinking'}}]};
    const last={choices:[{delta:{content:'done'}}]};
    const meter=new ReplyUsage();
    meter.update({choices:[{delta:{role:'assistant'}}]},0);
    meter.update(first,2000);
    meter.update(last,2250);
    meter.update({choices:[],usage},5500);
    const sample=meter.result();
    assert.deepEqual([sample.timedTokens,sample.seconds,sample.estimated],[10,0.25,true]);
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-stream-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const open=()=>new UsageBook(dir,dir,{},()=>{});
    const item={name:'local',id:'a'};
    open().record(item,'chat',sample);
    const report=open().snapshot(item,true,null).periods[2];
    assert.equal(report.estimated,true);
    assert.equal(report.total.timedTokens/report.total.seconds,40);
    for (const events of [[first],[first,last],[]]) {
        const buffered=new ReplyUsage();
        for (const event of events) buffered.update(event,2000);
        buffered.update({usage},5000);
        assert.equal(buffered.result().seconds,0);
    }
    meter.update({usage,stats:{tokens_per_second:44}});
    assert.equal(meter.result().seconds,0.25);
    assert(!meter.result().estimated);
});

test('llama.cpp 只有 timings 时分开统计新输入与缓存，优先采用完整 usage',()=>{
    const timings={prompt_n:1,cache_n:6,predicted_n:2,predicted_ms:250};
    assert.deepEqual(responseCounts({timings}),{calls:1,reported:1,input:1,output:2,cache:6,timedTokens:2,seconds:0.25});
    const explicit=responseCounts({timings,usage:{prompt_tokens:10,completion_tokens:3,prompt_tokens_details:{cached_tokens:2}}});
    assert.deepEqual([explicit.input,explicit.output,explicit.cache],[8,3,2]);
    for (const bad of [{prompt_n:true},{predicted_n:-2},{prompt_n:undefined},{cache_n:9.5}]) {
        assert.equal(responseCounts({timings:{...timings,...bad}}),null);
    }
});

test('历史统计逐条跳过损坏的消息并保留同日有效用量',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-usage-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const book=new UsageBook(dir,dir,{OPENCODE_DB:path.join(dir,'test.db')},()=>{});
    book.legacyBefore=1767441600000;
    const db=new DatabaseSync(book.db);
    try {
        db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
        const insert=db.prepare("INSERT INTO session_message VALUES ('assistant',?,?)");
        const add=(tokens,time=book.legacyBefore-1)=>insert.run(time,JSON.stringify({
            model:{id:'local',providerID:'ollama'},tokens,time:{firstToken:100,streamed:300.25}
        }));
        add({input:10,output:3,cache:{read:4}});
        add({input:2,output:1});
        add({input:20,output:30},book.legacyBefore);
        add({input:-1,output:3});
        add({input:3,output:-1});
        for (const read of [-1,2147483648,'4',true]) add({input:1,output:1,cache:{read}});
        insert.run(book.legacyBefore-1,'{broken');
    } finally {db.close();}
    const result=await book.readExternal('local','auto');
    assert.ok(!result.unavailable);
    assert.deepEqual(result.rows.map(r=>r.values),
        [{calls:2,reported:2,input:12,output:4,cache:4,timedTokens:2,seconds:0.20025}]);
});
