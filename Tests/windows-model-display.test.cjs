'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {rules,entry,readMetadata}=require('../Windows/model-metadata.cjs');
const {createModelDisplay}=require('../Windows/model-display.js');

test('共用名称规则，显示标签增减时重新判断哪些特性可省去',()=>{
    const display=createModelDisplay(rules);
    for (const [name,badges,title] of require('./model-titles.json')) {
        const item={name,badges};
        assert.equal(display.displayTitle(item),title);
        assert.equal(item.name,name);
    }
    const qwen=entry('GGUF','qwen4-35b-a3b-Q4_K_M');
    assert.equal(display.displayTitle(qwen),'Qwen4 35B-A3B');
    assert.equal(display.displayTitle(qwen,['GGUF']),'Qwen4 35B-A3B-Q4_K_M');
    assert.equal(display.displayTitle(qwen),'Qwen4 35B-A3B');
});

test('模型快照只刷新有变动的搜索条目，保留同名模型和原始 ID',()=>{
    const display=createModelDisplay(rules);
    const a=entry('GGUF','qwen4-35b-a3b-Q4_K_M','a');
    const b=entry('GGUF',a.name,'b');
    assert(display.update([a,b]));
    const [first,second]=display.search('');
    assert(!display.update(structuredClone([a,b])));
    assert.strictEqual(display.search('QWEN4 35B A3B')[0],first);
    assert.deepEqual(display.search('q4_k_m').map(r=>r.model.id),[a.id,b.id]);
    const changed=readMetadata({...a,modelName:'Aurora-next-v2.1-7b'},{capabilities:['image','tools']});
    assert(display.update([changed,structuredClone(b)]));
    assert.strictEqual(display.search('qwen4_35b_a3b')[1],second);
    assert.equal(display.search('aurora_next v2.1')[0].title,'Aurora-Next-V2.1 7B');
    assert.equal(display.search('v21').length,0);
    assert.equal(display.search('视觉')[0].model.id,a.id);
    assert(display.update([b]));
    assert.equal(display.search('视觉').length,0);
    assert.deepEqual(display.search('  ').map(r=>r.model.id),[b.id]);
});
