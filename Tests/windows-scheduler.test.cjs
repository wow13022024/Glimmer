'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {getEventListeners}=require('node:events');
const {OneQueue,maxJobs,queueTimeoutMs}=require('../Windows/scheduler.cjs');

const text={id:'text',backend:'GGUF'};
const clip={id:'clip',backend:'Diffusers',imageMode:'video'};
const image={id:'picture',backend:'Diffusers',imageMode:'both'};
const enter=(queue,item)=>queue.enter(item,new AbortController().signal);

test('并行文本占满普通名额后仍允许一次切换排队，后续请求不能挤掉它',async()=>{
    const queue=new OneQueue();
    const active=await Promise.all(Array.from({length:maxJobs+2},()=>enter(queue,text)));
    const next=enter(queue,image);
    assert.equal(queue.waiting.length,1);
    for(const item of [text,clip,image]) await assert.rejects(enter(queue,item),{statusCode:429});
    for(const leave of active.slice(1)) leave();
    assert.equal(queue.waiting.length,1);
    active[0]();
    (await next)();
    assert.equal(queue.running.size,0);
});

test('局域网排满同模型时仍可提交本机切换，之后同模型流不再插队',async()=>{
    const queue=new OneQueue(),item={id:'studio',backend:'LM Studio'};
    const remote={snapshot:()=>({selected:item,ready:true})};
    const send=()=>queue.enter(item,new AbortController().signal,remote);
    const a=await send(),b=await send(),c=send(),d=send();
    const local=await enter(queue,item);
    assert.equal(queue.running.size,3);
    await assert.rejects(send(),{statusCode:429});
    const change=enter(queue,image);
    assert.equal(queue.waiting.length,3);
    await assert.rejects(enter(queue,item),{statusCode:429});
    a();b();local();
    assert.equal(queue.waiting.length,1);
    (await c)();(await d)();
    (await change)();
    assert.equal(queue.running.size+queue.waiting.length,0);
});

test('媒体完成后同一文字模型的不同公开身份仍需依次切换',async()=>{
    const queue=new OneQueue(),finish=await enter(queue,image);
    const direct=queue.enter(text,new AbortController().signal,undefined,false);
    const one=enter(queue,text);
    assert(!queue.acceptsChat(image,true));
    finish();
    const release=await direct;
    assert.equal(queue.running.size,1);
    assert.equal(queue.waiting.length,1);
    assert(!queue.acceptsChat(text,false));
    release();
    const done=await one;
    assert(queue.acceptsChat(text,true));
    done();
    assert.equal(queue.running.size+queue.waiting.length,0);
});

test('视频只让行一次，同模型对话可立即共用当前引擎，其他模型仍须等待',async()=>{
    const queue=new OneQueue(),first=await enter(queue,text);
    const film=enter(queue,clip),second=enter(queue,text),third=enter(queue,text);
    assert.equal(queue.running.size,2);
    assert.equal(queue.waiting.length,2);
    (await second)();
    first();
    assert.equal(queue.waiting.length,1);
    (await film)();
    (await third)();
    const last=await enter(queue,text);
    const other=enter(queue,image),chat=enter(queue,text);
    assert.equal(queue.running.size,1);
    last();
    (await other)();
    (await chat)();
});

test('空预载不占用视频为真实对话保留的让行机会',async()=>{
    const queue=new OneQueue(),finish=await enter(queue,text);
    const film=enter(queue,clip);
    const preload=queue.enter(text,new AbortController().signal,undefined,true,false);
    assert.equal(queue.running.size,1);
    assert.equal(queue.waiting.length,2);
    finish();
    (await film)();
    (await preload)();
});

test('视频只在连续的 One 请求中让行，不能改变切换单模型的顺序',async()=>{
    for (const requests of [
        [[clip,false],[text,true]],
        [[clip,true],[text,false]],
        [[clip,true],[image,false],[text,true]],
    ]) {
        const queue=new OneQueue(),finish=await enter(queue,image),order=[];
        const jobs=requests.map(async ([item,one],index)=>{
            const leave=await queue.enter(item,new AbortController().signal,undefined,one);
            order.push(index);
            leave();
        });
        finish();
        await Promise.all(jobs);
        assert.deepEqual(order,requests.map((_,index)=>index));
    }
});

test('取消等待与加载后释放订阅，切换等到正在进行的准备结束',async()=>{
    const queue=new OneQueue(),gate=Promise.withResolvers();
    const client=new AbortController();
    const leave=await queue.enter(text,client.signal);
    queue.untilReady(gate.promise);
    client.abort();
    leave();
    for(let i=0;i<100;i++){
        const controller=new AbortController(),wait=queue.enter(image,controller.signal);
        controller.abort();
        await assert.rejects(wait,{name:'AbortError'});
        assert.equal(getEventListeners(controller.signal,'abort').length,0);
    }
    const next=enter(queue,clip);
    assert.equal(queue.running.size,0);
    assert.equal(queue.waiting.length,1);
    gate.reject(Error('load failed'));
    (await next)();
    assert.equal(queue.preparing,0);
    assert.equal(queue.waiting.length+queue.running.size,0);
});

test('排队时间独立于生成时间，超时腾出名额，未超时获准运行后不再计时',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    assert.equal(queueTimeoutMs,7480000);
    const queue=new OneQueue(),release=await enter(queue,text);
    const abort=new AbortController(),stale=queue.enter(image,abort.signal);
    t.mock.timers.tick(queueTimeoutMs-1);
    assert.equal(queue.waiting.length,1);
    const video=enter(queue,clip);
    t.mock.timers.tick(1);
    await assert.rejects(stale,{statusCode:503});
    assert.equal(getEventListeners(abort.signal,'abort').length,0);
    assert.equal(queue.waiting.length,1);
    release();
    const stop=await video;
    t.mock.timers.tick(3*queueTimeoutMs);
    assert.equal(queue.running.size,1);
    assert.equal(queue.waiting.length,0);
    stop();
    (await enter(queue,image))();
    assert.equal(queue.running.size,0);
});

test('One 同入口按已就绪引擎限制并发，普通共享和单槽引擎保留串行',async()=>{
    for(const [backend,apiEngine,ready,one,parallel] of [
        ['LM Studio',null,true,true,true],['本机 API','vllm',true,true,true],
        ['本机 API','sglang',true,true,true],['本机 API','strata',true,true,false],
        ['LM Studio',null,false,true,false],['LM Studio',null,true,false,false],
        ['mistral.rs',null,true,true,false],['Ollama',null,true,true,false]
    ]) {
        const item={id:'same',backend,apiEngine},queue=new OneQueue();
        const remote=one ? {snapshot:()=>({selected:item,ready})}:{};
        const send=()=>queue.enter(item,new AbortController().signal,remote);
        const release=await send(),second=send(),third=send();
        assert.equal(queue.running.size,parallel?2:1);
        assert.equal(queue.waiting.length,parallel?1:2);
        release();
        (await second)();
        (await third)();
        assert.equal(queue.running.size+queue.waiting.length,0);
    }
});
