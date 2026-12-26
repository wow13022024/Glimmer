'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const test=require('node:test');
const {UsageBook,responseCounts,ReplyUsage}=require('../Windows/usage.cjs');

function profile(t) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-counters-'));
    const books=[];
    const open=()=>{
        const book=new UsageBook(dir,dir,{},()=>{});
        books.push(book);
        return book;
    };
    t.after(()=>{
        for (const book of books) book.close();
        fs.rmSync(dir,{recursive:true,force:true});
    });
    return {dir,open};
}

test('旧 JSON 保持只读，新用量按日期、身份与来源增量保存，重开不重复累计',t=>{
    const {dir,open}=profile(t);
    const item={name:'C:\\private\\sample.gguf',id:'private-model-id'};
    const other={name:item.name,id:'another-id'};
    const values=responseCounts({usage:{prompt_tokens:15,completion_tokens:5}});
    const old=path.join(dir,'usage.json');
    const baseline=JSON.stringify([{day:'2026-01-01',source:'chat',model:item.name,values}]);
    fs.writeFileSync(old,baseline);
    const first=open();
    const when=new Date(2026,0,1);
    assert(!fs.existsSync(first.file));
    first.record(item,'chat',values,when);
    first.record(item,'chat',values,when);
    first.record(item,'lan',values,when);
    first.record(other,'chat',null,when);
    first.record(item,'chat',null,new Date(2026,0,2));
    first.close();
    const db=new DatabaseSync(first.file,{readOnly:true});
    try {
        assert.equal(db.prepare('SELECT count(*) n FROM daily').get().n,4);
        assert(!JSON.stringify(db.prepare('SELECT * FROM daily').all()).includes('private'));
    } finally {db.close();}
    const second=open();
    assert.equal(second.snapshot(item,true,null).periods[2].total.calls,5);
    assert.equal(second.snapshot(item,false,null).periods[2].total.calls,4);
    assert.equal(second.snapshot(other,false,null).periods[2].total.calls,1);
    second.record(item,'chat',values,when);
    second.close();
    const {total,local,lan}=open().snapshot(item,true,null).periods[2];
    assert.deepEqual([total.calls,total.reported,total.input,local.calls,lan.calls],[6,5,75,5,1]);
    assert.equal(fs.readFileSync(old,'utf8'),baseline);
});

test('本机用量被锁时保留不同来源的待保存计数，下次写入或退出时重试',t=>{
    const {open}=profile(t);
    const b=open(),item={name:'local',id:'a'};
    b.record(item,'chat',null);
    const locker=new DatabaseSync(b.file);
    try {
        locker.exec('BEGIN IMMEDIATE');
        b.record(item,'chat',null);
        b.record(item,'lan',null);
        assert(b.snapshot(item,true,null).failed);
        locker.exec('ROLLBACK');
        b.record(item,'chat',null);
        assert(!b.snapshot(item,true,null).failed);
        locker.exec('BEGIN IMMEDIATE');
        b.record(item,'lan',null);
        assert(b.snapshot(item,true,null).failed);
        locker.exec('ROLLBACK');
    } finally {locker.close();}
    b.close();
    const {total,local,lan}=open().snapshot(item,true,null).periods[2];
    assert.deepEqual([total.calls,local.calls,lan.calls],[5,3,2]);
});

test('旧记录损坏时保留原文件并单独保存新用量，不覆盖损坏的增量库',t=>{
    const {dir,open}=profile(t);
    const item={name:'local',id:'a'};
    const legacy=path.join(dir,'usage.json');
    fs.writeFileSync(legacy,'broken');
    const b=open();
    b.record(item,'chat',null);
    assert(b.snapshot(item,true,null).failed);
    b.close();
    assert.equal(fs.readFileSync(legacy,'utf8'),'broken');
    const restored=open();
    assert.equal(restored.snapshot(item,true,null).periods[2].total.calls,1);
    restored.close();
    fs.rmSync(legacy);
    fs.writeFileSync(b.file,'corrupt');
    const damaged=open();
    damaged.record(item,'chat',null);
    assert(damaged.snapshot(item,true,null).failed);
    damaged.close();
    assert.equal(fs.readFileSync(b.file,'utf8'),'corrupt');
});

test('逐条隔离损坏的历史与 SQLite 计数，同日同模型新用量仍能独立保存且不覆盖原数据',t=>{
    const {dir,open}=profile(t),item={name:'local',id:'a'},other={name:'another',id:'b'};
    const when=new Date(2026,0,2),day='2026-01-02';
    const values=responseCounts({usage:{prompt_tokens:5,completion_tokens:2}});
    const legacy=path.join(dir,'usage.json');
    const good={day,model:item.name,source:'chat',values};
    const text=JSON.stringify([null,good,{...good,values:{}},
        ...[{input:0.5},{reported:2},{timedTokens:3},{output:-1}].map(bad=>({...good,values:{...values,...bad}}))]);
    fs.writeFileSync(legacy,text);
    const seed=open();
    seed.record(item,'chat',values,when);
    seed.record(item,'lan',values,when);
    seed.record(other,'chat',values,when);
    seed.close();
    const db=new DatabaseSync(seed.file);
    const id=require('node:crypto').createHash('sha256').update(item.id).digest('base64');
    try {db.prepare("UPDATE daily SET totals='broken' WHERE modelID=? AND source='chat'").run(id);}
    finally {db.close();}
    for (let n=0;n<3;n++) {
        const book=open();
        const report=book.snapshot(item,true,null);
        assert(report.failed);
        assert.equal(report.periods[2].local.calls,1+n);
        assert.equal(report.periods[2].lan.calls,1+n);
        assert.equal(book.snapshot(other,true,null).periods[2].total.calls,1+n);
        book.record(item,'chat',values,when);
        book.record(item,'lan',values,when);
        book.record(other,'chat',values,when);
        book.close();
    }
    assert.equal(fs.readFileSync(legacy,'utf8'),text);
    const raw=new DatabaseSync(seed.file,{readOnly:true});
    try {assert.equal(raw.prepare("SELECT totals FROM daily WHERE modelID=? AND source='chat'").get(id).totals,'broken');}
    finally {raw.close();}
});

test('启动时数据库暂不可读，恢复后将未写入的同日计数与存量合并一次',t=>{
    const {open}=profile(t),item={name:'local',id:'a'};
    const seed=open();
    seed.record(item,'chat',null);
    seed.close();
    const locker=new DatabaseSync(seed.file);
    let restored;
    try {
        locker.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
        restored=open();
        restored.record(item,'chat',null);
        assert(restored.snapshot(item,true,null).failed);
        locker.exec('ROLLBACK');
    } finally {locker.close();}
    restored.record(item,'chat',null);
    assert(!restored.snapshot(item,true,null).failed);
    restored.close();
    assert.equal(open().snapshot(item,true,null).periods[2].total.calls,3);
});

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

test('Ollama 用量和计时分帧时保留速度，Responses 嵌套元数据不应遮住有效增量',()=>{
    const counts={prompt_eval_count:12,eval_count:7},timing={eval_duration:350000000};
    for (const frames of [[counts,timing],[timing,counts],[timing,{timings:{}},counts]]) {
        const meter=new ReplyUsage();
        for (const frame of frames) meter.update(frame);
        assert.equal(meter.result().seconds,0.35);
        assert.equal(meter.result().timedTokens,7);
    }
    const meter=new ReplyUsage();
    for (const now of [10,210])
        meter.update({type:'response.output_text.delta',delta:'a',response:{status:'in_progress'}},now);
    meter.update({type:'response.completed',response:{usage:{input_tokens:2,output_tokens:5}}},400);
    assert.equal(meter.result().timedTokens,4);
    assert.equal(meter.result().seconds,0.2);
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
    const {open}=profile(t);
    const item={name:'local',id:'a'};
    const book=open();
    book.record(item,'chat',sample);
    book.close();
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

test('仅用总量和输出都吻合的计时帧补齐缓存，不覆盖明确的零命中或已匹配的速度',()=>{
    const usage={prompt_tokens:30,completion_tokens:15};
    const timings={prompt_n:14,cache_n:16,predicted_n:15,predicted_ms:250};
    const expected={calls:1,reported:1,input:14,cache:16,output:15,timedTokens:15,seconds:0.25};
    assert.deepEqual(responseCounts({usage,timings}),expected);
    const stale={timings:{predicted_n:2,predicted_ms:25}};
    const result=frames=>{
        const meter=new ReplyUsage();
        for (const frame of frames) meter.update(frame);
        return meter.result();
    };
    for (const frames of [[{timings},{usage}],[{usage},{timings}],[{usage},{timings},{usage},stale]])
        assert.deepEqual(result(frames),expected);
    for (const extra of [{prompt_tokens:31},{completion_tokens:16},{prompt_tokens_details:{cached_tokens:0}}]) {
        const totals={usage:{...usage,...extra}};
        assert.equal(result([totals,{timings}]).cache,0);
        assert.equal(result([{timings},totals]).cache,0);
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
