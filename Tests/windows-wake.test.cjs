'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {alias,mayWake}=require('../Windows/model-routing.cjs');
const {openLocal}=require('../Windows/lan.cjs');
const samples=require('./wake-inputs.json');

test('唤醒校验与 Mac 使用同一套纯文本、多模态、工具回传和补全输入',()=>{
    for (const [route,expected,input] of samples) {
        assert.equal(mayWake(route,{model:alias,...input}),expected,route+' '+JSON.stringify(input));
    }
});

test('空内容块不能唤醒或切换服务；仅有图片的 Ollama 请求可以唤醒视觉模型',async t=>{
    const text={id:'a',backend:'Ollama',name:'a',capabilities:['文本']};
    const vision={id:'b',backend:'Ollama',name:'b',capabilities:['文本','视觉']};
    const state={ready:false,one:true,selected:text,models:[text,vision],recent:[]};
    const calls=[];
    const close=await openLocal({port:0,snapshot:()=>state,activate:async item=>{
        calls.push(item.id);
        throw new Error('test ends at activation');
    },onActivity:()=>{}});
    t.after(close);
    async function post(route,model,message,history=[]) {
        const res=await fetch('http://127.0.0.1:'+close.port+route,{method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({model,messages:[...history,{role:'user',...message}]})});
        await res.text();
        return res.status;
    }
    assert.equal(await post('/v1/chat/completions',alias,{content:[null]}),400);
    assert.equal(await post('/v1/chat/completions',alias,{role:'assistant',tool_calls:[{id:'missing'}]}),400);
    assert.equal(await post('/api/chat',alias,{content:'describe',images:['AQ==',null]}),400);
    assert.equal(await post('/v1/chat/completions',alias,{content:[{type:'image_url',image_url:{url:'data:image/png;base64,'}}]}),400);
    state.ready=true;
    assert.equal(await post('/api/chat',vision.name,{content:'describe',images:[' ']}),400);
    assert.equal(await post('/v1/chat/completions',vision.name,{content:[{type:'text',text:' '}]}),400);
    assert.deepEqual(calls,[]);
    await post('/v1/chat/completions',alias,{content:[null]});
    assert.deepEqual(calls,['a'],'Allow an already running engine to validate its own input');
    state.ready=false;
    await post('/api/chat',alias,{content:'',images:['AQ==']});
    assert.deepEqual(calls,['a','b']);
    await post('/v1/chat/completions',alias,{content:[{type:'image_url',image_url:{url:'data:image/png;base64,AQ=='}}]},
        [{role:'system',content:''},{role:'developer',content:' '}]);
    assert.deepEqual(calls,['a','b','b'],'A blank instruction in history must not block switching to vision');
});
