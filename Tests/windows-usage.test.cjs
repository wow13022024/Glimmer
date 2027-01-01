'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const test=require('node:test');
const {UsageBook,responseCounts,ReplyUsage}=require('../Windows/usage.cjs');
test('兼容引擎返回 error:false 时仍处理正文，不覆盖明确的失败状态',()=>{
    const {success,failure}=require('./reply-events.json');
    for (const row of success) assert.equal(ReplyUsage.failed(row),false);
    for (const row of failure) assert.equal(ReplyUsage.failed(row),true);
});

test('多模态明细补齐缺失方向，避免重复统计、覆盖原生总数或将缓存当作一种输入',()=>{
    for (const [name,frames,expected] of require('./media-usage.json')) {
        const meter=new ReplyUsage();
        for (const frame of frames) meter.update(frame);
        assert.deepEqual(meter.result(),responseCounts({usage:expected}),name);
    }
});

function profile(t) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-counters-'));
    const books=[];
    const open=options=>{
        const book=new UsageBook(dir,dir,{},()=>{},options);
        books.push(book);
        return book;
    };
    t.after(async()=>{
        for (const book of books) await book.close();
        fs.rmSync(dir,{recursive:true,force:true});
    });
    return {dir,open};
}

test('多模态输出明细与耗时或速度可以分帧到达，修正输出后不复用旧耗时',()=>{
    const audio={output_tokens_details:{audio_tokens:40}};
    for (const time of [{total_completion_time_sec:2},{avg_compl_tok_per_sec:20}]) {
        for (const frames of [[audio,time],[time,audio],[{...audio,...time}]]) {
            const meter=new ReplyUsage();
            for (const usage of frames) meter.update({usage});
            assert.deepEqual([meter.result().timedTokens,meter.result().seconds],[40,2]);
            meter.update({usage:{output_tokens_details:{audio_tokens:60}}});
            assert.deepEqual([meter.result().output,meter.result().seconds],[60,0]);
            meter.update({usage:{output_tokens:70}});
            assert.deepEqual([meter.result().output,meter.result().seconds],[70,0]);
        }
    }
});

test('mistral.rs 只按输出耗时或输出速度计量，不混入提示处理时间',()=>{
    const counts={prompt_tokens:32,completion_tokens:10,avg_tok_per_sec:14,total_time_sec:3};
    assert.equal(responseCounts({usage:counts}).seconds,0);
    for (const timing of [{avg_compl_tok_per_sec:20},{total_completion_time_sec:0.5,avg_compl_tok_per_sec:19.999}]) {
        const reply=responseCounts({usage:{...counts,...timing}});
        assert.deepEqual([reply.timedTokens,reply.seconds],[10,0.5]);
        const split=new ReplyUsage();
        split.update({usage:timing});
        split.update({usage:counts});
        assert.equal(split.result().seconds,0.5);
    }
});

test('保留部分用量和真实合计，合并分帧计数，忽略错误字段，不补猜缺失项',()=>{
    const input=responseCounts({usage:{input_tokens:12,output_tokens:true,input_tokens_details:{cached_tokens:3}}});
    assert.deepEqual([input.input,input.cache,input.missingOutput,input.seconds],[9,3,1,0]);
    const output=responseCounts({response:{usage:{prompt_tokens:-1,output_tokens:8,total_tokens:20}}});
    assert.deepEqual([output.missingInput,output.output,output.unassigned],[1,8,12]);
    const only=responseCounts({usage:{total_tokens:9}});
    assert.deepEqual([only.unassigned,only.missingInput,only.missingOutput,only.seconds],[9,1,1,0]);
    assert.equal(responseCounts({usage:{total_tokens:0}}).reported,1);
    for (const usage of [{},{total_tokens:true},{prompt_tokens:'7',completion_tokens:-1,total_tokens:0.1}])
        assert.equal(responseCounts({usage}),null);
    for (const frames of [[{input_tokens:12},{total_tokens:20},{output_tokens:8}],
        [{input_tokens:13,total_tokens:99},{input_tokens:12,output_tokens:8}],
        [{total_tokens:20},{completion_tokens:4},{completion_tokens:8},{prompt_tokens:12}]]) {
        const meter=new ReplyUsage();
        for (const usage of frames) meter.update({usage});
        assert.deepEqual(meter.result(),responseCounts({usage:{prompt_tokens:12,completion_tokens:8}}));
    }
});

test('流式缓存明细可单独到达，命中只从对应的输入快照扣除一次',()=>{
    const counts={usage:{prompt_tokens:12,completion_tokens:8}};
    const detail=n=>({choices:[],usage:{prompt_tokens_details:{cached_tokens:n}}});
    const result=frames=>{
        const meter=new ReplyUsage();
        for (const frame of frames) assert.equal(meter.update(frame),true);
        return meter.result();
    };
    const hits=detail(10),expected=responseCounts({usage:{...counts.usage,...hits.usage}});
    assert.equal(result([hits]),null);
    const partial={usage:{completion_tokens:8,total_tokens:20}};
    assert.deepEqual(result([hits,partial]),responseCounts(partial));
    const split={usage:{...partial.usage,prompt_cache_hit_tokens:10,prompt_cache_miss_tokens:2}};
    assert.deepEqual(result([split,split]),expected);
    assert.deepEqual(result([{response:split}]),expected);
    const mismatch={completion_tokens:8,prompt_cache_hit_tokens:10,prompt_cache_miss_tokens:2,...detail(0).usage};
    assert.deepEqual(result([{usage:mismatch}]),responseCounts({usage:{completion_tokens:8}}));
    const hit={usage:{prompt_cache_hit_tokens:10}},miss={usage:{prompt_cache_miss_tokens:2}};
    const stale={timings:{prompt_n:16,cache_n:4,predicted_n:8}},output={usage:{completion_tokens:8}};
    for (const frames of [[hit,miss,stale,output],[stale,output,miss,hit],[output,hit,miss,stale]])
        assert.deepEqual(result(frames),expected);
    // A cache pair must match the same prompt regardless of event boundaries.
    const pair={usage:{...hit.usage,...miss.usage}};
    for (const prompt of [12,15]) {
        const input={usage:{prompt_tokens:prompt,completion_tokens:8}};
        const want=prompt===12 ? expected:responseCounts(input);
        for (const frames of [[hit,miss,input],[miss,hit,input],[hit,input,miss],[miss,input,hit],
            [input,hit,miss],[input,miss,hit],[input,pair],[pair,input],[{usage:{...input.usage,...pair.usage}}],
            [{...input,response:pair}],[{...pair,response:input}]])
            assert.deepEqual(result(frames),want);
        for (const frames of [[input,detail(0),pair],[pair,detail(0),input],[detail(0),input,hit,miss]])
            assert.deepEqual(result(frames),responseCounts(input));
    }
    const revised={usage:{prompt_tokens:15,completion_tokens:8,prompt_cache_hit_tokens:10}};
    assert.deepEqual(result([counts,pair,{usage:{prompt_tokens:15}},hit]),responseCounts(revised));
    for (const frames of [[hit,miss],[miss,hit,hit],[{usage:{...miss.usage,...hit.usage}}]]) {
        assert.deepEqual(result(frames),responseCounts({usage:{prompt_tokens:12,prompt_cache_hit_tokens:10}}));
        const input=result([...frames,{usage:{total_tokens:20}}]);
        assert.deepEqual([input.input,input.cache,input.missingOutput,input.unassigned],[2,10,1,8]);
    }
    assert.equal(result([hit,miss,{usage:{total_tokens:5}}]).missingInput,1);
    assert.equal(result([miss]),null);
    assert.equal(result([hit,{usage:{prompt_cache_miss_tokens:2147483647}}]),null);
    for (const frames of [[hit,miss,partial],[partial,miss,hit],[miss,partial,hit,miss,hit]])
        assert.deepEqual(result(frames),expected);
    assert.deepEqual(result([hit,miss,{usage:{prompt_cache_hit_tokens:9}},partial]),responseCounts(partial));
    assert.deepEqual(result([partial,hit,miss,{usage:{prompt_cache_miss_tokens:1}}]),responseCounts(partial));
    for (const invalid of [3,-1,true,2.5,'2',2147483647])
        assert.deepEqual(result([{usage:{...split.usage,prompt_cache_miss_tokens:invalid}}]),responseCounts(partial));
    for (const frame of [hits,{response:{usage:{input_tokens_details:{cached_tokens:10}}}},
        {usage:{prompt_cache_hit_tokens:10}},{response:{usage:{prompt_cache_hit_tokens:10}}},
        {prompt_eval_cached_count:10}]) {
        for (const frames of [[frame,counts],[counts,frame],[frame,partial,counts,frame,counts]])
            assert.deepEqual(result(frames),expected);
    }
    const timings={timings:{prompt_n:2,cache_n:10,predicted_n:8}};
    assert.deepEqual(result([hit,miss,timings]),expected);
    for (const frames of [[detail(0),timings],[timings,detail(0)],[detail(0),timings,counts],[counts,hits,timings,detail(0)]])
        assert.deepEqual(result(frames),responseCounts(counts));
    const changed={usage:{prompt_tokens:15,completion_tokens:8}};
    assert.deepEqual(result([{usage:{...counts.usage,prompt_cache_hit_tokens:10,...detail(0).usage}}]),responseCounts(counts));
    assert.deepEqual(result([counts,{usage:{prompt_cache_hit_tokens:13}}]),responseCounts(counts));
    assert.deepEqual(result([counts,hits,changed]),responseCounts(changed));
    assert.equal(result([counts,hits,{usage:{completion_tokens:9}}]).cache,10);
    for (const invalid of [13,-1,true,3.5,'4']) {
        const meter=new ReplyUsage();
        assert.equal(meter.update(detail(invalid)),true);
        meter.update(counts);
        assert.deepEqual(meter.result(),responseCounts(counts));
        meter.update(hits);
        meter.update(detail(invalid));
        assert.deepEqual(meter.result(),expected);
    }
});

test('Responses 外层用量占位或仅有总量时，保留内层回报的分项和缓存命中',()=>{
    const response={usage:{input_tokens:12,output_tokens:8,input_tokens_details:{cached_tokens:10}}};
    for (const usage of [{},{total_tokens:20},{completion_tokens:true},response.usage])
        assert.deepEqual(responseCounts({type:'response.completed',usage,response}),responseCounts(response));
    assert.deepEqual(responseCounts({usage:{prompt_cache_hit_tokens:10,prompt_cache_miss_tokens:2},
        response:{usage:{input_tokens:12,output_tokens:8}}}),responseCounts(response));
    assert.deepEqual(responseCounts({usage:{total_tokens:20},response:{usage:{output_tokens:8}}}),
        responseCounts({usage:{total_tokens:20,output_tokens:8}}));
});

test('流式累计输出修订时，单独到达的计时只对应同一份计数',()=>{
    const partial={usage:{completion_tokens:5}},final={usage:{completion_tokens:10}};
    const old={timings:{predicted_ms:200}},latest={timings:{predicted_ms:500}};
    for (const start of [[partial,old],[old,partial],[{...partial,...old}]]) {
        const meter=new ReplyUsage();
        for (const frame of start) meter.update(frame);
        assert.equal(meter.result().seconds,0.2);
        meter.update(final);
        assert.equal(meter.result().timedTokens,0);
        meter.update(latest);
        meter.update(final);
        meter.update({...final,timings:{predicted_ms:86400000}});
        assert.deepEqual([meter.result().timedTokens,meter.result().seconds],[10,0.5]);
    }
});

test('带累计输出量的计时先到或后到都能补齐同一批用量，不提前替换已匹配的计时',()=>{
    const {timingRevisions}=require('./reply-events.json');
    for (const order of [[0,1],[0,1,2],[0,2,1],[0,1,0,2],[0,1,2,1],[1,0,2],[0,1,3,2]]) {
        const meter=new ReplyUsage();
        for (const index of order) meter.update(timingRevisions[index]);
        const expected=order.includes(2) ? {calls:1,reported:1,input:12,output:10,cache:10,timedTokens:10,seconds:0.5}:
            {calls:1,reported:1,input:0,output:5,cache:0,timedTokens:5,seconds:0.2,missingInput:1};
        assert.deepEqual(meter.result(),expected,order.join(','));
    }
});

test('同帧合并用量后再比较进度，累计计时不倒退，显式总量与分项优先',()=>{
    for (const {responses,frames,expected,cumulative} of require('./reply-events.json').usageStreams) {
        const orders=responses ? [frames,frames.slice(-1)] : [frames,[frames[1],frames[0],...frames.slice(2)]];
        if (cumulative) orders.push(frames.toReversed(),[...frames,...frames]);
        for (const order of orders) {
            const meter=new ReplyUsage();
            for (const frame of order) meter.update(frame);
            assert.deepEqual(meter.result(),expected);
        }
    }
    const wrapper={usage:{prompt_tokens:15,completion_tokens:5,total_tokens:20,prompt_cache_hit_tokens:9,total_completion_time_sec:0.1}};
    const response={usage:{input_tokens:22,output_tokens:10}};
    assert.deepEqual(responseCounts({...wrapper,response}),responseCounts(response));
    assert.deepEqual(responseCounts({...wrapper,response:{usage:{output_tokens:10}}}),
        responseCounts({usage:{prompt_tokens:15,completion_tokens:10,prompt_cache_hit_tokens:9}}));
});

test('外层取消或其他候选明确失败时不能被成功状态掩盖',()=>{
    for (const obj of [{status:'cancelled',response:{status:'completed'}},
        {status:'completed',response:{status:'failed'}},{done_reason:'error',choices:[{finish_reason:'stop'}]},
        {choices:[{finish_reason:'stop'},{finish_reason:'error'}]}]) assert(ReplyUsage.failed(obj));
    assert(!ReplyUsage.failed({error:null,choices:[{finish_reason:'stop'},{finish_reason:'length'}]}));
});

test('同一模型有无 Token 的图片记录混合保存，只有输出的计时参与速度',t=>{
    const {open}=profile(t),item={id:'mixed'};
    const book=open();
    for (const usage of [{prompt_tokens:7},{total_tokens:12},{completion_tokens:16},{}]) {
        const count=responseCounts({usage}) ?? {calls:1,reported:0,input:0,output:0,cache:0};
        book.record(item,'chat',{...count,images:1,imageSeconds:5,timedTokens:count.output,seconds:count.output ? 5:0});
    }
    book.close();
    const {total}=open().snapshot(item).periods[2];
    assert.deepEqual([total.calls,total.reported,total.images,total.input,total.output,total.unassigned],[4,3,4,7,16,12]);
    assert.deepEqual([total.missingInput,total.missingOutput,total.seconds,total.timedTokens],[2,2,5,16]);
});

test('普通版与去审查版显示名称相同，累计用量仍按模型 ID 区分',t=>{
    const {entry}=require('../Windows/model-metadata.cjs');
    const {open}=profile(t);
    const book=open();
    const standard=entry('Strata','qwen4-35b-a3b-ud-q4_k_xl');
    const variant=entry('Strata','qwen4-35b-a3b-abliterated-ud-q4-k-xl');
    for (const [model,count] of [[standard,3],[variant,7]]) {
        book.record(model,'chat',responseCounts({usage:{prompt_tokens:count,completion_tokens:1}}));
    }
    book.close();
    const reopened=open();
    assert.deepEqual([standard,variant].map(m=>reopened.snapshot(m).periods[2].total.input),[3,7]);
});

test('服务重新关联到另一份本机权重时，使用实际身份刷新缓存，不串入同名模型用量',t=>{
    const {open}=profile(t),book=open();
    const model={name:'local',id:'service',usageID:'a'};
    book.record(model,'lan',null);
    assert.equal(book.snapshot(model).periods[2].lan.calls,1);
    model.usageID='b';
    assert.equal(book.snapshot(model).periods[2].lan.calls,0);
    assert.equal(book.snapshot({id:'a',name:'renamed'}).periods[2].lan.calls,1);
});

test('调度按真实模型的最近有效样本取中位速度，忽略短回复、过期和无计时请求',async t=>{
    const {open}=profile(t),book=open({background:true});
    const model={name:'same',id:'local'},other={name:'same',id:'other'};
    const timed=(n,seconds=1)=>({calls:1,reported:1,input:0,output:n,cache:0,timedTokens:n,seconds});
    for (let i=0;i<3;i++) await book.record(model,'lan',timed(100),new Date(Date.now()-31*86400000));
    for (const sample of [null,timed(1),timed(31,0),timed(50,0.001),timed(20),timed(40)])
        await book.record(model,'chat',sample);
    assert.equal(book.speed(model),undefined);
    await book.record(model,'lan',timed(1000));
    assert.equal(book.speed(model),40);
    assert.equal(book.speed(other),undefined);
    assert.equal(book.speed({id:'live',usageID:model.id}),40);
    await book.close();
    const reopened=open();
    assert.equal(reopened.speed(model),40);
    for (let i=0;i<9;i++) reopened.record(model,'chat',timed(i+10));
    assert.equal(reopened.speed(model),14);
    const picture={...other,backend:'Diffusers',imageMode:'both'},video={...picture,imageMode:'video'};
    for (let i=0;i<3;i++) reopened.record(picture,'lan',{...timed(100),estimated:true,images:1,imageSeconds:4});
    assert.equal(reopened.speed(picture),0.25);
    assert.equal(reopened.speed(video),undefined);
    assert.equal(reopened.speed(other),undefined);
    for (let i=0;i<3;i++) reopened.record(video,'chat',{...timed(0,0),reported:0,images:1,imageSeconds:8});
    assert.equal(reopened.speed(video),0.125);
    reopened.reset();
    assert.equal(reopened.speed(model),undefined);
    assert.equal(open().speed(video),undefined);
});

test('同批写入同一 ID 下不同权重的速度，重启后分别学习且总用量只记一次',async t=>{
    const {open}=profile(t),book=open({background:true});
    const first={id:'model',digest:'a'},next={...first,digest:'b'};
    await Promise.all([first,next,first,next,first,next].map(item=>
        book.record(item,'chat',responseCounts({eval_count:item===first ? 90:45,eval_duration:1e9}))));
    assert.deepEqual([book.speed(first),book.speed(next)],[90,45]);
    await book.close();
    const reopened=open(),total=reopened.snapshot(first).periods[2].total;
    assert.deepEqual([total.calls,total.output],[6,405]);
    assert.deepEqual([reopened.speed(first),reopened.speed(next)],[90,45]);
});

test('同 ID 换权重后只保留累计用量，估算速度和旧调度缓存不参与选模',t=>{
    const {open}=profile(t),book=open();
    const disk={name:'local',id:'original',size:100,manifest:{digest:'first'}};
    const live={name:'local',id:'live',usageID:disk.id,size:100,digest:'first'};
    const next={...live,digest:'next'};
    const file={name:'file',id:'file',size:20,quant:'Q4_K_M'};
    const timed=responseCounts({eval_count:90,eval_duration:1e9});
    for (let i=0;i<3;i++) {
        book.record(disk,'chat',timed);
        book.record(file,'chat',timed);
    }
    assert.equal(book.speed(live),90);
    assert.equal(book.speed(next),undefined);
    assert.equal(book.speed({...live,quant:'Q8_0'}),90);
    assert.equal(book.speed({...file,detectedTags:['gguf','abliterated']}),90);
    assert.equal(book.speed({...file,quant:undefined,detectedTags:['gguf','q4_k_m']}),90);
    assert.equal(book.speed({...file,size:30}),undefined);
    assert.equal(book.speed({...file,quant:'Q8_0'}),undefined);
    const meter=new ReplyUsage();
    meter.update({response:'a'},1000);
    meter.update({response:'b',eval_count:100},1030);
    const burst=meter.result();
    assert.equal(burst.estimated,true);
    const estimate=responseCounts({usage:{estimated:true,output_tokens:20,total_completion_time_sec:0.04}});
    assert.equal(estimate.estimated,true);
    for (let i=0;i<3;i++) {
        book.record(next,'lan',burst);
        book.record(next,'chat',estimate);
    }
    // Simulate an older installation with unversioned samples.
    const id=book.rows[0].modelID;
    book.store.prepare('INSERT INTO routing_speed VALUES(?,?)').run('text.'+id,JSON.stringify(Array(3).fill([Date.now(),3300])));
    book.close();
    const reopened=open();
    assert.equal(reopened.speed(live),90);
    assert.equal(reopened.speed(next),undefined);
    assert.equal(reopened.speed({id:disk.id}),undefined);
    const total=reopened.snapshot(next).periods[2].total;
    assert.deepEqual([total.calls,total.output,total.timedTokens],[9,630,627]);
    for (let i=0;i<3;i++) reopened.record(next,'lan',responseCounts({eval_count:20,eval_duration:1e9}));
    assert.equal(reopened.speed(next),20);
    assert.equal(reopened.speed(live),90);
});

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

test('重置覆盖文本和图片、旧 JSON 与恢复表，写锁或事务失败时保留待保存用量',t=>{
    const {dir,open}=profile(t),item={id:'a',name:'text'},other={id:'b',name:'image'};
    const values=responseCounts({usage:{input_tokens:4,output_tokens:2}});
    const old=path.join(dir,'usage.json'),legacy=JSON.stringify([{day:'2026-01-01',model:item.name,source:'chat',values}]);
    fs.writeFileSync(old,legacy);
    const first=open();
    first.record(item,'chat',values);
    first.record(other,'lan',{...values,images:1,imageSeconds:2});
    first.close();
    const db=new DatabaseSync(first.file);
    try {
        db.exec("UPDATE daily SET totals='broken' WHERE source='chat'");
        const book=open(),total=model=>book.snapshot(model,true).periods[2].total;
        book.record(item,'chat',values);
        db.exec('BEGIN IMMEDIATE');
        book.record(item,'chat',values);
        assert.throws(()=>book.reset());
        assert.equal(total(item).calls,3);
        db.exec('ROLLBACK');
        db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON usage_flags BEGIN SELECT RAISE(ABORT,'busy'); END");
        assert.throws(()=>book.reset());
        assert.equal(total(item).calls,3);
        assert.equal(total(other).images,1);
        assert.equal(db.prepare('SELECT count(*) n FROM daily').get().n,2);
        db.exec('DROP TRIGGER fail_reset');
        assert.equal(fs.readFileSync(old,'utf8'),legacy);
        book.reset();
        assert(!fs.existsSync(old));
        fs.writeFileSync(old,legacy);
        for (const model of [item,other]) {
            const data=book.snapshot(model,true);
            assert(!data.failed);
            assert(data.periods.every(p=>!p.total.calls && !p.total.images && !p.total.input));
        }
        assert(!db.prepare('SELECT 1 FROM daily_recovery').get());
        book.record(item,'chat',values);
        book.close();
        assert(db.prepare('SELECT 1 FROM daily').get());
        const next=open();
        assert.equal(next.snapshot(item,true).periods[2].total.calls,1);
        assert.equal(next.snapshot(other,true).periods[2].total.calls,0);
        next.reset();
        next.close();
        fs.writeFileSync(old,legacy);
        db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
        const delayed=open();
        assert.equal(delayed.snapshot(item,true).periods[2].total.calls,0);
        db.exec('ROLLBACK');
        delayed.record(item,'chat',values);
        assert.equal(delayed.snapshot(item,true).periods[2].total.calls,1);
    } finally {db.close();}
});

test('重置不删除同名的其他文件、读取后替换的文件或链接目标',t=>{
    const values={calls:1,reported:1,input:1,cache:0,output:2,timedTokens:0,seconds:0};
    const row={day:'2026-01-01',model:'example',source:'chat',values};
    for (const content of ['[]','user content',JSON.stringify([{...row,note:'user data'}])]) {
        const {dir,open}=profile(t),old=path.join(dir,'usage.json');
        fs.writeFileSync(old,content);
        open().reset();
        assert.equal(fs.readFileSync(old,'utf8'),content);
    }
    const {dir,open}=profile(t),old=path.join(dir,'usage.json');
    fs.writeFileSync(old,JSON.stringify([row]));
    const book=open();
    fs.writeFileSync(old,'new user file');
    book.reset();
    assert.equal(fs.readFileSync(old,'utf8'),'new user file');
    const other=profile(t),target=path.join(other.dir,'mine.json'),link=path.join(other.dir,'usage.json');
    fs.writeFileSync(target,JSON.stringify([row]));
    fs.symlinkSync(target,link);
    other.open().reset();
    assert(fs.lstatSync(link).isSymbolicLink());
    assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),[row]);
    const source=profile(t),db=source.open();
    db.record({id:'a'},'chat',values);
    db.close();
    const linked=profile(t);
    fs.symlinkSync(db.file,path.join(linked.dir,'usage.sqlite'));
    assert.throws(()=>linked.open().reset());
    assert.equal(source.open().snapshot({id:'a'}).periods[2].total.calls,1);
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

test('后台合并并发写入，锁等待期间事件循环可运行，退出保留各模型和来源',async t=>{
    const {open}=profile(t),book=open({background:true}),item={id:'a'},other={id:'b'};
    const values=responseCounts({usage:{prompt_tokens:2,completion_tokens:8}});
    await book.record(item,'chat',values);
    const locker=new DatabaseSync(book.file),worker=book.writer;
    try {
        locker.exec('BEGIN IMMEDIATE');
        const first=book.record(item,'chat',values);
        await new Promise(resolve=>setImmediate(resolve));
        const queued=Array.from({length:256},(_,i)=>book.record(i%2 ? other:item,'lan',values));
        assert.equal(new Set(queued).size,1);
        assert.notEqual(queued[0],first);
        assert.equal(book.snapshot(item).periods[2].total.calls,130);
        item.id='changed-after-recording';
        const result=await Promise.race([first.then(()=>'write'),new Promise(r=>setTimeout(()=>r('timer'),30))]);
        assert.equal(result,'timer');
        locker.exec('ROLLBACK');
        await first;
        assert(!book.failed);
        assert.equal(book.writer,worker);
        await book.close();
    } finally {locker.close();}
    const saved=open(),a=saved.snapshot({id:'a'}).periods[2],b=saved.snapshot(other).periods[2];
    assert.deepEqual([a.local.calls,a.lan.calls,b.local.calls,b.lan.calls],[2,128,0,128]);
    assert.deepEqual([a.total.output,b.total.output],[1040,1024]);
});

test('后台写入失败保留待写入总数，确认重置与后续请求按顺序执行',async t=>{
    const {open}=profile(t),book=open({background:true}),item={id:'a'};
    await book.record(item,'chat',null);
    const db=new DatabaseSync(book.file);
    try {
        db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON daily BEGIN SELECT RAISE(ABORT,'busy'); END");
        await book.record(item,'chat',null);
        assert(book.snapshot(item).failed);
        db.exec('DROP TRIGGER fail_write');
        await book.record(item,'lan',null);
        assert(!book.snapshot(item).failed);
        const stored=()=>db.prepare('SELECT json_extract(totals,\'$.calls\') n FROM daily ORDER BY source').all().map(r=>r.n);
        assert.deepEqual(stored(),[2,1]);
        db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON usage_flags BEGIN SELECT RAISE(ABORT,'busy'); END");
        const before=book.record(item,'chat',null),reset=book.reset(),after=book.record(item,'lan',null);
        await assert.rejects(reset);
        await Promise.all([before,after]);
        assert.deepEqual(stored(),[3,2]);
        db.exec('DROP TRIGGER fail_reset');
        const old=book.record(item,'chat',null),clear=book.reset(),newer=book.record(item,'lan',null);
        await Promise.all([old,clear,newer,book.close()]);
        const totals=open().snapshot(item).periods[2];
        assert.deepEqual([totals.local.calls,totals.lan.calls],[0,1]);
    } finally {db.close();}
});

test('后台写入线程中断时保留未确认总数，后续重试不重复记账',async t=>{
    const {open}=profile(t),book=open({background:true}),item={id:'a'};
    await book.record(item,'chat',null);
    const failed=book.record(item,'lan',null);
    await book.writer.terminate();
    await failed;
    assert(book.snapshot(item).failed);
    await book.record(item,'chat',null);
    assert(!book.snapshot(item).failed);
    await book.close();
    const totals=open().snapshot(item).periods[2];
    assert.deepEqual([totals.local.calls,totals.lan.calls],[2,1]);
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
    const timed=n=>responseCounts({usage:{completion_tokens:n,total_completion_time_sec:1}});
    const seed=open();
    seed.record(item,'chat',timed(20));
    seed.close();
    const locker=new DatabaseSync(seed.file);
    let restored;
    try {
        locker.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
        restored=open();
        restored.record(item,'chat',timed(40));
        assert(restored.snapshot(item,true,null).failed);
        locker.exec('ROLLBACK');
    } finally {locker.close();}
    restored.record(item,'chat',timed(60));
    assert(!restored.snapshot(item,true,null).failed);
    restored.close();
    const checked=open();
    assert.equal(checked.snapshot(item,true,null).periods[2].total.calls,3);
    assert.equal(checked.speed(item),40);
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
    for (const type of ['response.output_text.delta','response.refusal.delta']) {
        const meter=new ReplyUsage();
        for (const now of [10,210]) meter.update({type,delta:'a',response:{status:'in_progress'}},now);
        meter.update({type:'response.completed',response:{usage:{input_tokens:2,output_tokens:5}}},400);
        assert.equal(meter.result().timedTokens,4);
        assert.equal(meter.result().seconds,0.2);
    }
});

test('多候选或并行工具分段输出也能计时，忽略空候选和工具元数据',()=>{
    for (const delta of [{content:'ok'},{function_call:{arguments:'{}'}},{refusal:'拒绝'},
        {content:[null,{type:'output_text',text:'正文'}]},{content:[{type:'refusal',refusal:'拒绝'}]},
        {tool_calls:[{id:'a'},{function:{arguments:'{}'}}]}]) {
        const meter=new ReplyUsage();
        meter.update({choices:[{delta:{tool_calls:[{id:'x'}],content:[null,{type:'text',text:''}]}}]},0);
        for (const now of [2000,2250]) meter.update({choices:[{delta:{}},{delta}]},now);
        meter.update({usage:{completion_tokens:11}},5000);
        assert.equal(meter.result().seconds,0.25);
        assert.equal(meter.result().timedTokens,10);
    }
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

test('时区切换后自动重算旧 OpenCode 的日期，数据库与时区不变时复用结果',async t=>{
    const {open}=profile(t),book=open();
    book.db=path.join(path.dirname(book.file),'opencode.db');
    const db=new DatabaseSync(book.db);
    try {
        db.exec('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)');
        db.prepare("INSERT INTO session_message VALUES ('assistant',?,?)").run(Date.UTC(2026,0,1,3),
            JSON.stringify({model:{id:'local',providerID:'ollama'},tokens:{input:4,output:2}}));
    } finally {db.close();}
    const previous=process.env.TZ;
    try {
        process.env.TZ='Asia/Shanghai';
        const first=await book.readExternal('local','auto');
        assert.equal(first.rows.length,1);
        assert.equal(await book.readExternal('local','auto'),first);
        process.env.TZ='America/Los_Angeles';
        const next=await book.readExternal('local','auto');
        assert.notEqual(next,first);
        assert.deepEqual(next,await book.readExternal('local',true));
        assert.deepEqual(next.rows[0].values,first.rows[0].values);
    } finally {
        if (previous===undefined) delete process.env.TZ;
        else process.env.TZ=previous;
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
        for (const time of [{firstToken:'bad',streamed:5},{firstToken:0,streamed:true},
            {firstToken:-1,streamed:3},{firstToken:0,streamed:86400000}])
            insert.run(book.legacyBefore-1,JSON.stringify({model:{id:'local',providerID:'ollama'},tokens:{input:1,output:2},time}));
        add({input:20,output:30},book.legacyBefore);
        add({input:-1,output:3});
        add({input:3,output:-1});
        for (const read of [-1,2147483648,'4',true]) add({input:1,output:1,cache:{read}});
        insert.run(book.legacyBefore-1,'{broken');
    } finally {db.close();}
    const result=await book.readExternal('local','auto');
    assert.ok(!result.unavailable);
    assert.deepEqual(result.rows.map(r=>r.values),
        [{calls:6,reported:6,input:16,output:12,cache:4,timedTokens:2,seconds:0.20025}]);
});
