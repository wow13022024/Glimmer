// Exercise the Electron view in Chromium using the same isolated preload contract.
'use strict';
const {strict:assert} = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || path.join(os.homedir(),'.agents/runtime/playwright/node_modules/playwright'));
function preload(){
  const models = [
    {id:'q',name:'qwen4:35b-a3b-dflash2-nvfp4',title:'Qwen4  35B-A3B',backend:'Ollama',badges:['Ollama','NVFP4','DFlash2'],capabilities:['文本','视觉','工具','思考'],size:36682000000},
    {id:'g',name:'Gemma-4-Q4_K_M',title:'Gemma-4-Q4_K_M',backend:'GGUF',badges:['GGUF','Q4_K_M'],size:12e9},
    {id:'l',name:'Lab/DeepSeek-Long-Name-Model-Example',title:'Lab/DeepSeek-Long-Name-Model-Example',backend:'LM Studio',badges:['LM Studio'],size:7e9}
  ];
  const state={models,selected:models[0],context:32,contextOptions:[8,16,32,64],phase:'off',endpoint:'http://127.0.0.1:11434',turns:[],folders:[],hardware:'Windows · 64 GB',generating:false,error:''};
  const shareOff={sharing:false,shareBusy:false,shareURL:'',shareModel:'',shareError:''};
  const sharedModels=new Set();
  const refreshSharing=()=>{
    const shareEnabled=sharedModels.has(state.selected?.id);
    Object.assign(state,shareOff,{shareEnabled});
    if(shareEnabled && state.phase==='ready'){
      Object.assign(state,{sharing:true,shareURL:'http://192.168.111.233:65535/v1',shareModel:state.selected.name});
    }
  };
  refreshSharing();
  window.calls=[];
  window.setState = obj => { Object.assign(state,obj); window.notify('state',structuredClone(state)); };
  window.glimmer={
    on:cb=>{window.notify=cb;},
    async invoke(action,arg) {
      window.calls.push([action,arg]);
      switch(action){
        case 'scan':window.setState({scanning:true});await new Promise(r=>setTimeout(r,300));state.scanning=false;break;
        case 'context':state.context=arg;break;
        case 'start':state.phase='ready';state.readySince=Date.now();refreshSharing();break;
        case 'stop':state.phase='off';state.readySince=null;refreshSharing();break;
        case 'share':
          if(arg)sharedModels.add(state.selected.id);else sharedModels.delete(state.selected.id);
          refreshSharing();
          break;
        case 'resetShareKey':
          if(window.cancelReset)return;
          state.shareKeyError=window.resetError || '';
          state.shareError=state.shareKeyError;
          break;
        case 'select':state.selected=models.find(m=>m.id===arg);refreshSharing();break;
        case 'addFolder':state.folders.push(arg);break;
        case 'removeFolder':state.folders=[];break;
        case 'send':
          if (window.failSend) {state.error='未收到文本回复，请重试。';break;}
          state.turns.push({role:'user',content:arg},{role:'assistant',content:'已收到。'});
          state.generating=true;
          break;
        case 'cancel':state.generating=false;break;
        case 'clear':state.turns=[];break;
      }
      window.setState({});
      return structuredClone(state);
    },
    async window(action,arg){
      window.calls.push([action,arg]);
      if (action==='height') window.resizeTarget=arg;
      if (action==='usage') return window.delayUsage ? new Promise(resolve=>window.releaseUsage=resolve):structuredClone(window.totals);
      if (action==='folder') return 'C:\\Models';
      if (action==='copy') return true;
      if (action==='shareCopy') return state.sharing && !state.shareBusy;
    }
  };
}
async function checkShareSwitch(page){
  const track=page.locator('#shareTrack');
  const changes=()=>page.evaluate(()=>window.calls.filter(([op])=>op==='share').map(([,v])=>v));
  const settle=()=>track.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
  const sample=()=>track.evaluate(el=>{
    const r=el.getBoundingClientRect(),thumb=el.querySelector('#shareThumb').getBoundingClientRect();
    const ctx=document.createElement('canvas').getContext('2d');
    ctx.fillStyle=getComputedStyle(el).backgroundColor;
    ctx.fillRect(0,0,1,1);
    return {left:r.left,right:r.right,w:r.width,h:r.height,x:thumb.x+thumb.width/2,y:thumb.y+thumb.height/2,
      color:Array.from(ctx.getImageData(0,0,1,1).data.slice(0,3))};
  });
  const start=async ({x,y})=>{await page.mouse.move(x,y);await page.mouse.down();};
  const release=async()=>{await page.mouse.up();await settle();};
  const off=await sample();
  assert.deepEqual(off.color,[105,105,110]);
  await start(off);
  await page.mouse.move(off.x+6,off.y);
  const partial=await sample();
  assert.equal(partial.x,off.x+6);
  assert(partial.color[0]<105 && partial.color[0]>52 && partial.color[1]>105 && partial.color[1]<199);
  await release();
  assert.deepEqual(await sample(),off);
  assert.deepEqual(await changes(),[]);

  await start(off);
  await page.mouse.move(off.x+16,off.y);
  const on=await sample();
  assert.deepEqual(on.color,[52,199,89]);
  await page.mouse.move(off.x+110,off.y);
  const stretched=await sample();
  assert(Math.abs(stretched.left-off.left)<.01);
  assert(stretched.w>off.w*1.05 && stretched.w<=off.w*1.09);
  assert(stretched.h<off.h*.97 && stretched.h>=off.h*.94);
  assert.deepEqual(await changes(),[]);
  await page.mouse.up();
  assert(await track.evaluate(el=>el.getAnimations().some(a=>a.transitionProperty==='transform')));
  await settle();
  assert.deepEqual(await sample(),on);
  assert.deepEqual(await changes(),[true]);

  await start(on);
  await page.mouse.move(on.x-10,on.y);
  assert.deepEqual(await sample(),partial);
  await page.mouse.move(on.x-100,on.y);
  const reverse=await sample();
  assert(Math.abs(reverse.right-off.right)<.01);
  assert(reverse.w>off.w && reverse.h<off.h);
  assert.deepEqual(reverse.color,off.color);
  assert.deepEqual(await changes(),[true]);
  await release();
  assert.deepEqual(await sample(),off);
  assert.deepEqual(await changes(),[true,false]);
  await start(off);
  await page.mouse.move(on.x,on.y);
  await page.keyboard.press('Escape');
  await release();
  assert.deepEqual(await sample(),off);
  assert.deepEqual(await changes(),[true,false]);

  await track.click();
  assert(await track.evaluate(el=>el.getAnimations().some(a=>a.transitionProperty==='--share-progress' &&
    a.effect.getTiming().duration===250)));
  await settle();
  assert.deepEqual(await sample(),on);
  await page.locator('#shareToggle').press('Space');
  await settle();
  assert.deepEqual(await sample(),off);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('#shareToggle').press('Enter');
  assert.deepEqual(await sample(),on);
  assert.equal(await track.evaluate(el=>el.getAnimations().length),0);
  await track.click();
  assert.deepEqual(await sample(),off);
  await page.emulateMedia({reducedMotion:'no-preference'});
  const calls=await changes();
  assert.deepEqual(calls,[true,false,true,false,true,false]);
  return calls.length;
}
async function checkCopyMotion(page){
  const button=page.locator('#copy');
  const before=await button.boundingBox();
  const sample=async entering=>button.evaluate(async(el,entering)=>{
    const motion=()=>el.getAnimations({subtree:true});
    const transitions=motion();
    for(const a of transitions){a.pause();a.currentTime=110;}
    const original=getComputedStyle(el.firstElementChild),note=getComputedStyle(el.lastElementChild);
    const result={original:+original.opacity,note:+note.opacity,
      y:[original,note].map(s=>new DOMMatrix(s.transform).m42)};
    if(entering)await el.onclick();
    result.continued=motion().length>0 && motion().every(a=>transitions.includes(a));
    for(const a of transitions)a.finish();
    return result;
  },entering);
  await button.click();
  for(const entering of [true,false]){
    if(!entering)await page.waitForFunction(()=>document.getElementById('copy').textContent==='127.0.0.1:11434');
    assert.deepEqual(await button.boundingBox(),before);
    const atHalf=await sample(entering);
    assert(atHalf.continued && atHalf.original>0 && atHalf.original<.5 && atHalf.note>0 && atHalf.note<.5);
    assert(atHalf.y[0]<0 && atHalf.y[1]>0);
    assert.equal(await button.textContent(),entering?'已复制':'127.0.0.1:11434');
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await button.click();
  assert.equal(await button.textContent(),'已复制');
  assert.equal(await button.evaluate(el=>el.getAnimations({subtree:true}).length),0);
  await page.evaluate(()=>window.setState({endpoint:'http://127.0.0.1:11435'}));
  assert.equal(await button.textContent(),'127.0.0.1:11435');
  await page.evaluate(()=>window.setState({endpoint:'http://127.0.0.1:11434'}));
  await page.emulateMedia({reducedMotion:'no-preference'});
}
async function checkStableLabels(page){
  const result=await page.evaluate(async()=>{
    const get=id=>document.getElementById(id);
    const appearance=el=>{
      const {color,opacity,backgroundImage}=getComputedStyle(el);
      const {x,y,width,height}=el.getBoundingClientRect();
      return {color,opacity,backgroundImage,x,y,width,height};
    };
    const stableFields=()=>['model','contextControl','copy'].map(id=>appearance(get(id)));
    const action=()=>[get('phase').textContent,get('toggle').textContent,appearance(get('toggle'))];
    const phase=name=>window.setState({phase:name});
    const fields=[stableFields()];
    phase('starting');
    const starting=action();
    fields.push(stableFields());
    const mutations=new MutationObserver(()=>{});
    for(const el of [get('phase'),get('toggle').querySelector('span')])mutations.observe(el,{childList:true});
    phase('loading');
    const loading=action(),rewrites=mutations.takeRecords().length;
    mutations.disconnect();
    fields.push(stableFields());
    phase('ready');
    fields.push(stableFields());
    const ready=action();
    phase('stopping');
    const short=action(),disabled=get('toggle').disabled;
    phase('off');
    await new Promise(r=>setTimeout(r,340));
    const off=action();
    phase('ready');
    phase('stopping');
    await new Promise(r=>setTimeout(r,340));
    const long=action();
    phase('off');
    window.notify('sharePanel');
    const shareFields=()=>[document.querySelector('#shareToggle .title'),
      ...document.querySelectorAll('#shareFields .row,#shareFields button')].map(appearance);
    const shared=[shareFields()];
    window.setState({shareEnabled:true,shareBusy:true});
    shared.push(shareFields());
    phase('starting');
    const statuses=[get('shareModel').textContent];
    for(const next of ['loading','ready']){phase(next);statuses.push(get('shareModel').textContent);}
    window.setState({sharing:true,shareBusy:false,shareURL:'http://192.168.1.123:12345/v1',shareModel:'test'});
    statuses.push(get('shareModel').textContent);
    shared.push(shareFields());
    await get('shareURL').onclick();
    mutations.observe(get('shareURL'),{childList:true});
    get('shareToggle').click();
    const clearWrites=mutations.takeRecords().length;
    mutations.disconnect();
    const cleared=Array.from(document.querySelectorAll('#shareFields button'),b=>[b.disabled,b.textContent,b.title]);
    return {fields,starting,loading,rewrites,ready,short,disabled,off,long,shared,statuses,clearWrites,cleared};
  });
  for(const fields of [result.fields,result.shared])for(const value of fields)assert.deepEqual(value,fields[0]);
  assert.deepEqual(result.starting.slice(0,2),['加载中','加载中']);
  assert.deepEqual(result.starting,result.loading);
  assert.equal(result.rewrites,0);
  assert.deepEqual(result.ready,result.short);
  assert(result.disabled);
  assert.deepEqual(result.off.slice(0,2),['已停止','启动模型']);
  assert.deepEqual(result.long.slice(0,2),['正在停止','正在停止']);
  assert.deepEqual(result.statuses,['加载中','加载中','加载中','test']);
  assert.equal(result.clearWrites,1);
  assert.deepEqual(result.cleared,Array(3).fill([true,'—','']));
}
async function checkUsageUpdates(browser,url){
  const page=await browser.newPage({viewport:{width:390,height:370},locale:'zh-CN'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(preload);
  const now=new Date(2026,11,24,10);
  await page.clock.install({time:now});
  await page.clock.pauseAt(new Date(now.getTime()+1000));
  await page.goto(url);
  const {report}=require('../Windows/usage.cjs');
  const data=calls=>({periods:[0,1,2].map(i=>report([{day:'2026-12-24',source:'chat',
    values:{calls,reported:calls,input:calls*1e6,output:0,cache:0,timedTokens:0,seconds:0}}],i,now))});
  const totals=calls=>page.evaluate(t=>{window.totals=t;},data(calls));
  const polls=()=>page.evaluate(()=>window.calls.filter(([name])=>name==='usage').map(([,force])=>force));
  const sum=()=>page.textContent('#tokenSum');
  const hidden=value=>page.evaluate(value=>{
    Object.defineProperty(document,'hidden',{configurable:true,value});
    document.dispatchEvent(new Event('visibilitychange'));
  },value);
  await totals(1);
  await page.clock.fastForward(59999);
  assert.deepEqual(await polls(),[]);
  await page.clock.fastForward(1);
  assert.deepEqual(await polls(),[false]);
  assert.equal(await page.locator('#usageRows .usageRow').count(),0);
  await page.evaluate(()=>window.notify('usagePanel'));
  assert.equal(await sum(),'1.00');
  assert.deepEqual(await polls(),[false,false]);
  await page.evaluate(()=>{window.firstRow=document.querySelector('#usageRows .usageRow');});
  await page.clock.fastForward(3000);
  assert.equal(await page.evaluate(()=>window.firstRow.isConnected),true);
  await totals(2);
  await page.clock.fastForward(2999);
  assert.equal(await sum(),'1.00');
  await page.clock.fastForward(1);
  assert.equal(await sum(),'2.00');
  assert.equal(await page.locator('#refreshUsage').evaluate(el=>el.disabled || el.getAnimations({subtree:true}).length>0),false);
  await hidden(true);
  await totals(3);
  await page.clock.fastForward(59999);
  assert.equal((await polls()).length,4);
  await page.clock.fastForward(1);
  assert.equal((await polls()).length,5);
  assert.equal(await sum(),'2.00');
  await totals(4);
  await hidden(false);
  assert.equal(await sum(),'4.00');
  assert.deepEqual(await polls(),Array(6).fill(false));
  await page.evaluate(()=>{window.delayUsage=true;});
  await page.clock.fastForward(3000);
  await totals(5);
  await page.evaluate(async old=>{
    window.delayUsage=false;
    await window.glimmer.invoke('select','g');
    window.releaseUsage(old);
  },data(99));
  assert.equal(await sum(),'5.00');
  assert.equal(await page.locator('#usageRows .usageName').last().textContent(),'Gemma-4-Q4_K_M');
  await page.evaluate(()=>document.getElementById('refreshUsage').click());
  assert.equal((await polls()).at(-1),true);
  await page.evaluate(()=>document.getElementById('dismissUsage').click());
  const before=(await polls()).length;
  await page.clock.fastForward(59999);
  assert.equal((await polls()).length,before);
  await page.clock.fastForward(1);
  assert.equal((await polls()).length,before+1);
  assert.deepEqual(errors,[]);
  await page.close();
}
async function run(){
  const root=path.join(__dirname,'..');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-web-'));
  const browser=await chromium.launch({channel:'chromium',ignoreDefaultArgs:['--hide-scrollbars']});
  try {
    for(const f of ['index.html','style.css','renderer.js'])fs.copyFileSync(path.join(root,'Windows',f),path.join(tmp,f));
    fs.cpSync(path.join(root,'Resources','Lucide'),path.join(tmp,'Lucide'),{recursive:true});
    for(const f of ['Icon.png','Share.svg','Usage.svg','ChironGoRoundTCVF.ttf'])fs.copyFileSync(path.join(root,'Resources',f),path.join(tmp,f));
    await checkUsageUpdates(browser,pathToFileURL(path.join(tmp,'index.html')).href);
    const page=await browser.newPage({viewport:{width:390,height:370},locale:'zh-CN',deviceScaleFactor:2});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
    page.setDefaultTimeout(4000);
    await page.addInitScript(preload);
    await page.goto(pathToFileURL(path.join(tmp,'index.html')).href);
    assert(await page.locator('html,body,#sizes,#turns,#list,#message,#usageRows,#sharePanel,#error span')
      .evaluateAll(elements=>elements.every(el=>getComputedStyle(el).scrollbarWidth==='none')));
    const view=async name=>{
      const height=await page.evaluate(()=>window.resizeTarget);
      await page.setViewportSize({width:390,height});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=390 && document.documentElement.scrollHeight<=innerHeight));
      if(process.env.UI_OUTPUT){
        fs.mkdirSync(process.env.UI_OUTPUT,{recursive:true});
        await page.screenshot({path:path.join(process.env.UI_OUTPUT,name+'.png')});
      }
    };
    // Press, hold through any CSS transition, then release outside without triggering the action.
    const stablePress=async selector=>{
      const control=page.locator(selector);
      await control.hover();
      const before=await control.screenshot();
      await page.mouse.down();
      try {
        await page.waitForTimeout(150);
        assert(await control.evaluate(el=>el.matches(':active')),selector+' was not pressed');
        assert(before.equals(await control.screenshot()),selector+' changed appearance while pressed');
      } finally {
        await page.mouse.move(4,210);
        await page.mouse.up();
      }
    };
    await page.waitForFunction(()=>window.resizeTarget && window.calls.length>1);
    await page.waitForTimeout(340);
    await checkStableLabels(page);
    await page.reload();
    await page.waitForFunction(()=>window.resizeTarget && window.calls.length>1);
    await page.waitForTimeout(340);
    await view('main');
    assert.deepEqual(await page.locator('#badges > span').allTextContents(),['Ollama','NVFP4','DFlash2']);
    const normalModel=await page.evaluate(async()=>(await window.glimmer.invoke('state')).selected);
    const showBadges=badges=>page.evaluate(selected=>window.setState({selected}),{...normalModel,title:'示例模型',badges});
    const demo=['GGUF','Q4_K_M','MoE','Flash Attention','KV Cache','GPU Offload','RoPE'];
    await showBadges(demo);
    await page.hover('#badges .badgeMark');
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),[...demo.slice(0,3),'···']);
    assert.equal(await page.locator('#badges [role="tooltip"],#badges [title],#badges [tabindex]').count(),0);
    await view('overflow');
    await showBadges(['GGUF','W'.repeat(45),'DFlash2']);
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),['GGUF','DFlash2','···']);
    assert(await page.locator('#badges').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.evaluate(selected=>window.setState({selected}),normalModel);
    assert.equal(await page.evaluate(()=>window.calls.filter(([name])=>name==='scan').length),0);
    assert(await page.evaluate(async()=>{
      await document.fonts.ready;
      const loaded=[...document.fonts].some(face=>face.family.includes('Chiron GoRound TC VF') && face.status==='loaded');
      return loaded && [...document.querySelectorAll('h1,#model,#copy,#message,#usagePanel,#sharePanel,#search')]
        .every(el=>getComputedStyle(el).fontFamily.startsWith('"Chiron GoRound TC VF"'));
    }),'Glimmer must load its bundled variable font');
    assert.equal(await page.title(),'Glimmer');
    assert.equal(await page.textContent('h1'),'GLIMMER');
    assert.equal(await page.textContent('.brand'),'智能助手启动器');
    const textLeft=selector=>page.locator(selector).evaluate(el=>{
      const range=document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().left;
    });
    assert.equal(await textLeft('h1'),await textLeft('.brand'));
    const iconFrame=await page.locator('#appIcon').boundingBox();
    const homeHeight=await page.evaluate(()=>window.resizeTarget);
    assert.equal(await page.textContent('#settings'),'设置');
    assert.equal(await page.getAttribute('#settings img','src'),'Lucide/settings.svg');
    await stablePress('#settings');
    await page.click('#settings');
    assert(await page.isVisible('#shortcuts') && await page.isHidden('#settings'));
    await page.click('#appIcon');
    assert(await page.isVisible('#settings') && await page.isHidden('#shortcuts'));
    await stablePress('#appIcon');
    await page.click('#appIcon');
    await view('shortcuts');
    assert.deepEqual(await page.locator('#appIcon').boundingBox(),iconFrame);
    assert.equal(await page.getAttribute('#appIcon','aria-expanded'),'true');
    assert(await page.isHidden('#model') && await page.isHidden('#status'));
    assert.deepEqual(await page.locator('#shortcuts strong').allTextContents(),['网络共享','用量统计']);
    assert(await page.locator('#shortcuts img').evaluateAll(images=>images.length===2 && images.every(img=>img.naturalWidth>0)));
    assert.equal(await page.evaluate(()=>window.resizeTarget),homeHeight);
    // SVG gradients can re-rasterize with one-bit differences. Compare the text area.
    await stablePress('#showShare span');
    await page.click('#showShare');
    assert(await page.isVisible('#sharePanel') && await page.isHidden('#shortcuts'));
    assert(!await page.evaluate(()=>window.calls.some(([op])=>op==='share')));
    await page.keyboard.press('Escape');
    assert(await page.isVisible('#status') && await page.locator('#appIcon:focus').count());
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert(await page.isVisible('#usagePanel') && await page.isHidden('#shortcuts'));
    await page.click('#dismissUsage');
    for (const action of ['#dismissShortcuts','#appIcon','Escape']) {
      await page.click('#appIcon');
      if(action==='Escape')await page.keyboard.press('Escape');
      else await page.click(action);
      assert.equal(await page.getAttribute('#appIcon','aria-expanded'),'false');
      assert(await page.isVisible('#model'));
    }
    for (const event of ['browse','sharePanel','usagePanel']) {
      await page.click('#appIcon');
      await page.evaluate(event=>window.notify(event),event);
      assert(await page.isHidden('#shortcuts'));
      assert(await page.isVisible(event==='browse'?'#picker':'#'+event));
      await page.keyboard.press('Escape');
      assert(await page.isVisible('#model'));
    }
    await stablePress('#model');
    assert(await page.locator('.actions img').evaluateAll(images=>images.length===5 && images.every(img=>img.naturalWidth>0)));
    assert(await page.isVisible('#toggle .play') && await page.isHidden('#toggle svg'));
    await stablePress('#toggle');
    const before=await page.locator('#toggle').screenshot();
    const refreshMotion=selector=>page.locator(selector+' svg').evaluate(svg=>svg.getAnimations().map(({effect})=>[
      effect.getTiming().duration,effect.getTiming().easing,effect.getKeyframes().map(f=>f.transform)
    ]));
    await page.click('main .refresh');
    const spin=await refreshMotion('main .refresh');
    assert.deepEqual(spin,[[480,'ease-in-out',['rotate(0turn)','rotate(1turn)']]]);
    assert.equal(await page.textContent('#model'),'Qwen4  35B-A3B');
    assert.deepEqual(before,await page.locator('#toggle').screenshot());
    await page.mouse.move(4,210);
    const idle = await page.locator('#toggle').screenshot();
    await page.hover('#toggle');
    assert.deepEqual(idle,await page.locator('#toggle').screenshot());
    assert.equal(await page.locator('select,#contextControl svg').count(),0);
    const initialHeight=await page.evaluate(()=>window.resizeTarget);
    await page.evaluate(()=>Promise.all(document.getAnimations().map(animation=>animation.finished)));
    await stablePress('#contextControl');
    await page.click('#contextControl');
    await view('context');
    assert.equal(await page.textContent('#contextTitle'),'上下文');
    const sizes=page.locator('#sizes button');
    assert.deepEqual(await sizes.allTextContents(),['8K最小档位','16K轻量档位','32K标准档位','64K扩展档位']);
    const cells=await sizes.evaluateAll(rows=>rows.map(el=>{
      const {x,y,width,height}=el.getBoundingClientRect();
      return {x,y,width,height,layers:el.querySelector('.contextStack').childElementCount};
    }));
    assert.deepEqual(cells.map(c=>c.layers),[1,2,3,4]);
    assert.equal(cells[0].height,112);
    const grid=page.locator('#sizes');
    assert(await grid.evaluate(el=>el.clientHeight===el.scrollHeight));
    for(const [i,c] of cells.entries()){
      assert.equal(c.width,cells[0].width);
      assert.equal(c.height,cells[0].height);
      assert.equal(c.x,cells[0].x+(i%2)*(c.width+12));
      assert.equal(c.y,cells[0].y+Math.floor(i/2)*(c.height+12));
    }
    assert.equal(await page.locator('#sizes .check').count(),1);
    await stablePress('#sizes button:first-child');
    await page.click('#dismissContext');
    await page.click('#contextControl');
    for(const [key,index] of [['ArrowRight',3],['ArrowUp',1],['ArrowLeft',0],['ArrowDown',2]]){
      await page.keyboard.press(key);
      assert(await sizes.nth(index).evaluate(el=>el===document.activeElement));
    }
    await page.keyboard.press('Escape');
    assert.equal(await page.textContent('#contextText'),'32K');
    assert.equal(await page.evaluate(()=>window.calls.filter(([k])=>k==='context').length),0);
    for(const size of [8,32,64,16]){
      const previous=await page.textContent('#contextText');
      await page.click('#contextControl');
      assert.equal(await page.textContent('#sizes [aria-pressed=true] .sizeValue'),previous);
      await page.getByRole('button',{name:new RegExp('^'+size+'K')}).click();
      assert(await page.isHidden('#contextPicker'));
      assert.equal(await page.textContent('#contextText'),size+'K');
      const box=await page.locator('#contextControl').boundingBox();
      const digit=await page.locator('#contextText').boundingBox();
      assert.equal(box.width,80);
      assert.equal(box.height,26);
      assert(Math.abs(digit.x+digit.width/2-(box.x+box.width/2)) < 0.02);
      assert.equal(digit.y+digit.height/2,box.y+box.height/2);
      assert.equal(await page.evaluate(()=>window.resizeTarget),initialHeight);
    }
    const sizesFor=async (contextOptions,context)=>page.evaluate(({contextOptions,context})=>{
      const selected={...window.currentModel,maxContext:contextOptions.at(-1)*1024};
      window.setState({selected,contextOptions,context});
    },{contextOptions,context});
    await page.evaluate(async()=>{window.currentModel=(await window.glimmer.invoke('state')).selected;});
    await sizesFor([8,16,32,64,128,256,512,1024],32);
    await page.click('#contextControl');
    assert.equal(await page.textContent('#contextLimit'),'最高 1M');
    assert.equal(await sizes.count(),8);
    const labels=await page.locator('.contextCaption span:last-child').allTextContents();
    assert.deepEqual(labels,['最小档位','轻量档位','标准档位','扩展档位','加长档位','超长档位','超大档位','最大档位']);
    assert(labels.every(label=>[...label].length===4));
    assert.equal(await grid.evaluate(el=>el.scrollHeight-2*el.clientHeight),12);
    const header=await page.locator('#contextTitle').boundingBox();
    const badge=await page.locator('#contextLimit').boundingBox();
    assert.equal(header.height,26);
    assert.equal(badge.x,header.x+header.width+10);
    assert(Math.abs((badge.y+badge.height/2)-(header.y+header.height/2))<.1);
    const left=await sizes.nth(0).boundingBox(), right=await sizes.nth(1).boundingBox();
    assert.equal(left.x,header.x);
    assert.equal(left.y,header.y+header.height+20);
    assert.equal(390-right.x-right.width,left.x);
    assert(await grid.evaluate(el=>el.clientWidth===el.offsetWidth && el.clientWidth===el.firstElementChild.offsetWidth));
    await view('context-first');
    const entries=(top,area=grid)=>area.evaluate((el,top)=>{
      if(top!==null){
        el.scrollTop=top;
        el.dispatchEvent(new Event('scroll'));
      }
      return el.getAnimations({subtree:true}).map(({effect})=>{
        const start=effect.getKeyframes()[0];
        return [effect.getTiming().duration,start.opacity,start.transform];
      });
    },top);
    assert.deepEqual(await entries(null),[]);
    assert.deepEqual(await entries(40),Array(2).fill([300,'0','translateY(16px)']));
    assert.deepEqual((await entries(248)).filter(([ms])=>ms===100),Array(2).fill([100,'0.8',undefined]));
    await page.waitForTimeout(160);
    assert.deepEqual(await entries(208),Array(2).fill([300,'0','translateY(-16px)']));
    await grid.evaluate(el=>el.getAnimations({subtree:true}).forEach(a=>a.finish()));
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.deepEqual(await entries(0),[]);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await grid.hover();
    await page.mouse.wheel(0,600);
    await page.waitForFunction(()=>{const el=document.getElementById('sizes');return el.scrollTop+el.clientHeight===el.scrollHeight;});
    assert.deepEqual(await page.locator('#contextTitle').boundingBox(),header);
    await sizes.nth(7).click();
    assert.equal(await page.textContent('#contextText'),'1M');
    await page.click('#contextControl');
    assert(await sizes.nth(7).evaluate(el=>el===document.activeElement && el.getBoundingClientRect().bottom<=el.closest('#sizes').getBoundingClientRect().bottom));
    await view('context-last');
    assert.deepEqual(await entries(null),[]);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    assert(await sizes.nth(3).evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Escape');
    await sizesFor([8,16,32,64,98000/1024],64);
    await page.click('#contextControl');
    assert.equal(await sizes.nth(4).textContent(),'98000最大档位');
    const scrollHeight=await grid.evaluate(el=>el.scrollHeight);
    assert.deepEqual(await entries(40),[[300,'0','translateY(16px)']]);
    assert.equal(await grid.evaluate(el=>el.scrollHeight),scrollHeight);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    assert(await sizes.nth(4).evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#contextText'),'98000');
    await sizesFor([4],4);
    await page.click('#contextControl');
    assert.equal(await sizes.count(),1);
    assert.equal(await sizes.first().textContent(),'4K最大档位');
    assert(await grid.evaluate(el=>el.clientHeight===el.scrollHeight && el.scrollTop===0));
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.setState({selected:window.currentModel,contextOptions:[8,16,32,64],context:16}));
    await page.click('#contextControl');
    await page.evaluate(()=>window.notify('browse'));
    assert(await page.isVisible('#picker'));
    assert(await page.isHidden('#contextPicker'));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#i-copy, #copy svg, #shareFields svg').count(),0);
    const {report}=require('../Windows/usage.cjs');
    const now=new Date(2026,11,24);
    const records=[{day:'2026-12-23',model:'qwen4:35b-a3b-dflash2-nvfp4',source:'opencode',
      values:{calls:80,reported:80,input:165000,output:115000,cache:800000,timedTokens:60000,seconds:500}}];
    const totals=()=>({periods:[0,1,2].map(i=>report(records,i,now))});
    const updateUsage=t=>page.evaluate(data=>{window.totals=data;window.notify('usageChanged');},t);
    const arcs=page.locator('#usageRing [visibility="visible"]');
    const usageRows=page.locator('#usageRows');
    const rowCalls=usageRows.locator('.usageRow span:nth-child(2)');
    const rowTotals=usageRows.locator('.usageRow span:last-child');
    const settlePeriod=()=>page.waitForFunction(()=>{
      const bar=document.getElementById('usagePeriod');
      return !bar.classList.contains('pressing') && !bar.getAnimations({subtree:true}).length;
    });
    const checkColumns=async()=>{
      assert(await page.locator('#usageHeadline,#usageRows,#tokenParts b,.usageRow span:not(:first-child)').evaluateAll(
        cells=>cells.every(el=>el.scrollWidth<=el.clientWidth+1)),'用量数字不能溢出');
      const columns=await page.locator('.usageRow').evaluateAll(rows=>rows.map(row=>
        [...row.children].slice(1).map(el=>el.getBoundingClientRect().right)));
      for(const row of columns.slice(1))assert.deepEqual(row,columns[0]);
      const ring=await page.locator('#usageDial').boundingBox();
      const cache=await page.locator('#cacheSum').boundingBox();
      assert(Math.abs(ring.x+ring.width/2-cache.x-cache.width/2)<1);
    };
    await page.evaluate(t=>{window.totals=t;window.notify('usagePanel');},totals());
    assert(await page.isVisible('#usagePanel'));
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    assert.equal((await page.textContent('#usageDial')).trim(),'');
    assert.equal(await arcs.count(),0);
    assert.deepEqual(await rowCalls.allTextContents(),['00','00','00']);
    assert.deepEqual(await rowTotals.allTextContents(),['0.00 M','0.00 M','0.00 M']);
    const checkSpeedMark=async mark=>{
      assert.equal(await page.textContent('#speedMark'),mark);
      const [icon,symbol,value]=await page.locator('#usageHeadline > span > :visible').evaluateAll(
        items=>items.map(el=>el.getBoundingClientRect()));
      assert(Math.abs((symbol.left-icon.right)-(value.left-symbol.right))<.5);
    };
    await checkSpeedMark('—');
    await view('usage-empty');
    const bar=page.locator('#usagePeriod');
    const barBox=await bar.boundingBox(), px=barBox.x+38, py=barBox.y+14;
    await page.mouse.move(px,py);
    await page.mouse.down();
    await page.waitForTimeout(370);
    assert.equal(await bar.evaluate(el=>getComputedStyle(el).scale),'1.018');
    await page.mouse.move(px+11,py);
    assert.equal(await bar.locator('.preview').textContent(),'今日','从右侧按下后保持初始偏移');
    await page.mouse.move(px+45,py);
    assert.equal(await bar.locator('.preview').textContent(),'本月');
    assert.equal(await page.textContent('#tokenSum'),'0.00','拖动仅预览');
    await page.mouse.move(px+45,py+92);
    await page.mouse.up();
    assert.equal(await page.textContent('#tokenSum'),'1.08','在栏外松开也提交');
    await settlePeriod();
    assert.equal(await bar.evaluate(el=>getComputedStyle(el).scale),'1');
    await bar.locator('button').first().press('Enter');
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    await page.getByRole('button',{name:'本月'}).click();
    assert.equal(await page.textContent('#tokenSum'),'1.08');
    assert.equal(await page.getAttribute('#tokenSum','title'),'1,080,000 Token');
    await checkSpeedMark('≈');
    assert.equal(await page.textContent('#usageSpeed'),'120.0');
    await page.getByRole('button',{name:'累计'}).click();
    await page.click('#refreshUsage');
    assert.deepEqual(await refreshMotion('#refreshUsage'),spin);
    assert.deepEqual(await page.locator('#tokenParts b').allTextContents(),['0.17 M','0.12 M','0.80 M']);
    assert.equal(await page.textContent('#tokenUnit'),'M Token');
    assert.equal(await page.getAttribute('#usageDial','aria-label'),'用量分布，80 次调用');
    const parts=await page.locator('#tokenParts div').evaluateAll(els=>els.map(el=>[
      el.firstChild.data,getComputedStyle(el).color,getComputedStyle(el.firstElementChild).color,getComputedStyle(el,'::before').content]));
    assert.deepEqual(parts.map(p=>p[0]),['输入','输出','命中']);
    assert(parts.every(([,a,b,dot])=>a===b && dot==='none'));
    assert.deepEqual(parts.map(p=>p[1]),await page.locator('#usageRing circle').evaluateAll(els=>els.map(el=>getComputedStyle(el).stroke)));
    assert.equal(await arcs.count(),3);
    assert.equal(await page.locator('.usageHeader').count(),1);
    assert.deepEqual(await usageRows.locator('.usageName img').evaluateAll(async images=>Promise.all(images.map(async img=>{
      await img.decode();
      return img.getAttribute('src');
    }))),['Lucide/monitor.svg','Lucide/globe.svg','Lucide/box.svg']);
    assert.deepEqual(await usageRows.locator('.usageName').allTextContents(),['本机','网络','Qwen4  35B-A3B']);
    assert.deepEqual(await rowTotals.allTextContents(),['1.08 M','0.00 M','1.08 M']);
    assert.equal(await page.textContent('.usageHeader span:last-child'),'用量');
    assert(!/OpenCode|局域网/.test(await page.innerHTML('#usagePanel')));
    assert(await usageRows.evaluate(el=>el.scrollHeight===el.clientHeight));
    await checkColumns();
    await settlePeriod();
    await view('usage');
    records.push({day:'2026-12-24',model:records[0].model,source:'lan',values:{
      calls:1,reported:1,input:10,output:15,cache:20,timedTokens:15,seconds:0.5}});
    await updateUsage(totals());
    assert.equal(await page.getAttribute('#tokenSum','title'),'1,080,045 Token');
    await page.getByRole('button',{name:'今日'}).click();
    assert(await page.isHidden('#speedMark'));
    assert.equal(await page.textContent('#usageSpeed'),'30.0');
    assert.deepEqual(await rowCalls.allTextContents(),['00','01','01']);
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'45 Token');
    assert.equal(await page.textContent('#inputSum'),'0.00 M');
    assert.equal(await page.evaluate(()=>window.resizeTarget),initialHeight);
    const longName='超长模型名称'.repeat(8);
    const record={day:'2026-12-24',model:longName,source:'local',values:{
      calls:1234567,reported:1234567,input:123456789012,output:0,cache:0,timedTokens:0,seconds:0}};
    const single=report([record],0,now);
    const beforeLoad=await page.evaluate(({longName,single})=>{
      window.totals={periods:[single]};
      window.setState({selected:{id:'extra',name:longName,title:longName}});
      return document.querySelector('#tokenSum').title;
    },{longName,single});
    assert.equal(beforeLoad,'0 Token');
    assert.equal(await arcs.count(),1);
    assert.equal(await arcs.first().getAttribute('stroke-dasharray'),'none');
    assert.equal(await rowCalls.first().textContent(),'1,234,567');
    assert.equal(await page.textContent('#tokenSum'),'123.46');
    assert.equal(await page.textContent('#tokenUnit'),'B Token');
    assert.equal(await page.getAttribute('#tokenSum','title'),'123,456,789,012 Token');
    assert.equal(await usageRows.locator('.usageRow').last().getAttribute('title'),longName);
    await checkColumns();
    const mix=report([record,{...record,source:'lan',values:{...record.values,calls:1,reported:1,input:0,output:600000000,cache:100000000}}],0,now);
    await updateUsage({periods:[mix]});
    assert.deepEqual(await rowTotals.allTextContents(),['123.46 B','700.00 M','124.16 B']);
    assert.deepEqual(await arcs.evaluateAll(els=>els.map(el=>[getComputedStyle(el).strokeLinecap,
      getComputedStyle(el).strokeWidth,parseFloat(el.getAttribute('stroke-dasharray'))===0])),
      [['round','7px',false],['round','7px',true],['round','7px',true]]);
    await checkColumns();
    const detailHeader=await page.locator('.usageHeader').boundingBox();
    await settlePeriod();
    await view('usage-large');
    for (const [input,result] of [[999994999,'999.99 M'],[999995000,'1.00 B'],[1000000000,'1.00 B'],
      [123456789123456,'123,456.79 B'],[1500000000000000,'1,500,000.00 B'],[1e18,'1,000,000,000.00 B']]) {
      const extreme=report([{...record,values:{...record.values,calls:123456789,reported:123456789,input}}],0,now);
      await updateUsage({periods:[extreme]});
      assert.equal(await rowTotals.first().textContent(),result);
      assert.equal(await rowCalls.first().textContent(),'1.23亿');
      assert.equal(await rowCalls.first().getAttribute('title'),'123,456,789 次调用');
      await checkColumns();
      if (input===1e18) await view('usage-extreme');
    }
    const missing=report([{...record,values:{...record.values,input:0,reported:0}}],0,now);
    await updateUsage({periods:[missing],failed:true,unavailable:true});
    assert.equal(await page.textContent('#tokenSum'),'—');
    assert.equal(await arcs.count(),0);
    assert.equal(await usageRows.locator('.usageNotice').count(),3);
    assert(!/OpenCode/.test(await page.innerHTML('#usagePanel')));
    assert(await usageRows.evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>0;}));
    assert.deepEqual(await page.locator('.usageHeader').boundingBox(),detailHeader);
    await page.evaluate(empty=>{window.totals={periods:[empty]};window.setState({selected:null});},report([],0,now));
    assert.equal(await page.textContent('.usageEmpty'),'未选择模型');
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    await page.evaluate(t=>{window.totals=t;window.setState({selected:window.currentModel});},totals());
    assert.equal(await page.getAttribute('#tokenSum','title'),'45 Token');
    assert.deepEqual(await rowCalls.allTextContents(),['00','01','01']);
    await page.keyboard.press('Escape');
    assert(await page.isHidden('#usagePanel'));
    await page.click('#contextControl');
    await page.evaluate(()=>window.notify('usagePanel'));
    assert(await page.isHidden('#contextPicker'));
    await page.click('#dismissUsage');
    assert(await page.isHidden('#usagePanel'));
    await checkCopyMotion(page);
    assert(await page.evaluate(()=>window.calls.some(([op,val])=>op==='copy'&&val==='http://127.0.0.1:11434')));
    await page.click('#model');
    assert.equal(await page.getAttribute('#search','placeholder'),null);
    assert.equal(await page.textContent('.entry.current .capabilities'),'文本 · 视觉 · 工具 · 思考');
    await view('picker');
    const savedModels=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    for (const n of [1,12,128]) {
      await page.evaluate(({models,n})=>window.setState({models:Array.from({length:n},(_,i)=>({...models[0],id:'test'+i}))}),{models:savedModels,n});
      assert.equal(await page.textContent('#count'),String(n));
      await view('picker'+n);
    }
    await page.evaluate(models=>window.setState({models}),savedModels);
    await page.fill('#search','视觉');
    assert.equal(await page.locator('.entry').count(),1);
    await page.fill('#search','');
    const models=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    await page.evaluate(models=>window.setState({models:[...models,...Array.from({length:10},(_,i)=>({...models[0],id:'test'+i}))]}),models);
    const list=page.locator('#list');
    const enter=await list.evaluate(el=>[...el.firstElementChild.children].find(c=>c.offsetTop>=el.clientHeight).offsetTop-el.clientHeight+12);
    assert.equal((await entries(enter,list)).length,1);
    await page.evaluate(models=>window.setState({models}),models);
    assert.deepEqual(await entries(null,list),[]);
    await stablePress('.entry.current');
    await page.fill('#search','gguf');
    assert.equal(await page.locator('.entry').count(),1);
    await page.locator('#search').dispatchEvent('keydown',{key:'Enter',keyCode:229});
    assert(await page.isVisible('#picker'),'输入法确认候选词时不能切换模型');
    await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#model'),'Gemma-4-Q4_K_M');
    await page.evaluate(()=>window.notify('browse'));
    await page.click('#add');await page.click('#manage');await page.click('.folder button');
    const openShare=()=>page.evaluate(()=>window.notify('sharePanel'));
    await openShare();
    assert(await page.isHidden('#picker'));
    assert(await page.isVisible('#sharePanel'));
    assert.equal(await page.textContent('#shareTitle'),'网络共享');
    assert.equal(await page.locator('#shareNote,#shareStatus').count(),0);
    assert.equal(await page.locator('#shareFields .row').first().evaluate(el=>el.firstChild.textContent),'API 地址');
    assert(await page.isEnabled('#shareToggle'));
    assert(await page.getByRole('switch',{name:'启用共享',exact:true}).isVisible());
    assert(await page.isEnabled('#shareReset'));
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    const resetBox=await page.locator('#shareReset').boundingBox();
    const switchBox=await page.locator('#shareToggle').boundingBox();
    assert(resetBox.x>switchBox.x+switchBox.width);
    assert.equal(resetBox.y+resetBox.height/2,switchBox.y+switchBox.height/2);
    assert.equal(await page.locator('#shareFields button:disabled').count(),3);
    await view('share-off');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'false');
    await stablePress('#shareToggle');
    await stablePress('#shareReset');
    const dragCalls=await checkShareSwitch(page);
    await page.evaluate(()=>window.cancelReset=true);
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    await page.evaluate(()=>{window.cancelReset=false;window.resetError='密钥保存失败。';});
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    assert.equal(await page.textContent('#shareError'),'密钥保存失败。');
    await page.evaluate(()=>window.resetError='');
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'已重置');
    assert(await page.isHidden('#shareError'));
    await page.evaluate(()=>window.setState({shareBusy:true}));
    assert(await page.isDisabled('#shareToggle'));
    await page.evaluate(()=>window.setState({shareBusy:false,shareError:'未找到可用的局域网地址。'}));
    assert.equal(await page.textContent('#shareError'),'未找到可用的局域网地址。');
    await page.click('#shareToggle');
    assert(await page.isHidden('#shareError'));
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.equal(await page.locator('#shareFields button:disabled').count(),3);
    await page.keyboard.press('Escape');
    const choose=async term=>{
      await page.click('#model');
      await page.fill('#search',term);
      await page.keyboard.press('Enter');
      await openShare();
    };
    await choose('qwen');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'false');
    await page.keyboard.press('Escape');
    await choose('gguf');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    await page.evaluate(()=>window.setState({phase:'loading'}));
    assert.equal(await page.textContent('#shareModel'),'加载中');
    assert.equal(await page.locator('#shareFields button:disabled').count(),3);
    await view('share-loading');
    await page.keyboard.press('Escape');
    assert.equal(await page.textContent('#phase'),'加载中');
    assert.equal(await page.textContent('#toggle'),'加载中');
    assert.equal(await page.getAttribute('#toggle','title'),'取消加载');
    await view('loading');
    await page.click('#toggle');
    assert.equal(await page.textContent('#phase'),'已停止');
    await page.click('#toggle');
    assert(await page.isDisabled('#contextControl'));
    assert(await page.isVisible('#toggle .stop') && await page.isHidden('#toggle .play'));
    await view('running');
    const stopLabel = await page.locator('#toggle span').boundingBox();
    await page.waitForFunction(()=>document.getElementById('runtime').textContent==='00:00:01');
    assert.deepEqual(await page.locator('#toggle span').boundingBox(),stopLabel);
    await openShare();
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    assert.equal(await page.textContent('#shareModel'),'Gemma-4-Q4_K_M');
    assert.match(await page.textContent('#shareKeyMask'),/^•+$/);
    assert.equal(await page.evaluate(()=>window.resizeTarget),initialHeight);
    await view('share');
    assert(await page.locator('#sharePanel').evaluate(el=>el.scrollHeight<=el.clientHeight));
    assert(await page.locator('#shareURL span:first-child').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await stablePress('[data-copy="key"]');
    for(const field of ['url','model','key']){
      const button=page.locator('[data-copy="'+field+'"]');
      await button.click();
      assert.equal(await button.textContent(),'已复制');
      await page.evaluate(()=>window.setState({}));
      assert.equal(await button.textContent(),'已复制');
    }
    assert.deepEqual(await page.evaluate(()=>window.calls.filter(([k])=>k==='shareCopy')),
      [['shareCopy','url'],['shareCopy','model'],['shareCopy','key']]);
    await page.waitForFunction(()=>/^•+$/.test(document.getElementById('shareKeyMask').textContent));
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'已重置');
    await page.waitForFunction(()=>document.getElementById('shareReset').textContent==='重置密钥');
    assert.equal(await page.evaluate(()=>window.calls.filter(([op])=>op==='resetShareKey').length),4);
    await page.click('#dismissShare');
    assert(await page.isHidden('#sharePanel'));
    await openShare();
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    await page.click('#shareToggle');
    assert.equal(await page.locator('#shareFields button:disabled').count(),3);
    assert.equal(await page.textContent('#shareURL'),'—');
    assert.deepEqual(await page.evaluate(n=>window.calls.filter(([k])=>k==='share').slice(n),dragCalls),[['share',true],['share',false]]);
    await page.keyboard.press('Escape');
    const focused=()=>page.evaluate(()=>document.activeElement.id);
    const calls=action=>page.evaluate(action=>window.calls.filter(([name])=>name===action).length,action);
    const openChat=async()=>{
      await page.click('#chatToggle');
      await page.waitForFunction(()=>window.resizeTarget>570);
      await page.setViewportSize({width:390,height:await page.evaluate(()=>window.resizeTarget)});
      assert.equal(await focused(),'message');
    };
    const closeChat=async()=>{
      await page.click('#chatToggle');
      await page.waitForFunction(()=>window.resizeTarget<400);
      await page.setViewportSize({width:390,height:await page.evaluate(()=>window.resizeTarget)});
      assert(await page.isHidden('#chat'));
    };
    await openChat();
    await page.evaluate(()=>window.notify('usagePanel'));
    await page.getByRole('button',{name:'累计'}).click();
    await settlePeriod();
    await checkColumns();
    assert.equal((await page.locator('#usageSummary').boundingBox()).height,188);
    assert.equal((await page.locator('#usageDial').boundingBox()).height,90);
    await view('usage-expanded');
    await page.keyboard.press('Escape');
    assert.equal(await focused(),'message');
    assert(await page.isVisible('#chatToggle .collapse') && await page.isHidden('#chatToggle .openChat'));
    await stablePress('#chatToggle');
    await stablePress('#send');
    await page.fill('#message','输入中');
    await page.click('#settings');
    await view('shortcuts-expanded');
    const expandedShare=await page.locator('#showShare').boundingBox();
    const expandedUsage=await page.locator('#showUsage').boundingBox();
    assert.equal(expandedShare.height,expandedUsage.height);
    assert.equal(expandedUsage.y+expandedUsage.height,page.viewportSize().height-23);
    await page.click('#showUsage');
    await page.keyboard.press('Escape');
    assert.equal(await focused(),'message');
    assert.equal(await page.inputValue('#message'),'输入中');
    await openShare();
    await page.click('#shareToggle');
    await page.evaluate(()=>window.setState({phase:'stopping',sharing:false,shareURL:'',shareModel:''}));
    assert(await page.isEnabled('#shareToggle'));
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.equal(await page.textContent('#shareKeyMask'),'—');
    await page.evaluate(()=>window.setState({phase:'ready'}));
    await page.keyboard.press('Escape');
    assert.equal(await focused(),'message');
    await closeChat();
    await openChat();
    assert.equal(await page.inputValue('#message'),'输入中');
    await page.click('#copy');
    await page.locator('#composer').click({position:{x:8,y:8}});
    assert.equal(await focused(),'message');
    await page.fill('#message','<b>测试消息</b>');
    await page.keyboard.press('Shift+Enter');
    assert((await page.inputValue('#message')).endsWith('\n'));
    await page.evaluate(()=>{
      const field=document.querySelector('#message');
      field.dispatchEvent(new CompositionEvent('compositionstart'));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
      field.dispatchEvent(new CompositionEvent('compositionend'));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,bubbles:true}));
    });
    assert.equal(await calls('send'),0);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.bubble b').count(),0);
    assert.equal(await page.locator('.bubble').count(),2);
    await page.fill('#message','下一条草稿');
    await page.keyboard.press('Enter');
    await closeChat();
    await openChat();
    assert.equal(await page.inputValue('#message'),'下一条草稿');
    assert.equal(await calls('send'),1);
    assert.equal(await calls('cancel'),0);
    await page.click('#send');
    assert.equal(await calls('cancel'),1);
    assert.equal(await focused(),'message');
    await view('chat');
    await page.dblclick('#send');
    assert.equal(await calls('send'),2);
    assert.equal(await calls('cancel'),1);
    await page.click('#send');
    assert.equal(await calls('cancel'),2);
    await page.click('#clear');
    assert.equal(await page.locator('.bubble').count(),0);
    assert.equal(await focused(),'message');
    await page.evaluate(()=>window.setState({turns:Array.from({length:20},(_,i)=>({role:'assistant',content:'测试 '+i}))}));
    const turns=page.locator('#turns');
    const end=await turns.evaluate(el=>el.scrollTop);
    assert.deepEqual(await entries(null,turns),[],'自动定位不播放滚动动画');
    assert((await entries(end-50,turns)).length>0,'滚动历史消息时播放入场动画');
    assert.equal(await turns.evaluate(el=>el.scrollHeight-el.clientHeight),end);
    await page.evaluate(()=>window.setState({turns:[]}));
    const history=[{role:'user',content:'第一问'},{role:'assistant',content:'长回复'.repeat(300)}];
    await page.evaluate(turns=>window.setState({turns}),history);
    await page.locator('#turns').evaluate(el=>{el.scrollTop=0;});
    await page.fill('#message','第二问');
    await page.keyboard.press('Enter');
    assert(await page.locator('#turns').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<=1),'发送新消息时应回到底部');
    const stream=[...history,{role:'user',content:'第二问'},{role:'assistant',content:'回复中'}];
    const idleWrites=await page.evaluate(turns=>{
      const log=document.getElementById('turns');
      log.scrollTop=0;
      window.setState({turns});
      const observer=new MutationObserver(()=>{});
      observer.observe(document.body,{attributes:true,childList:true,subtree:true});
      window.setState({});
      const count=observer.takeRecords().length;
      observer.disconnect();
      return count;
    },stream);
    assert.equal(idleWrites,0,'相同状态无需改写界面');
    assert.equal(await page.locator('#turns').evaluate(el=>el.scrollTop),0,'回复更新时应保留阅读位置');
    await closeChat();
    stream.at(-1).content='完成';
    await page.evaluate(turns=>window.setState({turns,generating:false}),stream);
    assert.notEqual(await page.locator('.bubble').last().textContent(),'完成','收起时暂停更新气泡');
    await openChat();
    assert.equal(await page.locator('.bubble').last().textContent(),'完成');
    await page.click('#clear');
    await page.evaluate(()=>{window.failSend=true;});
    await page.fill('#message','草稿内容\n第二行');
    await page.keyboard.press('Enter');
    assert.equal(await page.inputValue('#message'),'草稿内容\n第二行','请求失败且没有回复时应恢复原始草稿');
    await closeChat();
    await page.evaluate(()=>window.setState({borrowed:true,actualContext:8192}));
    assert.equal(await page.textContent('#actual'),'8K');
    assert.equal(await page.textContent('#toggle'),'断开连接');
    await page.click('#toggle');
    await page.evaluate(()=>window.setState({selected:null,models:[],borrowed:false,actualContext:null,error:''}));
    assert(await page.locator('#toggle').isDisabled());
    await openShare();
    assert(await page.isDisabled('#shareToggle'));
    assert(await page.isEnabled('#shareReset'));
    await page.keyboard.press('Escape');
    await page.click('#model');
    assert(await page.locator('.empty').isVisible());
    await page.keyboard.press('Escape');
    await page.click('#minimize');
    await page.click('#close');
    assert(await page.evaluate(()=>['context','cancel','clear','minimize','close','removeFolder'].every(k=>window.calls.some(([op])=>op===k))));
    assert.deepEqual(errors,[]);
    console.log('Windows renderer interaction checks passed (Chromium, mocked IPC)');
  } finally {
    await browser.close();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
