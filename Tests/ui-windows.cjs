// Exercise the Electron view in Chromium using the same isolated preload contract.
'use strict';
const {strict:assert} = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || path.join(os.homedir(),'.agents/runtime/playwright/node_modules/playwright'));
const modelRules=require('../Resources/ModelRules.json');
const contentHeight=()=>Math.ceil(document.getElementById('main').getBoundingClientRect().height+document.getElementById('titlebar').offsetHeight);
const initialized=()=>window.calls.some(([op])=>op==='initialize');
const controlPaint=(page,selector)=>page.locator(selector).evaluateAll(rows=>rows.map(el=>{
  const {color,opacity,filter}=getComputedStyle(el);
  return [color,opacity,filter,el.getBoundingClientRect().toJSON()];
}));
function preload(rules){
  const models = [
    {id:'q',name:'qwen4:35b-a3b-dflash2-nvfp4',title:'Qwen4 35B-A3B',backend:'Ollama',badges:['Ollama','NVFP4','DFlash2'],capabilities:['文本','视觉','工具','思考'],size:36682000000},
    {id:'g',path:'C:\\Models\\Gemma-4-Q4_K_M.gguf',name:'Gemma-4-Q4_K_M',title:'Gemma-4-Q4_K_M',backend:'GGUF',badges:['GGUF','Q4_K_M'],size:12e9},
    {id:'l',name:'Lab/DeepSeek-Long-Name-Model-Example',title:'Lab/DeepSeek-Long-Name-Model-Example',backend:'LM Studio',badges:['LM Studio'],size:7e9}
  ];
  const state={models,selected:models[0],context:32,contextOptions:[8,16,32,64],phase:'off',endpoint:'http://127.0.0.1:11434',turns:[],folders:[],hardware:'AMD Ryzen 7 9700X',memoryGB:32,generating:false,error:'',
    launchAtLogin:false,autoConnect:false,hideTrayIcon:false,hideTaskbarIcon:false,reasoningEffort:'auto',autoCheckUpdates:true,idleEnabled:false,idleMinutes:15,unifiedAccess:false,unifiedPort:null,
    reasoningLevels:[],oneShareEnabled:false,oneSharing:false,oneShareBusy:false,oneShareDevices:0,oneShareURL:'',oneShareError:''};
  const shareOff={sharing:false,shareBusy:false,shareDevices:0,shareURL:'',shareModel:'',shareError:''};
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
  const child=location.hash==='#chat';
  const snapshot=()=>{
    const {phase,selected,turns,imageHistory,replyId,generating,error}=state;
    return structuredClone(child ? {phase,selected,turns,imageHistory,replyId,generating,error} : state);
  };
  window.setState = obj => { Object.assign(state,obj); window.notify('state',snapshot()); };
  window.setShareDevices=count=>{state.shareDevices=count;window.notify('shareDevices',count);};
  window.setOneShareDevices=count=>{state.oneShareDevices=count;window.notify('oneShareDevices',count);};
  window.glimmer={
    on:cb=>{window.notify=cb;},
    async invoke(action,arg,target) {
      window.calls.push([action,arg]);
      if (child && action!=='state') {
        if (target?.modelId!==state.selected?.id || target?.conversationId!==state.selected?.conversationId ||
            target?.replyId!==state.replyId) throw Error('对话操作缺少当前模型和回复标识');
        if (action==='send' && window.delaySend)
          return new Promise(resolve=>window.finishSend=flag=>resolve({...snapshot(),[flag]:true}));
      }
      switch(action){
        case 'scan':window.setState({scanning:true});await new Promise(r=>setTimeout(r,300));state.scanning=false;break;
        case 'addService':
          window.setState({scanning:true});
          await new Promise(resolve=>{window.finishService=resolve;});
          window.setState({scanning:false});
          return {...structuredClone(state),addedService:window.connected};
        case 'context':state.context=arg;break;
        case 'imageSettings':state.imageSettings=arg;break;
        case 'reasoningEffort':
          if (arg.id!==state.selected.id || !(arg.value==='auto' || state.reasoningLevels.includes(arg.value))) throw Error('模型或思考档位不匹配');
          state.reasoningEffort=arg.value==='auto' ? state.selected.defaultReasoningLevel : arg.value;
          break;
        case 'thumbnail':
          if (window.delayThumbnail===arg) return new Promise(resolve=>window.finishThumbnail=resolve);
          return window.png;
        case 'readImage':return arg==='movie' ? window.mp4:window.png;
        case 'saveImage':return true;
        case 'launchAtLogin':
        case 'idleEnabled':
        case 'idleMinutes':
        case 'autoConnect':
        case 'autoCheckUpdates':state[action]=arg;break;
        case 'unifiedAccess':
          state.unifiedAccess=arg;
          if (arg) {
            state.oneShareEnabled=state.shareEnabled;
            Object.assign(state,shareOff);
          } else {
            if (state.oneShareEnabled) sharedModels.add(state.selected.id);
            else sharedModels.delete(state.selected.id);
            Object.assign(state,{oneSharing:false,oneShareURL:''});
            refreshSharing();
          }
          break;
        case 'oneShare':
          state.oneShareEnabled=arg;
          state.oneSharing=arg && state.phase==='ready';
          state.oneShareURL=state.oneSharing ? 'http://192.168.111.233:11439/v1':'';
          break;
        case 'resetUsage':
          if (window.holdReset) await new Promise(resolve=>window.releaseReset=resolve);
          return {...snapshot(),usageReset:!window.resetError};
        case 'resetOneShareKey':
          if (window.cancelReset) return;
          state.oneShareKeyError=window.resetError || '';
          break;
        case 'hideTrayIcon':
        case 'hideTaskbarIcon':
          if (window.delayIconChange && !await new Promise(resolve=>window.saveIcons=resolve)) break;
          state[action]=arg;
          if (arg) state[action==='hideTrayIcon'?'hideTaskbarIcon':'hideTrayIcon']=false;
          break;
        case 'start':state.phase='ready';state.readySince=Date.now();refreshSharing();break;
        case 'stop':state.phase='off';state.readySince=null;refreshSharing();break;
        case 'share':
          if(arg)sharedModels.add(state.selected.id);else sharedModels.delete(state.selected.id);
          refreshSharing();
          break;
        case 'resetShareKey':
          if(window.holdKeyReset)await new Promise(resolve=>window.releaseKeyReset=resolve);
          if(window.cancelReset)return;
          state.shareKeyError=window.resetError || '';
          state.shareError=state.shareKeyError;
          if (!state.shareKeyError) state.shareDevices=0;
          break;
        case 'select':state.selected=models.find(m=>m.id===arg);refreshSharing();break;
        case 'addFolder':state.folders.push(arg);break;
        case 'removeFolder':state.folders=[];break;
        case 'send':
          if (window.failSend) {
            window.setState({error:'未收到文本回复，请重试。'});
            return {...snapshot(),chatRolledBack:true};
          }
          if (window.waitForCancel) {
            window.setState({error:'',generating:true});
            await new Promise(resolve=>window.endReply=resolve);
            return {...snapshot(),chatRolledBack:true};
          }
          state.turns.push({role:'user',content:arg},{role:'assistant',content:'已收到。'});
          state.turns=state.turns.slice(-100);
          state.generating=true;
          break;
        case 'cancel':state.generating=false;window.endReply?.();break;
        case 'clear':
          if (state.selected?.imageMode && arg!==true) throw Error('图片和视频清空需要明确确认');
          window.setState({turns:[],imageHistory:false,replyId:(state.replyId || 0)+1,error:''});
          if (window.delayClear) await new Promise(resolve=>window.finishClear=resolve);
          return {...snapshot(),chatCleared:true};
      }
      window.setState({});
      return snapshot();
    },
    async window(action,arg){
      if(child && !['chat','chatDraft','mediaDraft'].includes(action))throw Error('子窗不应调用 '+action);
      if(action==='modelRules')return rules;
      window.calls.push([action,arg]);
      if(action==='chat'){
        if(typeof arg==='boolean'){
          window.chatOpen=arg;
          window.notify('chat',arg);
          await window.relayChat?.(arg);
        }
        return !!window.chatOpen;
      }
      if(action==='about' && window.delayAbout)await new Promise(resolve=>window.finishAbout=resolve);
      if(action==='about')return {version:window.previewVersion,project:'https://github.com/wow13022024/Glimmer',feedback:'mooebing@gmail.com'};
      if(action==='openFeedback')return window.delayMail ? new Promise(resolve=>window.finishMail=resolve):!window.mailUnavailable;
      if (action==='checkUpdates') window.notify('update',{phase:'checking'});
      if (action==='copyAgentInfo') return !window.localUnavailable;
      if (action==='dismissUpdate') window.notify('update',{phase:'idle'});
      if (action==='installUpdate') window.notify('update',{phase:'downloading',progress:0});
      if (action==='usage') return window.delayUsage ? new Promise(resolve=>window.releaseUsage=resolve):structuredClone(window.totals);
      if (action==='folder') return 'C:\\Models';
      if (action==='shareInfo' && window.delayShare) await new Promise(resolve=>window.shareReply=resolve);
      if (action==='shareInfo') return {
        localURL:state.unifiedAccess && state.unifiedPort ? 'http://127.0.0.1:'+state.unifiedPort+'/v1' : state.endpoint+'/v1',
        shareURL:window.offline ? '' : state.shareURL || 'http://192.168.111.233:65535/v1',
        oneShareURL:window.offline ? '' : state.oneShareURL || 'http://192.168.111.233:11439/v1',
        shareModel:state.selected ? state.shareModel || state.selected.name : ''
      };
      if (action==='copy') return true;
      if (action==='shareCopy' || action==='oneShareCopy') return arg!=='url' || !window.offline;
    }
  };
}
// Measure the painted boxes directly. Only the inner caption and artwork may slide.
async function entries(top,area) {
  return area.evaluate(async(el,top)=>{
    if (top!==null) el.scrollTop=top;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const list=el.querySelector(':scope > :is(#items,#contextGrid,#messages,.scrollContent)') || el;
    const viewport=el.getBoundingClientRect();
    const gap=parseFloat(getComputedStyle(list).rowGap);
    const dyOf=child=>new DOMMatrix(getComputedStyle(child).transform==='none' ? undefined:getComputedStyle(child).transform).m42;
    let previous;
    const animated=[];
    for (const [index,row] of Array.from(list.children).entries()) {
      if (row.classList.contains('line')) continue;
      const rect=row.getBoundingClientRect(), style=getComputedStyle(row);
      const start=Math.max(rect.top,viewport.top),end=Math.min(rect.bottom,viewport.bottom);
      if (end<=start+.001) continue;
      if (style.transform!=='none' || style.translate!=='none')
        throw Error(el.id+' 滚动不应移动行框或点击区域');
      if (previous && Number.isFinite(gap) && Math.abs(rect.top-previous.top)>.01 &&
          Math.abs(rect.top-previous.bottom-gap)>.02)
        throw Error(el.id+' row '+index+' 实际间距 '+(rect.top-previous.bottom)+' 预期 '+gap);
      previous=rect;
      const distance=Math.min(72,rect.height,viewport.height);
      const direction=rect.top<viewport.top ? -1:1;
      const initial=Number.parseFloat(style.getPropertyValue(direction<0 ? '--entryTop':'--entryBottom'));
      const travel=Math.min(distance,initial || 72);
      const t=top===null ? 1 : Math.min(1,(end-start)/travel);
      const progress=t*t*(3-2*t);
      const opacity=Number(style.opacity);
      const slide=t<.4 ? t/.4:(1-t)/.6;
      const expectedY=direction*Math.min(4,travel*.06)*slide*slide*(3-2*slide);
      if (Math.abs(opacity-(.06+.94*progress))>.004)
        throw Error(el.id+' row '+index+' at '+el.scrollTop+', visible '+(end-start)+', opacity '+opacity);
      const parts=row.querySelectorAll(':scope > :is(.contextStack,.contextCaption,.modelIcon,.details,.path,.ratio,.resolution,i),.preferenceIcon,.preferenceText,#shortcuts button > span');
      const dy=parts.length ? dyOf(parts[0]):0;
      for (const child of parts) {
        const y=dyOf(child),content=child.getBoundingClientRect();
        if (Math.abs(y-expectedY)>.06 || Math.abs(y-dy)>.01)
          throw Error(el.id+' row '+index+' at '+el.scrollTop+' '+child.className+' dy '+y+' expected '+expectedY);
        if (content.top<rect.top-.01 || content.bottom>rect.bottom+.01)
          throw Error(el.id+' 内容滑入时不应超出行框');
      }
      for (const control of row.querySelectorAll('.check,.switchTrack,button,.bubble')) {
        if (dyOf(control)!==0) throw Error(el.id+' 选中标记、开关、按钮和对话气泡应随行框原位滚动');
      }
      if (opacity<.9999) {
        const lo=Math.max(rect.top,viewport.top),hi=Math.min(rect.bottom,viewport.bottom);
        if (hi-lo<=0 || (lo>viewport.top+.01 && hi<viewport.bottom-.01))
          throw Error(el.id+' 入场效果应限于上下边缘，不能整行消失或滞留在中间');
        if (row.matches('button') && hi-lo>2 && !row.contains(document.elementFromPoint(rect.x+rect.width/2,(lo+hi)/2)))
          throw Error(el.id+' 滚动入场时点击位置偏移');
        animated.push([index,opacity,dy]);
      }
    }
    return animated;
  },top);
}
async function checkGridMotion(grid,columns) {
  assert.deepEqual(await entries(null,grid),[]);
  const bottom=await grid.evaluate(el=>el.scrollHeight-el.clientHeight);
  const forward=await entries(20,grid);
  assert.equal(forward.filter(([,opacity,dy])=>dy>0).length,columns);
  assert.equal(await grid.evaluate(el=>el.scrollHeight-el.clientHeight),bottom,'动画不应增加可滚动范围');
  assert.deepEqual(await entries(bottom,grid),[]);
  const reverse=await entries(bottom-20,grid);
  assert.equal(reverse.filter(([,opacity,dy])=>dy<0).length,3);
  assert.deepEqual(await entries(0,grid),[]);
}
// Exercise real wheel release, reversal and a pause longer than the previous timed entrance.
async function checkFreeScroll(page,grid) {
  const id=await grid.getAttribute('id');
  await grid.hover();
  assert.equal(await grid.evaluate(el=>el.scrollTop),0);
  const height=await grid.evaluate(el=>el.scrollHeight);
  let first;
  for (const [delta,expected] of [[31,31],[-17,14],[17,31]]) {
    await page.mouse.wheel(0,delta);
    await page.waitForFunction(({id,expected})=>document.getElementById(id).scrollTop===expected,{id,expected});
    const current=await entries(expected,grid);
    assert.equal(await grid.evaluate(el=>el.scrollHeight),height,id+' 滚动范围应不受位移影响');
    assert(current.some(([,alpha,y])=>alpha<.99 && Math.abs(y)>.005),id+' 应按可见距离滑入并渐显');
    if (delta===31) first=current;
    else if (delta>0) assert.deepEqual(current,first,id+' 反向回到相同位置时透明度与位移一致');
  }
  await page.waitForTimeout(340);
  assert.equal(await grid.evaluate(el=>el.scrollTop),31,id+' 松开滚轮后应停在原处');
  assert.deepEqual(await entries(31,grid),first,id+' 停下后没有二次显现');
  // Cover large jumps, reversals across multiple rows and a return to the same partial row.
  const bottom=height-await grid.evaluate(el=>el.clientHeight);
  for (const top of [bottom-1,1,bottom-19,31]) {
    const state=await entries(top,grid);
    assert.equal(await grid.evaluate(el=>el.scrollHeight),height,id+' 快速滚动不能延长列表');
    if (top===31) assert.deepEqual(state,first,id+' 快速反向后不能残留偏移或透明度');
  }
  await entries(0,grid);
}
async function checkPageEntries(page,selector,count) {
  const grid=page.locator(selector);
  assert.deepEqual(await entries(null,grid),[]);
  await grid.evaluate((el,count)=>{
    // The feature panel currently fits both actions. Simulate adding a third.
    const list=el.querySelector('.scrollContent') || el;
    if (list.children.length===count) {
      const row=list.firstElementChild.cloneNode(true);
      for (const node of [row,...row.querySelectorAll('[id]')]) node.removeAttribute('id');
      row.dataset.extra='true';
      list.append(row);
    }
  },count);
  assert(await grid.evaluate((el,count)=>{
    const bottom=el.getBoundingClientRect().bottom;
    const list=el.querySelector('.scrollContent') || el;
    return list.children[count-1].getBoundingClientRect().bottom<=bottom && list.children[count].getBoundingClientRect().top>=bottom;
  },count),selector+' 应完整容纳 '+count+' 项');
  await checkFreeScroll(page,grid);
  await grid.evaluate(el=>el.querySelector('[data-extra]')?.remove());
}
async function showSettingsRowsFrom(page,control) {
  await page.locator(control).evaluate(el=>el.closest('.preference').scrollIntoView({block:'start'}));
  await page.waitForTimeout(340);
}
async function checkNativeSlider(page,id) {
  assert.deepEqual(await page.locator('#'+id).evaluate(input=>{
    const row=input.closest('.glass'),style=getComputedStyle(input);
    const text=document.createRange();
    text.selectNodeContents(row.querySelector('label') ?? row.firstChild);
    const name=text.getBoundingClientRect(),track=input.getBoundingClientRect();
    const bounds=row.getBoundingClientRect(),value=row.lastElementChild.getBoundingClientRect();
    text.selectNodeContents(row.lastElementChild);
    const ink=text.getBoundingClientRect();
    return [input.type,style.appearance,style.accentColor,bounds.height,
      name.left-bounds.left,track.left-name.right,value.left-track.right,value.width,bounds.right-value.right,
      ink.width<=value.width && Math.abs(ink.left+ink.width/2-value.left-value.width/2)<.1];
  }),['range','auto','rgb(255, 192, 102)',44,15,12,12,id==='reasoningEffort' ? 28:40,15,true],
  id+' 应保留系统滑杆、两侧等距和固定宽度数值居中');
}
async function checkReasoning(page,view) {
  const saved=await page.evaluate(()=>window.glimmer.invoke('state'));
  const update=patch=>page.evaluate(patch=>window.setState(patch),patch);
  const changes=()=>page.evaluate(()=>window.calls.filter(([op])=>op==='reasoningEffort').map(([,arg])=>arg));
  const range=page.getByRole('slider',{name:'思考强度',exact:true});
  const checkValue=async label=>{
    assert.equal(await page.textContent('#effortValue'),label);
    assert.equal(await range.getAttribute('aria-valuetext'),label);
    await checkNativeSlider(page,'reasoningEffort');
  };
  const selected={...saved.selected,maxContext:1048576,defaultReasoningLevel:'low'};
  const levels=['low','high','xhigh'];
  await update({selected,context:32,contextOptions:[8,16,32,64,128,256,512,1024],reasoningLevels:levels,reasoningEffort:'low'});
  await page.click('#contextControl');
  const grid=await page.locator('#sizes').boundingBox(),row=await page.locator('#effortRow').boundingBox();
  assert.deepEqual([row.x,row.width,row.y-grid.y-grid.height,row.height],[grid.x,grid.width,12,44]);
  assert(await range.isEnabled());
  await checkValue('轻度');
  const progress=()=>range.evaluate(el=>100*el.valueAsNumber/el.max);
  assert.equal(await progress(),0);
  assert(await page.locator('#effortValue').evaluate(button=>{
    const rail=document.getElementById('reasoningEffort');
    const width=rail.getBoundingClientRect().width;
    const saved=button.textContent;
    button.textContent='高';
    const text=document.createRange();
    text.selectNodeContents(button);
    const ink=text.getBoundingClientRect(),box=button.getBoundingClientRect();
    const centered=Math.abs(ink.left+ink.width/2-box.left-box.width/2)<.1;
    const stable=box.width===28 && rail.getBoundingClientRect().width===width;
    button.textContent=saved;
    return centered && stable;
  }),'未来的单字档位也应在双字列内居中且不改变滑杆宽度');
  assert.equal(await page.locator('#effortStops,#contextPicker datalist,#contextPicker input[list]').count(),0);
  const track=await range.boundingBox();
  const spacing=(track.width-16)/(levels.length-1);
  const points=levels.map((_,i)=>track.x+8+i*spacing);
  await page.mouse.move(points[0],row.y+22);
  await page.mouse.down();
  await page.mouse.move(points[1]+4,row.y+22,{steps:6});
  await checkValue('高等');
  assert.equal(await progress(),50,'靠近档位自动吸附');
  await page.mouse.move(points[1]+.3*spacing,row.y+22);
  assert(Math.abs(await progress()-65)<1,'离开定位点后滑块继续跟手');
  assert.deepEqual(await changes(),[],'拖动时先预览，松开后才保存');
  await page.mouse.up();
  assert.equal(await progress(),50);
  assert.deepEqual(await changes(),[{id:selected.id,value:'high'}]);
  await page.mouse.move(180,52);
  await view('Windows-enabled');
  await range.press('End');
  await checkValue('极高');
  await range.press('Home');
  await checkValue('轻度');
  await range.press('ArrowRight');
  await checkValue('高等');
  await page.keyboard.press('Escape');
  await page.click('#contextControl');
  await checkValue('高等');
  await page.mouse.click(points[2],row.y+22);
  await checkValue('极高');
  await page.click('#effortValue');
  await checkValue('轻度');
  assert.deepEqual((await changes()).at(-1),{id:selected.id,value:'auto'});
  await update({selected:{...selected,defaultReasoningLevel:'high'},reasoningEffort:'high'});
  assert.equal(await progress(),50);
  await checkValue('高等');
  await update({reasoningLevels:['minimal','medium','max'],reasoningEffort:'minimal'});
  await checkValue('极轻');
  await range.press('ArrowRight');
  await checkValue('中等');
  await range.press('End');
  await checkValue('极致');
  const before=await changes();
  for (const reasoningLevels of [['high'],[]]) {
    await update({reasoningLevels});
    assert(await range.isDisabled());
    await checkValue('默认');
    await page.mouse.click(points.at(-1),row.y+22);
    assert.deepEqual(await changes(),before);
  }
  await view('Windows-disabled');
  const cards=page.locator('#sizes button');
  const current=page.locator('#sizes button[aria-pressed="true"]');
  await update({phase:'ready',reasoningLevels:levels,reasoningEffort:'high'});
  assert.equal(await cards.count(),8);
  assert.equal(await current.textContent(),'32K当前档位');
  assert(await cards.evaluateAll(rows=>rows.every(row=>row.disabled &&
    getComputedStyle(row).filter===(row.getAttribute('aria-pressed')==='true'?'none':'opacity(0.6)'))));
  await view('Windows-active');
  const dragToMax=async()=>{
    await page.mouse.move(points[1],row.y+22);
    await page.mouse.down();
    await page.mouse.move(points[2],row.y+22,{steps:4});
  };
  await dragToMax();
  await update({reasoningEffort:'low'});
  await checkValue('极高');
  assert.equal(await progress(),100,'Agent 回执不得打断正在拖动的滑杆');
  assert.deepEqual(await changes(),before);
  await page.mouse.up();
  const committed=[...before,{id:selected.id,value:'xhigh'}];
  assert.deepEqual(await changes(),committed,'以松手时手动选择的档位为准');
  await update({reasoningEffort:'high'});
  await dragToMax();
  await update({reasoningEffort:'low'});
  await range.dispatchEvent('pointercancel',{pointerId:1});
  await page.mouse.up();
  await checkValue('轻度');
  assert.deepEqual(await changes(),committed,'取消拖动应恢复最新档位');
  await page.keyboard.press('ArrowRight');
  await checkValue('高等');
  const keyboard=[...committed,{id:selected.id,value:'high'}];
  assert.deepEqual(await changes(),keyboard);
  await dragToMax();
  await update({reasoningEffort:'low'});
  await page.mouse.move(points[1],row.y+22);
  await page.mouse.up();
  const manual=[...keyboard,{id:selected.id,value:'high'}];
  assert.deepEqual(await changes(),manual,'拖回起始档位也应优先采用手动选择');
  await dragToMax();
  await update({reasoningLevels:['minimal','medium','max'],reasoningEffort:'minimal'});
  await page.mouse.move(points[1],row.y+22);
  await page.mouse.up();
  await checkValue('极轻');
  assert.deepEqual(await changes(),manual,'可用档位改变后不得把旧手势交给新档位');
  const session=await page.context().newCDPSession(page);
  const touch=(type,x)=>session.send('Input.dispatchTouchEvent',{
    type,touchPoints:x===undefined ? [] : [{x,y:row.y+22}]
  });
  try {
    await session.send('Emulation.setTouchEmulationEnabled',{enabled:true});
    await touch('touchStart',points[0]);
    await touch('touchMove',points[2]);
    await checkValue('极致');
    await update({reasoningLevels:levels,reasoningEffort:'high'});
    await touch('touchMove',points[0]);
    await touch('touchEnd');
    await checkValue('高等');
    assert.deepEqual(await changes(),manual,'触摸手势也不能沿用旧档位');
  } finally {
    await session.send('Emulation.setTouchEmulationEnabled',{enabled:false});
    await session.detach();
  }
  await dragToMax();
  await update({selected:saved.models[1]});
  await page.mouse.up();
  assert(await page.isHidden('#contextPicker'));
  assert.deepEqual(await changes(),manual,'切换模型应取消未完成的手势');
  await update({selected});
  await page.click('#contextControl');
  await checkValue('高等');
  const next=await cards.nth(1).boundingBox();
  await page.mouse.click(next.x+20,next.y+20);
  assert.equal(await current.textContent(),'32K当前档位');
  await page.mouse.wheel(0,600);
  await page.waitForFunction(()=>document.getElementById('sizes').scrollTop===109);
  assert.equal(await progress(),50);
  await page.keyboard.press('Escape');
  await update({sleeping:true});
  await page.click('#contextControl');
  assert(await current.isDisabled() && await range.isEnabled());
  await update({controlled:true,actualContext:8192});
  assert.equal(await current.locator('.sizeValue').textContent(),'8K');
  assert.equal(await cards.count(),8);
  await update({actualContext:40*1024});
  assert.deepEqual(await cards.locator('.sizeValue').allTextContents(),['8K','16K','32K','40K','64K','128K','256K','512K','1M']);
  assert.equal(await current.textContent(),'40K当前档位');
  await update({actualContext:1024*1024});
  assert.equal(await current.textContent(),'1M当前档位');
  assert.equal(await page.locator('#sizes').evaluate(el=>el.scrollTop),109);
  assert.deepEqual(await cards.evaluateAll(rows=>rows.slice(6).map((el,i)=>
    el.getBoundingClientRect().left===rows[i].getBoundingClientRect().left)),[true,true]);
  await page.mouse.click(grid.x+grid.width-30,grid.y+grid.height-30);
  assert(await current.isVisible(),'末行空位不得穿透到主界面');
  await view('Windows-last');
  await page.keyboard.press('Escape');
  await update({actualContext:null});
  await page.click('#actual');
  assert.equal(await cards.count(),8);
  assert.equal(await current.count(),0);
  await update({selected:saved.selected});
  assert.equal(await cards.count(),1);
  assert(await cards.isDisabled() && await range.isEnabled());
  assert.equal(await cards.locator('.sizeValue').textContent(),'引擎管理');
  assert.deepEqual(await cards.boundingBox(),{x:grid.x,y:grid.y,width:106,height:101});
  await range.press('ArrowLeft');
  assert.deepEqual((await changes()).at(-1),{id:selected.id,value:'low'});
  await update({selected:saved.models[1]});
  assert(await page.isHidden('#contextPicker'));
  await update({controlled:false,sleeping:false,...saved});
}
async function checkModelSettings(page) {
  assert.equal(await page.locator('#settingsPanel #reasoningEffort').count(),0);
  assert.deepEqual(await page.locator('#copyAgentInfo .preferenceText > *').allTextContents(),
    ['Agent-Helper','复制模型接入与分组指令']);
  assert(!await page.evaluate(()=>window.calls.some(([op])=>op==='copyAgentInfo')));
  const widths=await page.evaluate(()=>['resetUsage','copyAgentInfo'].map(id=>{
    const row=document.getElementById(id);
    return {icon:row.querySelector('.preferenceIcon').getBoundingClientRect().x,
      text:row.querySelector('.preferenceText').getBoundingClientRect().x,
      fits:[...row.querySelectorAll('.preferenceText > *')].every(el=>el.scrollWidth<=el.clientWidth+1)};
  }));
  assert.ok(widths.every(row=>row.fits && row.icon===widths[0].icon && row.text===widths[0].text));
  for (const unavailable of [true,false]) {
    await page.evaluate(flag=>{window.localUnavailable=flag;},unavailable);
    await page.click('#copyAgentInfo');
    assert.equal(await page.textContent('#notice'),unavailable?'本地服务尚未就绪':'已复制接入指令');
    await page.click('#notice');
  }
  assert.equal(await page.evaluate(()=>window.calls.filter(([op])=>op==='copyAgentInfo').length),2);
}
async function checkUpdates(page,view){
  const auto=page.getByRole('switch',{name:'自动检查更新',exact:true});
  const check=page.getByRole('button',{name:'立即检查更新',exact:true});
  const dialog=page.locator('#updateDialog');
  const signal=data=>page.evaluate(data=>window.notify('update',data),data);
  const available={phase:'available',version:'1.2.3'};
  assert.equal(await auto.getAttribute('aria-checked'),'true');
  const rows=page.locator('#settingRows');
  await rows.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await page.waitForTimeout(340);
  const icon=await check.boundingBox(),track=await auto.locator('.switchTrack').boundingBox();
  assert.equal(icon.y+icon.height/2,track.y+track.height/2);
  assert.equal(icon.x+icon.width+12,track.x);
  const arrow=await page.locator('#showIdle > svg').boundingBox();
  assert.equal(arrow.width,26);
  assert.deepEqual([arrow.x,arrow.width],[icon.x,icon.width]);
  for (const selector of ['#showIdle > svg','#checkUpdates svg','.preference .switchTrack','#resetUsage > :last-child','#copyAgentInfo > :last-child']) {
    const column=selector.endsWith('svg')?icon:track;
    const positions=await rows.locator(selector).evaluateAll(els=>els.map(el=>{
      const row=el.closest('.preference').getBoundingClientRect(),box=el.getBoundingClientRect();
      return [box.x+box.width/2,box.y+box.height/2-row.y-row.height/2];
    }));
    assert(positions.length && positions.every(([x,dy])=>x===column.x+column.width/2 && dy===0),selector+' 应在所属列和设置行中居中');
  }
  assert(await check.evaluate(el=>getComputedStyle(el).color===getComputedStyle(document.querySelector('#resetUsage svg')).color));
  assert(await rows.evaluate(el=>{
    const {top,bottom}=el.getBoundingClientRect(),last=[...el.firstElementChild.children].slice(-4);
    return last[0].getBoundingClientRect().top===top && last.at(-1).getBoundingClientRect().bottom===bottom;
  }));
  await checkModelSettings(page);
  await showSettingsRowsFrom(page,'#hideTaskbarIcon');
  const reset=page.getByRole('button',{name:'重置统计数据',exact:true});
  const modal=page.locator('#resetDialog');
  const countReset=()=>page.evaluate(()=>window.calls.filter(([op])=>op==='resetUsage').length);
  assert.equal(await reset.locator('#resetUsageHint').textContent(),'清除所有模型的用量记录');
  await reset.click();
  assert(await modal.isVisible(),'重置确认应居中显示在应用内');
  assert(await modal.evaluate(el=>{
    const r=el.getBoundingClientRect();
    return el.matches(':modal') && Math.abs(r.x+r.width/2-innerWidth/2)<1 && Math.abs(r.y+r.height/2-innerHeight/2)<1 &&
      r.width===260 && getComputedStyle(el).borderRadius==='16px' && document.activeElement.id==='cancelReset';
  }));
  await view('settings-reset');
  await page.mouse.move(195,183);
  await page.mouse.wheel(0,-25);
  await modal.waitFor({state:'hidden'});
  assert(await reset.evaluate(el=>document.activeElement===el));
  await reset.click();
  await rows.evaluate(el=>el.scrollTop-=15);
  await modal.waitFor({state:'hidden'});
  assert(await page.isVisible('#settingsPanel') && await page.isHidden('#notice'));
  await showSettingsRowsFrom(page,'#hideTaskbarIcon');
  await reset.click();
  await page.keyboard.press('Escape');
  assert(await modal.isHidden() && await page.isVisible('#settingsPanel') && await reset.isEnabled());
  await reset.click();
  await page.keyboard.press('Enter');
  assert(await modal.isHidden() && await page.isHidden('#notice'));
  await reset.click();
  const helper=await page.locator('#copyAgentInfo').boundingBox();
  const countCopies=()=>page.evaluate(()=>window.calls.filter(([op])=>op==='copyAgentInfo').length);
  const copies=await countCopies();
  await page.mouse.click(helper.x+20,helper.y+helper.height/2);
  assert(await modal.isHidden() && await countCopies()===copies,'点击空白处应取消，不能点击到下层的 Agent-Helper');
  await reset.click();
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
  assert(await modal.isHidden());
  await reset.click();
  await page.evaluate(()=>document.getElementById('confirmReset').click());
  assert(await modal.isVisible(),'脚本点击不可确认清除');
  await page.click('#cancelReset');
  assert.equal(await countReset(),0);
  await page.evaluate(()=>window.resetError=true);
  await page.click('#resetUsageTitle');
  await page.click('#confirmReset');
  assert.equal(await page.textContent('#notice'),'重置失败 请稍后重试');
  await page.evaluate(()=>{window.resetError=false;window.holdReset=true;});
  const resetPaint=await controlPaint(page,'#resetUsage,#resetUsageHint');
  await reset.getByText('重置',{exact:true}).click();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert(await reset.isDisabled() && await modal.isHidden());
  assert.deepEqual(await controlPaint(page,'#resetUsage,#resetUsageHint'),resetPaint);
  await page.evaluate(()=>{window.holdReset=false;window.releaseReset();});
  await page.waitForFunction(()=>!document.getElementById('resetUsage').disabled);
  assert.equal(await page.textContent('#notice'),'统计数据已重置');
  assert.equal(await countReset(),2);
  await page.click('#notice');
  await showSettingsRowsFrom(page,'#copyAgentInfo');
  await page.click('#updateTitle');
  assert.equal(await auto.getAttribute('aria-checked'),'false');
  const checkPaint=await controlPaint(page,'#checkUpdates');
  await check.click();
  assert(await check.isDisabled() && await check.locator('svg').evaluate(el=>el.getAnimations().length===1));
  assert.deepEqual(await controlPaint(page,'#checkUpdates'),checkPaint);
  assert(!await auto.isChecked(),'手动检查不改变自动更新状态');
  await signal({phase:'current'});
  assert(await check.isEnabled() && await dialog.isHidden());
  assert.equal(await page.textContent('#notice'),'已是最新版本');
  await page.click('#notice');
  await page.locator('#notice').waitFor({state:'hidden'});
  await check.click();
  await signal(available);
  assert(await dialog.isVisible() && await page.isVisible('#settingsPanel'));
  assert.equal(await page.textContent('#updateVersion'),'Glimmer 1.2.3');
  const compact=await dialog.boundingBox();
  assert(await dialog.evaluate(el=>{
    const header=el.querySelector('.row'),actions=el.querySelector('.actions');
    return Math.abs(actions.getBoundingClientRect().top-header.getBoundingClientRect().bottom-
      parseFloat(getComputedStyle(el).rowGap))<1;
  }),'版本信息和按钮间不为说明留空');
  await view('update-available');
  await page.keyboard.press('Escape');
  assert(await dialog.isHidden() && await page.isVisible('#settingsPanel'));
  await check.click();
  await signal({...available,notes:'• 旧清单中的说明 <img src=x>\n'.repeat(80)});
  assert(!(await dialog.textContent()).includes('旧清单中的说明'));
  assert.deepEqual(await dialog.boundingBox(),compact,'有无说明都使用同一紧凑布局');
  assert(await dialog.evaluate(el=>el.scrollHeight===el.clientHeight && el.scrollWidth===el.clientWidth));
  await page.click('#installUpdate');
  await signal({phase:'downloading',progress:0.42});
  assert(await page.isVisible('#updateProgress'));
  assert.equal(await page.textContent('#updateVersion'),'Glimmer 1.2.3');
  assert.equal(await page.textContent('#installUpdate'),'42%');
  assert(await page.locator('#updateProgress').evaluate(el=>el.value===0.42));
  assert(await page.evaluate(()=>Array.from({length:101},(_,i)=>i).every(i=>{
    window.notify('update',{phase:'downloading',progress:i/100});
    return document.getElementById('installUpdate').textContent===i+'%';
  })),'整数进度不重复向下取整');
  assert(await page.isDisabled('#installUpdate'));
  await signal({phase:'downloading',progress:1,message:'正在等待模型请求完成'});
  assert.equal(await page.textContent('#updateHeading'),'正在等待模型请求完成');
  await page.getByRole('button',{name:'取消下载'}).click();
  assert(await dialog.isHidden());
  await auto.click();
  await signal({...available,automatic:true});
  assert.deepEqual(await dialog.boundingBox(),compact);
  await page.click('#installUpdate');
  await signal({phase:'downloading',progress:0.56});
  await view('update-downloading');
  await signal({phase:'installing'});
  await page.keyboard.press('Escape');
  assert(await dialog.isVisible() && await page.isDisabled('#dismissUpdate'));
  await signal({phase:'error',message:'更新校验失败'});
  assert(await dialog.isHidden() && await page.isVisible('#settingsPanel'));
  assert.equal(await page.textContent('#notice'),'更新校验失败');
  await page.click('#notice');
  assert.equal(await auto.getAttribute('aria-checked'),'true');
}
async function checkAbout(page,view,homeHeight){
  const version=require('../version.json').version;
  await page.evaluate(v=>{window.previewVersion=v;},version);
  const about=page.getByRole('button',{name:'关于软件',exact:true});
  const [info,gear,back]=await Promise.all([about,page.locator('#showSettings'),page.locator('#dismissShortcuts')].map(el=>el.boundingBox()));
  assert.deepEqual(info,{...gear,x:gear.x-36});
  assert.equal(back.x-gear.x,36);
  assert.equal(await about.locator('img').getAttribute('src'),'Lucide/book-open.svg');
  assert(await about.locator('img').evaluate(img=>img.naturalWidth>0));
  await about.click();
  const panel=page.getByRole('dialog',{name:'关于软件',exact:true});
  await panel.waitFor();
  assert.equal(await panel.locator('strong').textContent(),'GLIMMER');
  assert.equal(await page.textContent('#aboutVersion'),'版本 '+version);
  assert.equal(await page.getAttribute('#aboutContent > img','src'),'Icon.png');
  assert.equal(await page.textContent('#projectAddress span'),'github.com/wow13022024/Glimmer');
  assert(await page.locator('#projectAddress span').evaluate(el=>el.scrollWidth<=el.clientWidth));
  assert.equal(await page.getAttribute('#openProject','title'),'https://github.com/wow13022024/Glimmer');
  assert.equal(await page.getAttribute('#openFeedback','title'),'mooebing@gmail.com');
  const buttons=panel.locator('.actions button');
  assert.deepEqual(await buttons.allTextContents(),['项目地址','意见反馈','请我喝茶']);
  assert(await buttons.evaluateAll(items=>items.every(el=>{
    const rect=el.getBoundingClientRect(),first=items[0].getBoundingClientRect();
    const style=getComputedStyle(el),reference=getComputedStyle(items[0]);
    return rect.y===first.y && rect.width===108 && rect.height===44 && el.scrollWidth<=el.clientWidth &&
      style.background===reference.background && style.color===reference.color &&
      el.querySelector('span').getBoundingClientRect().y===items[0].querySelector('span').getBoundingClientRect().y;
  })));
  assert(await panel.locator('img').evaluateAll(images=>images.every(img=>img.naturalWidth>0)));
  assert(await page.isHidden('#shortcuts') && await page.isHidden('#teaContent'));
  await view('about');
  await page.click('#projectAddress');
  await page.click('#openProject');
  const mailCalls=()=>page.evaluate(()=>window.calls.filter(([name])=>name==='openFeedback'));
  await page.evaluate(()=>{window.delayMail=true;});
  await page.dblclick('#openFeedback');
  await page.keyboard.down('Enter');
  assert.deepEqual(await mailCalls(),[['openFeedback',undefined]]);
  await page.evaluate(()=>{window.delayMail=false;window.finishMail(true);});
  await page.waitForFunction(()=>document.querySelector('#openFeedback').ariaBusy==='false');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal((await mailCalls()).length,1,'按住回车不得重复创建反馈邮件');
  assert(await page.isHidden('#notice'));
  await page.evaluate(()=>{window.mailUnavailable=true;});
  await page.keyboard.press('Enter');
  await page.locator('#notice').waitFor();
  assert.equal((await mailCalls()).length,2,'松开后再次主动点击或按键可重新尝试');
  assert.equal(await page.textContent('#notice'),'请发邮件至 mooebing@gmail.com');
  await page.click('#notice');
  await page.locator('#notice').waitFor({state:'hidden'});
  await page.evaluate(()=>{window.mailUnavailable=false;});
  await page.click('#support');
  assert(await page.getByRole('dialog',{name:'请我喝茶',exact:true}).isVisible());
  assert.equal(await page.locator('#teaContent img').getAttribute('src'),'Tea.png');
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([name])=>name==='openProject')),[['openProject',undefined],['openProject',undefined]]);
  await view('tea');
  const fits=()=>page.locator('#aboutPanel').evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight);
  await page.setViewportSize({width:390,height:360});
  assert(await fits());
  await page.keyboard.press('Escape');
  assert(await panel.isVisible() && await fits());
  assert.equal(await page.evaluate(()=>document.activeElement.id),'support');
  await page.click('#support');
  await page.getByRole('button',{name:'返回关于软件'}).click();
  await page.getByRole('button',{name:'返回功能'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'showAbout');
  assert.equal(await page.evaluate(contentHeight),homeHeight);
  await page.setViewportSize({width:390,height:homeHeight});
}
async function checkSettingsPanel(page,view,homeHeight){
  const gear=page.locator('#showSettings'),panel=page.locator('#settingsPanel');
  const close=await page.locator('#dismissShortcuts').boundingBox(),icon=await gear.boundingBox();
  assert.deepEqual([close.width,close.height,icon.width,icon.height],[26,26,26,26]);
  assert(icon.x+icon.width<close.x && icon.y===close.y);
  assert.equal(await gear.locator('img').getAttribute('src'),'Lucide/settings.svg');
  assert(await gear.locator('img').evaluate(img=>img.naturalWidth>0));
  await gear.click();
  // Open with the bottom card only partly visible, then scroll by a single pixel.
  const prefs=panel.locator('#settingRows');
  await prefs.evaluate(el=>el.style.maxHeight='218px');
  assert.deepEqual(await entries(null,prefs),[]);
  assert((await entries(1,prefs)).every(([index])=>index===0),'小视口初始半行不能在首个滚动像素突然跳位');
  await page.keyboard.press('Escape');
  await prefs.evaluate(el=>el.style.removeProperty('max-height'));
  await gear.click();
  await checkPageEntries(page,'#settingRows',4);
  assert(await page.getByRole('dialog',{name:'设置',exact:true}).isVisible());
  assert(await page.isHidden('#shortcuts') && await gear.isHidden());
  assert.deepEqual(await panel.getByRole('switch').evaluateAll(rows=>rows.map(el=>[el.id,el.closest('.preference').offsetHeight])),
    [['launchAtLogin',56],['autoConnect',56],['unifiedAccess',56],['hideTrayIcon',56],['hideTaskbarIcon',56],['idleEnabled',56],['autoCheckUpdates',56]]);
  assert.deepEqual(await panel.locator('.preference strong').allTextContents(),
    ['开机自启','自动连接','Glimmer One','隐藏托盘图标','隐藏任务栏图标','智能休眠','重置统计数据','Agent-Helper','自动检查更新']);
  assert(await panel.locator('.preference').evaluateAll(rows=>rows.every(row=>row.offsetHeight===56)));
  assert(await panel.locator('.withDetail label, [role=switch], .switchTrack').evaluateAll(items=>
    items.length>0 && items.every(el=>getComputedStyle(el).cursor==='default')));
  assert(await panel.locator('.preferenceText').evaluateAll(labels=>labels.length>0 && labels.every(label=>{
    const [title,detail]=label.children;
    return detail.offsetTop>=title.offsetTop+title.offsetHeight &&
      [title,detail].every(text=>getComputedStyle(text).whiteSpace==='nowrap' && text.scrollWidth<=text.clientWidth);
  })),'设置名称和描述各占一行，超宽时请精简文案');
  assert(await panel.locator('.preferenceText').first().evaluate(label=>{
    const track=label.nextElementSibling, left=track.getBoundingClientRect().left;
    return [...label.children].every(text=>{
      const original=text.textContent;
      text.textContent='超长文案'.repeat(15);
      const style=getComputedStyle(text);
      const safe=text.scrollWidth>text.clientWidth && style.textOverflow==='ellipsis' &&
        style.overflowX==='hidden' && track.getBoundingClientRect().left===left;
      text.textContent=original;
      return safe;
    });
  }),'空间不足时名称和描述应独立在末尾省略，开关位置不变');
  assert(await panel.locator('img').evaluateAll(images=>images.length===4 && images.every(img=>img.naturalWidth>0)));
  const login=panel.getByRole('switch',{name:'开机自启',exact:true});
  const connect=panel.getByRole('switch',{name:'自动连接',exact:true});
  const tray=panel.getByRole('switch',{name:'隐藏托盘图标',exact:true});
  const taskbar=panel.getByRole('switch',{name:'隐藏任务栏图标',exact:true});
  const checkIcons=async (trayHidden,taskbarHidden)=>{
    assert.deepEqual(await Promise.all([tray.isChecked(),taskbar.isChecked()]),[trayHidden,taskbarHidden]);
    assert.equal(await page.evaluate(contentHeight),homeHeight);
  };
  const check=async (a,b)=>{
    assert.deepEqual(await Promise.all([login,connect].map(s=>s.getAttribute('aria-checked'))),[String(a),String(b)]);
    assert.equal(await page.evaluate(contentHeight),homeHeight);
  };
  const drag=async (control,on)=>{
    await control.evaluate(el=>Promise.all(el.getAnimations().filter(a=>a.timeline===document.timeline).map(a=>a.finished)));
    const track=control.locator('.switchTrack');
    await track.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    const {x,y,width,height}=await track.boundingBox();
    assert.deepEqual([width,height],[40,22]);
    const start=x+(on?height/2:width-height/2),end=x+(on?width-height/2:height/2);
    await page.mouse.move(start,y+height/2);
    await page.mouse.down();
    await page.mouse.move((start+end)/2,y+height/2);
    const thumb=await track.locator('span').boundingBox();
    assert.deepEqual([thumb.width,thumb.height],[18,18]);
    assert(Math.abs(thumb.x+thumb.width/2-(x+width/2))<1,'拖动时滑块应跟随指针');
    await page.mouse.move(end,y+height/2);
    await page.mouse.up();
  };
  await check(false,false);
  await view('settings-panel');
  await checkIcons(false,false);
  await drag(tray,true);
  await checkIcons(true,false);
  await page.evaluate(()=>{window.delayIconChange=true;});
  await taskbar.click();
  await checkIcons(false,true);
  await tray.click();
  await checkIcons(false,true);
  await page.evaluate(()=>{window.delayIconChange=false;window.saveIcons(false);});
  await checkIcons(true,false);
  await drag(taskbar,true);
  await checkIcons(false,true);
  assert.equal(await page.getAttribute('#close','aria-label'),'关闭窗口');
  await panel.evaluate(el=>Promise.all(el.getAnimations({subtree:true}).filter(a=>a.timeline===document.timeline).map(a=>a.finished)));
  await view('settings-taskbar');
  await taskbar.press('Enter');
  await checkIcons(false,false);
  await taskbar.click();
  await tray.press('Space');
  await checkIcons(true,false);
  assert.equal(await page.getAttribute('#close','aria-label'),'关闭窗口并最小化到任务栏');
  await check(false,false);
  assert(await panel.evaluate(el=>el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth));
  await login.scrollIntoViewIfNeeded();
  await login.click();
  await check(true,false);
  assert(await panel.locator('.preference').evaluateAll(rows=>rows.every(row=>
    row.getAnimations().every(a=>a.timeline instanceof ViewTimeline))));
  await login.press('Space');
  await connect.press('Enter');
  await check(false,true);
  await page.click('#dismissSettings');
  assert(await page.isVisible('#shortcuts') && await panel.isHidden());
  await gear.press('Enter');
  await check(false,true);
  assert.equal(await tray.getAttribute('aria-checked'),'true');
  await tray.press('Space');
  assert.equal(await tray.getAttribute('aria-checked'),'false');
  assert.equal(await page.getAttribute('#close','aria-label'),'关闭窗口');
  await drag(login,true);
  await check(true,true);
  await drag(connect,false);
  await check(true,false);
  await page.keyboard.press('Escape');
  assert(await page.isVisible('#shortcuts') && await panel.isHidden());
  await gear.click();
  await check(true,false);
  await checkUpdates(page,view);
  await page.evaluate(()=>window.setState({launchAtLogin:false}));
  await check(false,false);
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>['launchAtLogin','autoConnect'].includes(op))),
    [['launchAtLogin',true],['launchAtLogin',false],['autoConnect',true],['launchAtLogin',true],['autoConnect',false]]);
  const idle=panel.getByRole('switch',{name:'智能休眠',exact:true});
  const showIdle=panel.getByRole('button',{name:'选择智能休眠时长'});
  const checkIdle=async (minutes,enabled)=>{
    assert(await page.getByRole('dialog',{name:'设置',exact:true}).isVisible());
    assert(await page.isHidden('#settingsTitle svg'));
    assert.equal(await idle.isChecked(),enabled);
    assert.equal(await page.textContent('#idleHint'),'空闲 '+minutes+' 分钟后释放内存');
    assert(await page.locator('#idleHint').evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight));
    assert(await page.isHidden('#idleOptions'));
  };
  await checkIdle(15,false);
  const rows=page.locator('#settingRows');
  await showSettingsRowsFrom(page,'#hideTaskbarIcon');
  const initialTop=await rows.evaluate(el=>el.scrollTop);
  const switchBox=await idle.locator('.switchTrack').boundingBox();
  await showIdle.click();
  assert(await page.getByRole('dialog',{name:'设置 智能休眠',exact:true}).isVisible());
  const [parent,separator,detail]=await panel.locator('#settingsTitle > *').evaluateAll(items=>items.map(el=>el.getBoundingClientRect().toJSON()));
  assert.deepEqual([separator.left-parent.right,separator.width,detail.left-separator.right],[8,14,8]);
  assert.equal(parent.top+parent.height/2,separator.top+separator.height/2);
  assert.equal(parent.top,detail.top);
  const checkmark=await panel.locator('#idleOptions button[aria-pressed="true"] svg').boundingBox();
  assert.equal(checkmark.x+checkmark.width/2,switchBox.x+switchBox.width/2);
  assert(await panel.locator('#idleOptions button').evaluateAll(buttons=>buttons.every(button=>{
    const row=button.getBoundingClientRect(),mark=button.querySelector('svg').getBoundingClientRect();
    return row.right-mark.x-mark.width/2===35 && row.y+row.height/2===mark.y+mark.height/2;
  })),'智能休眠勾号应与上一级开关、重置及复制文字共用中心线');
  assert(await rows.isHidden() && await page.isHidden('#checkUpdates'));
  assert.equal(await page.evaluate(contentHeight),homeHeight);
  assert.deepEqual(await panel.locator('#idleOptions button').allTextContents(),['5 分钟','15 分钟','30 分钟','60 分钟']);
  assert.equal(await page.evaluate(()=>document.activeElement.value),'15');
  assert(await panel.locator('#idleOptions button').evaluateAll(buttons=>buttons.every((b,i)=>{
    const bounds=b.getBoundingClientRect();
    return b.scrollWidth<=b.clientWidth && bounds.height===50 && bounds.bottom<=innerHeight &&
      (!i || bounds.top===buttons[i-1].getBoundingClientRect().bottom);
  })));
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await checkIdle(5,false);
  assert.equal(await rows.evaluate(el=>el.scrollTop),initialTop);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'showIdle');
  await drag(idle,true);
  await checkIdle(5,true);
  await page.click('#showIdle > svg');
  assert.equal(await page.evaluate(()=>document.activeElement.value),'5');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await checkIdle(5,true);
  await page.click('#idleHint');
  await page.getByRole('button',{name:'返回设置'}).click();
  await checkIdle(5,true);
  for(const value of [30,60,15]) {
    await showIdle.click();
    await panel.locator('#idleOptions button[value="'+value+'"]').click();
    await checkIdle(value,true);
    assert.equal(await rows.evaluate(el=>el.scrollTop),initialTop);
  }
  await idle.click();
  await checkIdle(15,false);
  await page.click('#idleTitle');
  assert.deepEqual(await panel.locator('#idleOptions button[aria-pressed="true"]').allTextContents(),['15 分钟']);
  assert.equal(await panel.locator('#idleOptions svg:visible').count(),1);
  await view('settings-idle');
  await page.click('#dismissSettings');
  await idle.press('Space');
  await checkIdle(15,true);
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>op==='idleMinutes'||op==='idleEnabled')),
    [['idleMinutes',5],['idleEnabled',true],['idleMinutes',30],['idleMinutes',60],['idleMinutes',15],
      ['idleEnabled',false],['idleEnabled',true]]);
  const unified=panel.getByRole('switch',{name:'Glimmer One',exact:true});
  assert.equal(await panel.locator('#showUnified,#shareFields,#unifiedPanel').count(),0);
  assert.equal(await page.textContent('#unifiedHint'),'切换模型时保持统一的模型 ID');
  await page.click('#unifiedTitle');
  assert(await unified.isChecked() && await rows.isVisible() && await page.isHidden('#sharePanel'));
  await panel.evaluate(el=>Promise.all(el.getAnimations({subtree:true}).filter(a=>a.timeline===document.timeline).map(a=>a.finished)));
  const [track,other]=await Promise.all([unified,tray].map(control=>control.locator('.switchTrack').boundingBox()));
  assert.equal(track.x,other.x);
  const idleArrow=await page.locator('#showIdle > svg').boundingBox();
  const idleTrack=await idle.locator('.switchTrack').boundingBox();
  assert.equal(idleTrack.x-idleArrow.x-idleArrow.width,12);
  assert.equal(idleTrack.x,track.x);
  assert.equal(idleArrow.y+idleArrow.height/2,idleTrack.y+idleTrack.height/2);
  await view('settings-access-row');
  await page.click('#dismissSettings');
  await page.click('#showShare');
  const sharing=page.locator('#sharePanel');
  const shareSwitch=sharing.getByRole('switch',{name:'启用共享',exact:true});
  assert.equal(await page.textContent('#shareTitle'),'网络共享');
  assert.equal(await sharing.getByRole('switch').count(),1);
  assert(await shareSwitch.isVisible() && await shareSwitch.isEnabled() && !await shareSwitch.isChecked(),
    '关闭网络共享时启用 Glimmer One 不自动开启共享');
  assert.match(await shareSwitch.getAttribute('aria-description'),/本机使用 Glimmer One/);
  assert.equal(await page.getAttribute('#shareToggle svg use','href'),'#i-network');
  assert(await page.isVisible('#shareFields') && await page.isEnabled('#shareLocalURL'));
  assert.equal(await page.textContent('#shareLocalURL'),'http://127.0.0.1:11434/v1');
  const shareGeometry=()=>sharing.locator('#shareToggle,#shareTrack,#shareReset').evaluateAll(controls=>controls.map(el=>{
    const {x,y,width,height}=el.getBoundingClientRect();
    return [x,y,width,height];
  }));
  const oneControls=await shareGeometry();
  const oneRows=await page.locator('#shareFields .row').evaluateAll(els=>els.map(el=>[el.firstChild.textContent,el.offsetTop,el.offsetHeight]));
  assert.deepEqual(oneRows.map(([name,,height])=>[name,height]),[['本机 API',42],['网络 API',42],['模型 ID',42],['访问密钥',42]]);
  const checkOneStatus=async text=>{
    assert.equal(await page.textContent('#shareStatus'),text);
    assert.deepEqual(await shareGeometry(),oneControls);
    assert(await page.locator('#shareStatus').evaluate(status=>{
      const {x,y,width,height}=status.getBoundingClientRect();
      const bottom=document.getElementById('shareFields').getBoundingClientRect().bottom;
      return status.scrollWidth<=status.clientWidth && x+width/2===innerWidth/2 &&
        Math.abs(y+height/2-(innerHeight+bottom)/2)<=1 && getComputedStyle(status).textAlign==='center';
    }),'Glimmer One 共享状态应完整居中，重置密钥位置不变');
  };
  const checkOneAddress=async()=>{
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:11439/v1');
    assert(await page.isEnabled('#shareURL') && await page.isEnabled('#shareKeyMask'));
  };
  await checkOneStatus('开启后可供局域网设备访问');
  await checkOneAddress();
  assert.equal(await page.textContent('#shareModel'),'Glimmer One');
  await drag(shareSwitch,true);
  assert(await shareSwitch.isChecked());
  await checkOneStatus('等待模型启动');
  await page.evaluate(()=>window.setState({oneSharing:true}));
  await checkOneStatus('收到请求自动唤醒模型');
  await page.evaluate(()=>window.setState({oneSharing:false}));
  await page.evaluate(()=>window.setState({phase:'loading'}));
  await checkOneStatus('正在启动模型');
  await checkOneAddress();
  await page.evaluate(()=>window.setState({phase:'ready',oneShareBusy:true}));
  assert(await shareSwitch.isDisabled());
  await checkOneStatus('正在开启共享');
  await checkOneAddress();
  await page.evaluate(()=>window.setState({oneShareBusy:false,oneShareError:'共享端口已占用'}));
  await checkOneStatus('共享已暂停');
  assert.equal(await page.textContent('#notice'),'共享端口已占用');
  await page.evaluate(()=>window.setOneShareDevices(1));
  await checkOneStatus('当前连接 1 台设备');
  await page.evaluate(()=>window.setOneShareDevices(0));
  await checkOneStatus('共享已暂停');
  await page.evaluate(()=>window.setState({shareEnabled:true,sharing:true,shareURL:'http://192.168.111.233:11435/v1',shareModel:'qwen4'}));
  await checkOneAddress();
  await page.evaluate(()=>window.setState({oneShareError:'',oneSharing:true,oneShareURL:'http://192.168.111.233:11439/v1'}));
  await checkOneStatus('等待设备接入');
  await page.evaluate(()=>window.setShareDevices(3));
  await checkOneStatus('等待设备接入');
  await page.evaluate(()=>window.setOneShareDevices(24));
  await checkOneStatus('当前连接 24 台设备');
  await page.evaluate(()=>window.setOneShareDevices(0));
  await page.evaluate(()=>window.setState({sleeping:true}));
  await checkOneStatus('模型已休眠 请求时唤醒');
  await page.evaluate(()=>window.setState({waking:true}));
  await checkOneStatus('正在唤醒模型');
  await page.evaluate(()=>window.setState({waking:false,sleeping:false}));
  await checkOneStatus('等待设备接入');
  await page.evaluate(()=>window.setState({unifiedPort:11436}));
  assert.equal(await page.textContent('#shareLocalURL'),'http://127.0.0.1:11436/v1');
  assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:11439/v1');
  assert.match(await page.textContent('#shareKeyMask'),/^•+$/);
  assert.equal(await page.textContent('#shareModel'),'Glimmer One');
  assert.equal(await page.getAttribute('#shareModel','aria-label'),'复制模型 ID');
  await view('share-one');
  for (const height of [360,homeHeight]) {
    await page.setViewportSize({width:390,height});
    assert(await sharing.evaluate(el=>{
      const [share,reset]=[...el.querySelectorAll('#shareTrack,#shareReset')].map(b=>b.getBoundingClientRect());
      return el.scrollHeight<=el.clientHeight && share.right<reset.left &&
        el.querySelector('#shareControls').offsetHeight===60 &&
        Math.abs(share.y+share.height/2-reset.y-reset.height/2)<1 &&
        [...el.querySelectorAll('#shareFields button span')].every(text=>text.scrollWidth<=text.clientWidth);
    }),'Glimmer One 共享开关与重置按钮应对齐，四项信息不被裁切');
    await checkOneStatus('等待设备接入');
  }
  for (const selector of ['#shareLocalURL','#shareModel','#shareURL','#shareKeyMask']) {
    await page.click(selector);
    assert.equal(await page.textContent(selector),'已复制');
  }
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>op==='oneShareCopy')),
    [['oneShareCopy','localURL'],['oneShareCopy','model'],['oneShareCopy','url'],['oneShareCopy','key']]);
  await page.evaluate(()=>window.cancelReset=true);
  await page.click('#shareReset');
  assert.equal(await page.textContent('#shareReset'),'重置密钥');
  await page.evaluate(()=>{window.cancelReset=false;window.resetError='密钥保存失败。';});
  await page.click('#shareReset');
  assert.equal(await page.textContent('#shareReset'),'重置密钥');
  assert.equal(await page.textContent('#notice'),'密钥保存失败');
  await page.evaluate(()=>window.resetError='');
  await page.click('#shareReset');
  assert.equal(await page.textContent('#shareReset'),'已重置');
  await page.click('#notice');
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>['share','shareCopy','resetShareKey','oneShare','resetOneShareKey'].includes(op)).map(([op])=>op)),
    ['oneShare','resetOneShareKey','resetOneShareKey','resetOneShareKey']);
  await shareSwitch.press('Space');
  assert(!await shareSwitch.isChecked());
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>op==='oneShare').map(([,v])=>v)),[true,false]);
  await checkOneStatus('开启后可供局域网设备访问');
  await page.evaluate(()=>window.setOneShareDevices(1));
  await checkOneStatus('当前连接 1 台设备');
  await page.evaluate(()=>window.setOneShareDevices(0));
  await checkOneAddress();
  await page.click('#shareLocalURL');
  assert.equal(await page.textContent('#shareLocalURL'),'已复制');
  assert.equal(await page.textContent('#shareModel'),'Glimmer One');
  await page.waitForFunction(()=>document.getElementById('shareLocalURL').textContent!=='已复制');
  await page.evaluate(()=>window.setState({phase:'off',oneSharing:false,sharing:false,shareURL:'',shareModel:''}));
  await checkOneStatus('开启后可供局域网设备访问');
  assert.deepEqual(await page.locator('#shareFields button').allTextContents(),
    ['http://127.0.0.1:11436/v1','http://192.168.111.233:11439/v1','Glimmer One','••••••••••••']);
  for (const selector of ['#shareLocalURL','#shareModel','#shareURL','#shareKeyMask']) {
    await page.click(selector);
    assert.equal(await page.textContent(selector),'已复制');
  }
  await page.evaluate(()=>{window.offline=true;document.dispatchEvent(new Event('visibilitychange'));});
  assert.equal(await page.textContent('#shareURL'),'未连接局域网');
  assert(await page.isDisabled('#shareURL') && await page.isEnabled('#shareKeyMask'));
  await page.evaluate(()=>window.offline=false);
  await shareSwitch.click();
  assert(await shareSwitch.isChecked());
  await page.keyboard.press('Escape');
  await page.click('#settings');
  await gear.click();
  await unified.press('Space');
  assert(await rows.isVisible() && !await unified.isChecked());
  await page.evaluate(()=>window.notify('sharePanel'));
  assert(await shareSwitch.isChecked(),'开启共享时退出 Glimmer One，单模型共享仍开启');
  assert.deepEqual(await shareGeometry(),oneControls,'两种模式复用同一排开关和重置按钮');
  assert(await page.isVisible('#shareFields'));
  assert.equal(await page.textContent('#shareLocalURL'),'http://127.0.0.1:11434/v1');
  assert.deepEqual(await page.locator('#shareFields .row').evaluateAll(els=>els.map(el=>[el.firstChild.textContent,el.offsetTop,el.offsetHeight])),oneRows);
  assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
  assert.notEqual(await page.textContent('#shareModel'),'Glimmer One');
  assert.equal(await page.textContent('#shareReset'),'重置密钥');
  await page.keyboard.press('Escape');
  await page.click('#settings');
  await gear.click();
  await unified.press('Enter');
  await page.evaluate(()=>window.notify('sharePanel'));
  assert(await shareSwitch.isChecked() && await page.isVisible('#shareFields'),'单模型正在共享时开启 Glimmer One，网络共享仍开启');
  await drag(shareSwitch,false);
  await page.keyboard.press('Escape');
  await page.click('#settings');
  await gear.click();
  await unified.scrollIntoViewIfNeeded();
  await drag(unified,false);
  await page.evaluate(()=>window.notify('sharePanel'));
  assert(!await shareSwitch.isChecked() && await page.isVisible('#shareFields'),'关闭共享后退出 Glimmer One，单模型仍不共享');
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>op==='oneShare').map(([,v])=>v)),[true,false,true,false]);
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(([op])=>op==='unifiedAccess').map(([,v])=>v)),[true,false,true,false]);
  assert.equal(await page.evaluate(contentHeight),homeHeight);
  await page.keyboard.press('Escape');
  await page.click('#settings');
  await gear.click();
  await page.click('#dismissSettings');
  assert(await page.locator('#shortcuts').evaluate(el=>!el.getAnimations({subtree:true}).length),'从设置返回功能时不播放入场动画');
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
  assert.deepEqual([off.w,off.h],[40,22]);
  assert.deepEqual(await page.locator('#shareThumb').evaluate(el=>[el.offsetWidth,el.offsetHeight]),[18,18]);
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
  await page.mouse.move(off.x+18,off.y);
  const on=await sample();
  assert.equal(on.x,off.x+18);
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
  await page.mouse.move(partial.x,on.y);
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
  await page.locator('#shareToggle').press('Enter');
  await settle();
  assert.deepEqual(await sample(),on);
  await track.click();
  await settle();
  assert.deepEqual(await sample(),off);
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
  await button.click();
  assert.equal(await button.textContent(),'已复制');
  assert(await button.evaluate(el=>el.getAnimations({subtree:true}).some(a=>a.transitionProperty==='opacity')));
  await page.evaluate(()=>window.setState({endpoint:'http://127.0.0.1:11435'}));
  assert.equal(await button.textContent(),'127.0.0.1:11435');
  await page.evaluate(()=>window.setState({endpoint:'http://127.0.0.1:11434'}));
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
    const ramps=get('toggle').getAnimations().filter(a=>a.transitionProperty?.startsWith('--action-'));
    const mid=ramps.map(ramp=>{ramp.currentTime=140;return ramp.effect.getTiming().duration;});
    const middle=action();
    await Promise.all(ramps.map(ramp=>ramp.finished));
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
    const settle=()=>new Promise(requestAnimationFrame);
    await settle();
    const shareFields=()=>[document.querySelector('#shareToggle .title'),
      ...document.querySelectorAll('#shareFields .row,#shareFields button')].map(appearance);
    const shared=[shareFields()];
    window.setState({shareEnabled:true,shareBusy:true});
    shared.push(shareFields());
    phase('starting');
    const statuses=[get('shareModel').textContent];
    for(const next of ['loading','ready']){phase(next);statuses.push(get('shareModel').textContent);}
    window.setState({sharing:true,shareBusy:false,shareURL:'http://192.168.111.233:65535/v1'});
    await settle();
    statuses.push(get('shareModel').textContent);
    shared.push(shareFields());
    await get('shareURL').onclick();
    let clearWrites=0;
    const addressChanges=new MutationObserver(records=>{clearWrites+=records.length;});
    addressChanges.observe(get('shareURL'),{childList:true});
    get('shareToggle').click();
    await settle();
    addressChanges.disconnect();
    const retained=Array.from(document.querySelectorAll('#shareFields button'),b=>[b.disabled,b.textContent]);
    return {fields,starting,loading,rewrites,mid,middle,ready,short,disabled,off,long,shared,statuses,clearWrites,retained};
  });
  for(const fields of [result.fields,result.shared])for(const value of fields)assert.deepEqual(value,fields[0]);
  assert.deepEqual(result.starting.slice(0,2),['加载中','加载中']);
  assert.deepEqual(result.starting,result.loading);
  assert.equal(result.rewrites,0);
  assert.deepEqual(result.mid,[280,280,280]);
  assert.notEqual(result.middle[2].backgroundImage,result.ready[2].backgroundImage);
  assert.notEqual(result.middle[2].backgroundImage,result.loading[2].backgroundImage);
  assert.deepEqual(result.ready,result.short);
  assert(result.disabled);
  assert.deepEqual(result.off.slice(0,2),['已停止','启动模型']);
  assert.deepEqual(result.long.slice(0,2),['正在停止','正在停止']);
  assert.equal(result.long[2].backgroundImage,result.ready[2].backgroundImage);
  assert(result.statuses.every(text=>text===result.statuses[0] && text && text!=='加载中'));
  assert.equal(result.clearWrites,0);
  assert(result.retained.every(([disabled,text])=>!disabled && text!=='—'));
}
async function checkRetry(page){
  const error='未找到 llama-server.exe，请检查 llama.cpp。';
  const update=patch=>page.evaluate(patch=>window.setState(patch),patch);
  const layout=()=>page.evaluate(()=>['main','model','contextControl','toggle'].map(id=>{
    const {x,y,width,height}=document.getElementById(id).getBoundingClientRect();
    return [x,y,width,height];
  }));
  await update({phase:'off'});
  const baseline=await layout();
  assert.equal(await page.evaluate(contentHeight),366);
  assert.equal(await page.locator('#hint,#error,#shareError,#log').count(),0);
  const notice=page.locator('#notice');
  await update({phase:'starting'});
  assert.equal(await page.textContent('#phase'),'加载中');
  assert.deepEqual(await layout(),baseline);
  const progress=page.locator('#toggle svg');
  assert(await progress.isVisible());
  const motion=()=>progress.evaluate(el=>getComputedStyle(el).transform);
  const start=await motion();
  await update({phase:'loading'});
  await page.waitForTimeout(180);
  assert.notEqual(await motion(),start,'启动与加载阶段应有持续转动的进度环');
  // Keep this preference through reload and all subsequent interaction checks.
  await page.emulateMedia({reducedMotion:'reduce'});
  const before=await motion();
  await page.waitForTimeout(250);
  assert.notEqual(await motion(),before,'系统减少动态效果时加载环仍应旋转');
  assert(await progress.evaluate(el=>el.getAnimations().some(a=>a.animationName==='spin' && a.effect.getTiming().duration===900)));
  await update({phase:'stopping',error});
  await update({phase:'off'});
  assert(await progress.isHidden());
  assert.deepEqual(await layout(),baseline);
  await page.waitForTimeout(200);
  assert(await page.isVisible('header') && await page.isVisible('#titlebar'));
  assert.equal(await page.locator('header').evaluate(el=>getComputedStyle(el).opacity),'1');
  assert(await notice.evaluate(el=>{
    const s=getComputedStyle(el),rect=el.getBoundingClientRect();
    return s.position==='fixed' && s.fontSize==='12.5px' && s.fontWeight==='500' &&
      document.fonts.check('12.5px "Chiron GoRound TC VF"',el.textContent) &&
      el.scrollWidth<=el.clientWidth && rect.height===34 && rect.top===43 &&
      rect.width<=344 && Math.abs(rect.x+rect.width/2-innerWidth/2)<1;
  }));
  const width=(await notice.boundingBox()).width;
  const appearance=()=>page.evaluate(()=>['#toggle','main .refresh'].map(selector=>{
    const {color,opacity}=getComputedStyle(document.querySelector(selector));
    return [color,opacity];
  }));
  const painted=await appearance();
  for (const phase of ['starting','loading','stopping','off']) {
    await update({phase,error:['starting','loading'].includes(phase)?'':error});
    assert.equal(await page.textContent('#phase'),'已停止');
    assert.equal(await page.textContent('#toggle'),'启动模型');
    assert.equal(await notice.textContent(),'未找到 llama-server.exe 请检查 llama.cpp');
    assert(await notice.isVisible());
    assert.equal(await notice.evaluate(el=>el.getAnimations().length),0);
    assert.equal(await page.isDisabled('#toggle'),phase!=='off');
    assert.deepEqual(await layout(),baseline);
    assert.deepEqual(await appearance(),painted);
  }
  await update({phase:'starting',error:''});
  await update({phase:'loading'});
  await page.waitForFunction(()=>document.getElementById('phase').textContent==='加载中');
  assert(await page.isEnabled('#toggle'));
  assert.equal(await page.getAttribute('#toggle','title'),'取消加载');
  await page.click('#toggle');
  assert.equal(await page.textContent('#phase'),'已停止');
  assert(await progress.isHidden());
  assert.deepEqual(await layout(),baseline);
  await update({error:'MLX-LM： 请选择「添加目录」！'});
  assert.equal(await notice.textContent(),'MLX-LM 请选择「添加目录」');
  await update({error:'模型未启动。'});
  assert((await notice.boundingBox()).width<width);
  await update({phase:'starting',error:''});
  await update({phase:'ready'});
  await page.waitForTimeout(350);
  assert.equal(await page.textContent('#phase'),'运行中');
  assert(await progress.isHidden());
  assert(await notice.isHidden() && await page.isVisible('header'));
  assert.deepEqual(await layout(),baseline);
  assert.equal(await page.getAttribute('#toggle','title'),'');
}
async function holdKey(page,key) {
  await page.keyboard.down(key);
  await page.keyboard.down(key);
  await page.keyboard.up(key);
}
async function checkInterruptedActions(page) {
  const saved=await page.evaluate(()=>window.glimmer.invoke('state'));
  const update=patch=>page.evaluate(patch=>window.setState(patch),patch);
  const calls=()=>page.evaluate(()=>window.calls.map(([op])=>op).filter(op=>op==='start'||op==='stop'));
  const before=await calls();
  const toggle=page.locator('#toggle');
  await toggle.hover();
  for (const [phase,next] of [
    ['off',{phase:'ready'}],['ready',{phase:'off'}],['ready',{selected:saved.models[1]}],
    ['ready',{borrowed:true}],['loading',{phase:'ready'}]
  ]) {
    await update({phase,selected:saved.selected,borrowed:false});
    await page.mouse.down();
    await update(next);
    await page.mouse.up();
    assert.deepEqual(await calls(),before,'按下后状态或模型变化，松开不执行另一项操作');
  }
  await toggle.focus();
  await page.keyboard.down('Space');
  await update({phase:'off'});
  await page.keyboard.up('Space');
  assert.deepEqual(await calls(),before);
  await holdKey(page,'Enter');
  assert.deepEqual(await calls(),[...before,'start'],'按住回车启动后不能立即停止');
  await update({phase:'starting'});
  await page.mouse.down();
  await update({phase:'loading'});
  await page.mouse.up();
  assert.deepEqual(await calls(),[...before,'start','stop'],'启动转入加载期间仍能单击取消');
  await update(saved);
  await page.focus('#appIcon');
  await holdKey(page,'Enter');
  assert(await page.isVisible('#shortcuts') && await page.locator('#showShare:focus').count());
  await page.evaluate(()=>window.delayAbout=true);
  await page.click('#showAbout');
  await page.click('#appIcon');
  await page.click('#appIcon');
  await page.evaluate(()=>{window.delayAbout=false;window.finishAbout();});
  assert(await page.isVisible('#shortcuts'),'上一次的关于软件请求不应覆盖重新打开的功能页');
  await page.click('#showSettings');
  await page.evaluate(()=>{
    window.notify('update',{phase:'available'});
    window.notify('sharePanel');
    window.notify('browse');
  });
  assert(await page.isVisible('#settingsPanel') && await page.isVisible('#updateDialog'));
  await holdKey(page,'Escape');
  assert(await page.locator('#search:focus').count(),'更新弹窗退出后只打开最后请求的页面并聚焦');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const row=page.locator('#items .entry:focus');
  const name=await row.getAttribute('aria-label');
  await update({selected:saved.models[2]});
  assert.equal(await row.getAttribute('aria-label'),name,'模型顺序变化时应保留原有键盘焦点');
  await update({models:[saved.models[2]]});
  assert(await page.locator('#search:focus').count());
  await update({phase:'loading'});
  assert(await page.locator('#appIcon:focus').count(),'后台切换模型时焦点应回到可用控件');
  await update(saved);
  await page.focus('#contextControl');
  await page.keyboard.down('Shift');
  await holdKey(page,'Enter');
  await page.keyboard.up('Shift');
  assert(await page.isVisible('#contextPicker'));
  await page.keyboard.press('Escape');
  await page.evaluate(()=>window.notify('sharePanel'));
  const commands=()=>page.evaluate(()=>window.calls.filter(([op])=>['share','oneShare','resetShareKey','resetOneShareKey'].includes(op)));
  const previous=await commands();
  for (const [button,unifiedAccess] of [['#shareReset',true],['#shareToggle .title',false]]) {
    await page.hover(button);
    await page.mouse.down();
    await update({unifiedAccess});
    await page.mouse.up();
    assert.deepEqual(await commands(),previous,'切换 Glimmer One 时不能重置另一把密钥或误开共享');
  }
  await page.keyboard.press('Escape');
  await update(saved);
}
async function checkAutomaticTransitions(page) {
  const saved=await page.evaluate(()=>window.glimmer.invoke('state'));
  const api={id:'live',backend:'本机 API',name:'local-chat',badges:['本机 API'],maxContext:1048576};
  assert.equal(saved.autoConnect,false);
  await page.click('#model');
  await page.click('.entry.current');
  assert(await page.evaluate(()=>window.calls.some(([name,id])=>name==='select' && id==='q')),
    '重选当前模型也应检测是否已有运行中的引擎');
  await page.evaluate(selected=>window.setState({selected}),api);
  assert.equal(await page.textContent('#actual'),'引擎管理 · 最高 1M');
  assert(await page.locator('#actual').evaluate(el=>{
    const style=getComputedStyle(el);
    return el.clientWidth>=el.scrollWidth && el.clientHeight===26 && el.clientHeight>=el.scrollHeight &&
      style.fontSize==='13px' && style.backgroundImage==='none' && style.borderWidth==='0px' &&
      el.getBoundingClientRect().right===document.getElementById('copy').getBoundingClientRect().right;
  }));
  await page.evaluate(()=>window.setState({actualContext:32768,controlled:true,phase:'ready'}));
  assert.equal(await page.textContent('#actual'),'32K');
  await page.evaluate(saved=>window.setState({...saved,actualContext:null,controlled:false}),saved);
  await page.click('#contextControl');
  await page.evaluate(()=>window.setState({controlled:true}));
  assert(await page.isVisible('#contextPicker') && await page.isDisabled('#sizes button'));
  await page.keyboard.press('Escape');
  assert(await page.locator('#actual:focus').count());
  await page.evaluate(()=>window.setState({controlled:false,selected:null,models:[]}));
  assert.equal(await page.textContent('#contextText'),'—');
  assert(await page.isDisabled('#contextControl'));
  await page.evaluate(saved=>window.setState(saved),saved);
  await page.evaluate(()=>window.notify('sharePanel'));
  await page.waitForFunction(()=>document.getElementById('shareModel').textContent!=='');
  const copies=()=>page.evaluate(()=>window.calls.filter(([op,field])=>op==='shareCopy' && field==='model').length);
  const before=await copies();
  await page.evaluate(selected=>{
    window.delayShare=true;
    window.setState({selected});
    document.getElementById('shareModel').click();
    window.delayShare=false;
  },api);
  assert.equal(await copies(),before,'旧模型尚在展示时不能复制新模型 ID');
  await page.evaluate(()=>window.shareReply());
  assert.equal(await page.textContent('#shareModel'),api.name);
  await page.click('#shareModel');
  assert.equal(await copies(),before+1);
  await page.keyboard.press('Escape');
  await page.evaluate(saved=>window.setState(saved),saved);
}
async function checkUsageUpdates(browser,url){
  const page=await browser.newPage({viewport:{width:390,height:366},locale:'zh-CN'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(preload,modelRules);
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
  assert.deepEqual(await page.evaluate(async()=>{
    const {selected}=await window.glimmer.invoke('state');
    const api={...selected,backend:'本机 API',badges:['本机 API'],capabilities:[]};
    return [api,{...api,capabilities:['视觉']},selected].map(model=>{
      window.setState({selected:model});
      return document.querySelector('#usageRows .usageRow:last-child img').getAttribute('src');
    });
  }),['Lucide/box.svg','Lucide/square-text.svg','Lucide/square-text.svg']);
  assert.equal(await sum(),'1.00','补齐模型能力不清空现有用量');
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
  assert.equal(await page.locator('#usageRows .usageName').last().textContent(),'Gemma-4');
  const refreshPaint=await controlPaint(page,'#refreshUsage');
  await page.evaluate(()=>{window.delayUsage=true;document.getElementById('refreshUsage').click();});
  assert(await page.isDisabled('#refreshUsage'));
  assert.deepEqual(await controlPaint(page,'#refreshUsage'),refreshPaint);
  await page.evaluate(fresh=>{window.delayUsage=false;window.releaseUsage(fresh);},data(5));
  assert.equal((await polls()).at(-1),true);
  await page.evaluate(()=>document.getElementById('dismissUsage').click());
  const before=(await polls()).length;
  await page.clock.fastForward(59999);
  assert.equal((await polls()).length,before);
  await page.clock.fastForward(1);
  assert.equal((await polls()).length,before+1);
  await page.evaluate(()=>{window.delayUsage=true;});
  await page.clock.fastForward(60000);
  await page.evaluate(()=>{
    for (const id of ['appIcon','showSettings','resetUsage']) document.getElementById(id).click();
  });
  await page.click('#confirmReset');
  await page.evaluate(old=>window.releaseUsage(old),data(99));
  await page.evaluate(()=>{
    for (const id of ['notice','dismissSettings','showUsage']) document.getElementById(id).click();
  });
  assert.equal(await sum(),'0.00','重置后首次打开用量页不闪现缓存或旧查询结果');
  await page.evaluate(fresh=>{window.delayUsage=false;window.releaseUsage(fresh);},data(1));
  assert.equal(await sum(),'1.00');
  await page.evaluate(()=>document.getElementById('dismissUsage').click());
  await page.emulateMedia({reducedMotion:'reduce'});
  const notice=page.locator('#notice');
  const noticeHidden=async()=>{
    await notice.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    return notice.isHidden();
  };
  const memoryWarning='系统可用内存不足 请先释放内存';
  await page.evaluate(()=>window.glimmer.invoke('select','q'));
  assert(await noticeHidden(),'仅切换大模型不应提示');
  await page.evaluate(()=>window.setState({phase:'loading'}));
  await page.evaluate(()=>window.notify('memoryPressure','low'));
  assert.equal(await notice.textContent(),memoryWarning);
  assert(await notice.evaluate(el=>el.getAnimations().some(a=>a.transitionProperty==='opacity')));
  await notice.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
  await page.evaluate(()=>window.setState({phase:'ready',memoryPressure:'low'}));
  assert(await notice.isVisible());
  await page.clock.fastForward(4001);
  await page.evaluate(async()=>{
    window.setState({phase:'off',memoryPressure:''});
    await window.glimmer.invoke('select','g');
    window.setState({phase:'ready',memoryPressure:'low'});
    window.notify('memoryPressure','low');
  });
  assert(await noticeHidden(),'同一轮内存压力切换模型也不重复提醒');
  await page.evaluate(()=>{
    window.notify('memoryPressure','normal');
    window.setState({error:'请先处理错误。',memoryPressure:'low'});
  });
  assert.equal(await notice.textContent(),'请先处理错误');
  await page.clock.fastForward(4001);
  assert.equal(await notice.textContent(),memoryWarning,'应等已有错误结束再显示内存提醒');
  await page.evaluate(()=>window.notify('memoryPressure','normal'));
  assert(await noticeHidden());
  await page.evaluate(()=>{
    window.notify('update',{phase:'current'});
    window.notify('memoryPressure','low');
    window.notify('memoryPressure','normal');
  });
  assert.equal(await notice.textContent(),'已是最新版本');
  await page.clock.fastForward(4001);
  assert(await noticeHidden(),'如果通知消失前已经恢复，不再延迟弹出内存提示');
  await hidden(true);
  await page.evaluate(()=>window.notify('memoryPressure','low'));
  assert(await noticeHidden());
  await hidden(false);
  assert.equal(await notice.textContent(),memoryWarning);
  await page.evaluate(()=>window.setState({phase:'off',memoryPressure:'',error:''}));
  assert(await noticeHidden(),'已停止时撤销内存提示');
  await page.evaluate(()=>window.setState({error:'模型未启动。'}));
  await notice.hover();
  await page.clock.fastForward(4500);
  assert(await notice.isVisible(),'悬停时暂停通知计时');
  await page.mouse.move(0,0);
  await page.clock.fastForward(3500);
  await page.evaluate(()=>{window.setState({error:'',phase:'starting'});window.setState({error:'模型未启动。',phase:'off'});});
  await page.clock.fastForward(3500);
  assert(await notice.isVisible(),'重试失败刷新同一通知的计时');
  await page.clock.fastForward(501);
  assert(await noticeHidden());
  await page.evaluate(()=>window.setState({}));
  assert(await notice.isHidden(),'状态刷新不重发通知');
  await page.evaluate(()=>{window.totals.failed=true;window.notify('usagePanel');});
  assert.match(await notice.textContent(),/用量记录读写失败/);
  await page.clock.fastForward(3000);
  await page.clock.fastForward(1100);
  assert(await noticeHidden(),'持续读取失败不反复弹出');
  await page.evaluate(()=>{window.totals.failed=false;window.totals.unavailable=true;});
  await page.clock.fastForward(3000);
  assert.match(await notice.textContent(),/无法读取部分本机用量/);
  await page.evaluate(()=>{
    document.getElementById('dismissUsage').click();
    window.setState({phase:'ready',readySince:Date.now()-10000,apiGenerating:true});
  });
  const runtime=()=>page.textContent('#runtime');
  const pulse=()=>page.locator('#status').evaluate(el=>getComputedStyle(el,'::before').animationPlayState);
  assert.equal(await runtime(),'00:00:10');
  await hidden(true);
  await page.clock.fastForward(65000);
  assert.equal(await runtime(),'00:00:10','隐藏窗口时不再每秒绘制运行时间');
  assert.equal(await pulse(),'paused');
  await hidden(false);
  assert.equal(await runtime(),'00:01:15','显示窗口立即补齐运行时间');
  assert.equal(await pulse(),'running');
  for(const control of ['appIcon','model']) {
    await page.evaluate(id=>document.getElementById(id).click(),control);
    const before=await runtime();
    await page.clock.fastForward(5000);
    assert.equal(await runtime(),before,'后台页面不重绘运行时间');
    assert.equal(await pulse(),'paused');
    await page.keyboard.press('Escape');
    assert.equal(await pulse(),'running');
  }
  assert.equal(await runtime(),'00:01:25');
  await page.clock.fastForward(1000);
  assert.equal(await runtime(),'00:01:26');
  assert.deepEqual(errors,[]);
  await page.close();
}
async function checkComposerAlignment(chat){
  const original=await chat.evaluate(async()=>(await window.glimmer.invoke('state')).selected);
  const photo={id:'photo',name:'Qwen-Image',imageMode:'strength'};
  for(const selected of [original,photo]){
    await chat.evaluate(selected=>window.setState({phase:'ready',selected}),selected);
    await chat.evaluate(()=>document.fonts.ready);
    const hint=selected.imageMode?'输入提示词':'输入消息';
    assert.equal(await chat.getAttribute('#message','placeholder'),hint);
    for(const text of ['',hint]){
      await chat.fill('#message',text);
      const png=await chat.screenshot({caret:'hide'});
      const result=await chat.evaluate(async data=>{
        const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
        const ctx=new OffscreenCanvas(image.width,image.height).getContext('2d');
        ctx.drawImage(image,0,0);
        const rect=selector=>document.querySelector(selector).getBoundingClientRect();
        const box=rect('#composer'),field=rect('#message'),scale=devicePixelRatio;
        const x=Math.ceil(field.left*scale),y=Math.ceil((box.top+4)*scale),width=Math.ceil(90*scale);
        const pixels=ctx.getImageData(x,y,width,Math.floor((box.height-8)*scale)).data;
        let top=Infinity,bottom=-Infinity;
        for(let i=1;i<pixels.length;i+=4) if(pixels[i]>100){
          const row=y+Math.floor(i/(4*width));
          top=Math.min(top,row);
          bottom=Math.max(bottom,row+1);
        }
        const center=box.top+box.height/2;
        const buttons=['#attach','#send'].every(id=>{
          const button=rect(id),icon=rect(id+' svg');
          if (!button.width) return id==='#attach';
          const mid=button.x+button.width/2;
          return button.y+button.height/2===center && icon.y+icon.height/2===center &&
            icon.x+icon.width/2===mid && (id==='#attach'?mid-box.left:box.right-mid)===24;
        });
        return [box.width,box.height,field.width,buttons,Math.abs((top+bottom)/2-scale*center)];
      },png.toString('base64'));
      assert.deepEqual(result.slice(0,4),[344,42,selected.imageMode?248:283,true]);
      assert(result[4]<=0.75,hint+' 提示与实字中心应在输入框中线 1 个物理像素内');
      if (text) assert(await chat.evaluate(()=>{
        const clear=document.getElementById('clear'), close=document.getElementById('dismissChat');
        const matching=['color','backgroundImage','border','borderRadius','cornerShape'].every(
          key=>getComputedStyle(clear)[key]===getComputedStyle(close)[key]);
        return matching && [clear,close].every(button=>{
          const box=button.getBoundingClientRect(),icon=button.querySelector('img,svg').getBoundingClientRect();
          return !button.disabled && box.width===26 && box.height===26 && icon.width===13 && icon.height===13 &&
            icon.x+icon.width/2===box.x+box.width/2 && icon.y+icon.height/2===box.y+box.height/2;
        });
      }),'清空、收起图标应居中并共用按钮尺寸和样式');
    }
    await chat.fill('#message','');
  }
  await chat.evaluate(selected=>window.setState({selected}),original);
}
async function checkChatWrap(chat){
  const url='https://glimmer.dev/models/testing';
  const word='InformationProcessing';
  const turns=[{role:'user',content:'请帮我访问 '+url+' 看看这是什么'},
    {role:'assistant',content:'我会继续核对这个例子中 '+word+' 的含义和用法。'}];
  const highlights=()=>chat.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return [...CSS.highlights.get('wrapped')].map(range=>range.toString());
  });
  await chat.evaluate(turns=>window.setState({phase:'ready',turns}),turns);
  assert.deepEqual(await highlights(),[url,word]);
  const longInput='https://localhost/'+('x'.repeat(1200));
  await chat.fill('#message',longInput);
  assert(await chat.evaluate(()=>{
    const box=id=>document.getElementById(id).getBoundingClientRect();
    return box('composer').width===344 && box('turns').width===344 &&
      box('send').right<innerWidth && box('dismissChat').right===innerWidth-23;
  }),'粘贴长网址不能挤走发送或收起按钮');
  await chat.fill('#message','');
  const data=await chat.locator('.bubble').evaluateAll(nodes=>nodes.map(el=>{
    const range=document.createRange(), selection=getSelection();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    const text=selection.toString();
    selection.removeAllRanges();
    const [first,last]=range.getClientRects();
    const width=el.clientWidth-22;
    return [text,getComputedStyle(el,'::highlight(wrapped)').color,
      Math.abs(first.width-width)<1 && Math.abs(first.left-last.left)<1 && last.width<width-30,
      el.scrollWidth===el.clientWidth && getComputedStyle(el).textJustify==='inter-character'];
  }));
  assert.deepEqual(data,[[turns[0].content,'rgb(167, 217, 255)',true,true],
    [turns[1].content,'rgb(255, 209, 138)',true,true]],'两端对齐，末行不拉伸，选择复制保留原文');
  await chat.setViewportSize({width:680,height:350});
  await chat.waitForFunction(()=>CSS.highlights.get('wrapped').size===0);
  assert.deepEqual(await highlights(),[],'同一词重新排入单行时取消着色');
  await chat.setViewportSize({width:390,height:350});
  await chat.waitForFunction(()=>CSS.highlights.get('wrapped').size===2);
  assert.deepEqual(await highlights(),[url,word]);
  await chat.evaluate(()=>window.setState({turns:[
    {role:'user',content:'嗯'},{role:'assistant',content:'好的'}]}));
  assert(await chat.locator('.bubble').evaluateAll(nodes=>nodes.length===2 && nodes.every(el=>{
    const range=document.createRange();
    range.selectNodeContents(el);
    return Math.abs(el.getBoundingClientRect().width-range.getBoundingClientRect().width-24)<1;
  })),'双方短气泡都应按内容宽度收缩');
  const path='C:\\Users\\Local\\Models\\Qwen4-35B-A3B';
  await chat.evaluate(()=>{
    window.setState({turns:[]});
    window.setState({turns:[{role:'assistant',content:'short\nword\n请查看这个路径中的文件夹 '}],generating:true,replyId:12});
  });
  assert.deepEqual(await highlights(),[],'主动换行的短词和中文不着色');
  await chat.evaluate(path=>window.notify('reply',{text:path,replyId:12,offset:document.querySelector('.bubble').textContent.length}),path);
  assert.deepEqual(await highlights(),[path],'流式回复里的完整跨行路径着色');
  assert.deepEqual(await chat.evaluate(()=>{
    const el=document.querySelector('.bubble'), r=document.createRange(), selection=getSelection();
    r.setStart(el.firstChild,0);
    r.setEnd(el.firstChild,5);
    selection.removeAllRanges();
    selection.addRange(r);
    for (const text of ['\n ','  ',' next']) window.notify('reply',{replyId:12,offset:el.textContent.length,text});
    return [selection.toString(),el.textContent.endsWith('\n    next'),el.querySelector('.indent')?.textContent];
  }),['short',true,'    '],'选中回复准备复制时，继续生成不丢失选区和跨批次缩进');
  await chat.evaluate(word=>window.setState({turns:[{role:'assistant',content:'一段很长的消息。'.repeat(500)+'\n请继续解释这个英文单词 '+word}]}),word);
  assert.deepEqual(await highlights(),[word],'长回复末尾的跨行词仍可着色');
  await chat.evaluate(()=>{document.getElementById('turns').scrollTop=0;});
  assert.deepEqual(await highlights(),[],'滚动时仅测量可见内容');
  const code=Array.from({length:1000},(_,i)=>'  long_identifier_abcdefghijklmnopqrstuvwxyz_'+i).join('\n');
  await chat.evaluate(code=>{
    window.setState({turns:[]});
    window.setState({turns:[{role:'assistant',content:code}]});
  },code);
  const tail=await highlights();
  assert(tail.length<16 && tail.at(-1)?.endsWith('_999'),'长代码块仅计算当前视口附近的折行词');
  await chat.evaluate(()=>{document.getElementById('turns').scrollTop=0;});
  assert((await highlights())[0]?.endsWith('_0'),'回到顶部后应重新标记折行词');
}
async function checkTranscriptLoad(chat) {
  const result=await chat.evaluate(async()=>{
    const frame=()=>new Promise(requestAnimationFrame);
    const viewport=document.getElementById('turns'), log=document.getElementById('messages');
    const atEnd=()=>viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<=1;
    let turns=Array.from({length:100},(_,i)=>({role:i%2?'assistant':'user',content:'历史消息 '+i}));
    const reply=turns.at(-1);
    reply.content='选区保留 '+('一段很长的消息 abcdefghijklmnopqrstuvwxyz '.repeat(700));
    window.setState({turns,generating:true,replyId:80});
    await frame(); await frame();
    const text=log.lastElementChild.lastElementChild.firstChild, selection=getSelection(), range=document.createRange();
    range.setStart(text,0);
    range.setEnd(text,4);
    selection.removeAllRanges();
    selection.addRange(range);
    // Count layout reads, not wall time, so this test works on slower machines too.
    const height=Object.getOwnPropertyDescriptor(Element.prototype,'scrollHeight').get;
    let reads=0;
    Object.defineProperty(viewport,'scrollHeight',{configurable:true,get(){reads++;return height.call(viewport);}});
    const append=text=>{
      window.notify('reply',{replyId:80,offset:reply.content.length,text});
      reply.content+=text;
    };
    for (let i=0;i<300;i++) append(i%10 ? '测试' : '\n  继续');
    await frame();
    delete viewport.scrollHeight;
    const tail=log.lastElementChild.lastElementChild;
    const streamed=tail.textContent===reply.content && selection.toString()==='选区保留' && atEnd();
    selection.removeAllRanges();
    append('\n'.repeat(20));
    viewport.scrollTop=0;
    await frame();
    const keptPosition=viewport.scrollTop===0;
    append('收起前尚未绘制');
    window.notify('chat',false);
    await frame();
    const suspended=!CSS.highlights.has('wrapped');
    window.notify('chat',true);
    window.setState({turns,generating:false});
    const observer=new MutationObserver(()=>{});
    observer.observe(log,{childList:true});
    for (let i=0;i<50;i++) {
      turns=turns.slice(2).concat({role:'user',content:'问题 '+i},{role:'assistant',content:'回答 '+i});
      window.setState({turns});
    }
    const added=observer.takeRecords().reduce((n,change)=>n+change.addedNodes.length,0);
    observer.disconnect();
    const retained=log.children.length===100 && log.firstElementChild.textContent==='问题 0' &&
      log.lastElementChild.textContent==='回答 49' && atEnd();
    for (let i=0;i<100;i++) {
      const replyId=100+i;
      window.setState({selected:{id:'model-'+(i%2)},turns:[{role:'assistant',content:''}],generating:true,replyId});
      window.notify('reply',{replyId:replyId-1,offset:0,text:'旧内容'});
      window.notify('reply',{replyId,offset:0,text:'新内容 '+i});
    }
    await frame();
    return {reads,streamed,keptPosition,suspended,added,retained,last:log.textContent};
  });
  assert(result.reads<=3,'同一帧 300 段回复不应重复测量滚动高度');
  assert(result.streamed && result.keptPosition,'增量更新保留选区并在用户上翻时停止跟随');
  assert(result.suspended,'收起时释放高亮区域并取消绘制');
  assert.equal(result.added,100,'达到 100 条后每轮只追加两个新气泡');
  assert(result.retained);
  assert.equal(result.last,'新内容 99','快速切换时不能显示过期回复');
}
async function checkChatFollow(chat) {
  const log=chat.locator('#turns');
  const turns=Array.from({length:20},(_,i)=>({role:'assistant',content:'历史消息 '+i}));
  await chat.evaluate(turns=>window.setState({turns,phase:'ready',generating:true,replyId:220}),turns);
  await log.hover();
  for (const kind of ['stream','image']) {
    const end=await log.evaluate(el=>el.scrollTop=el.scrollHeight-el.clientHeight);
    await chat.mouse.wheel(0,-12);
    await chat.waitForFunction(y=>document.getElementById('turns').scrollTop===y,end-12);
    if (kind==='stream') {
      await chat.evaluate(offset=>window.notify('reply',{replyId:220,offset,text:'\n\n继续'}),turns.at(-1).content.length);
      turns.at(-1).content+='\n\n继续';
    } else {
      turns.push({role:'assistant',content:'',imageID:'final'});
      await chat.evaluate(turns=>window.setState({turns,generating:false}),turns);
    }
    await chat.waitForFunction(y=>{
      const el=document.getElementById('turns');
      return el.scrollHeight-el.clientHeight>y;
    },end);
    assert.equal(await log.evaluate(el=>el.scrollTop),end-12,'上翻后收到回复不应强制回到底部 '+kind);
  }
}
async function checkThumbnailWindow(chat) {
  await chat.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=144;
    canvas.height=120;
    window.png=canvas.toDataURL();
    const turns=Array.from({length:100},(_,i)=>i%2 ? {role:'user',content:'',imageIDs:['ref-'+i]} :
      {role:'assistant',content:'',imageID:'generated-'+i});
    window.setState({selected:{id:'gallery',imageMode:'strength'},turns,phase:'ready',generating:false});
  });
  const loaded=id=>chat.waitForFunction(id=>{
    const img=document.querySelector('.imageResult img[data-id="'+id+'"]');
    return img?.naturalWidth && getComputedStyle(img).opacity==='1';
  },id);
  const stats=()=>chat.evaluate(()=>{
    const last=document.querySelector('[data-id="ref-99"]');
    const calls=window.calls.filter(([op])=>op==='thumbnail');
    return {count:document.querySelectorAll('.imageResult img[src]').length,
      calls:calls.length,lastCalls:calls.filter(([,id])=>id==='ref-99').length,
      width:last.parentElement.getBoundingClientRect().width,height:document.getElementById('turns').scrollHeight,
      unloaded:!last.hasAttribute('src') && getComputedStyle(last).opacity==='0'};
  });
  await loaded('ref-99');
  const bottom=await stats();
  await chat.evaluate(async()=>{
    const list=document.getElementById('turns');
    for (let y=list.scrollTop;y>0;y-=300) {
      list.scrollTop=y;
      await new Promise(requestAnimationFrame);
    }
    list.scrollTop=0;
  });
  await loaded('generated-0');
  const top=await stats();
  assert(top.calls>=95 && top.count<=5 && top.unloaded,'浏览长历史后只保留视口附近的图片');
  assert.equal(top.width,bottom.width,'卸载非方形参考图后气泡宽度不变');
  assert.equal(top.height,bottom.height);
  await chat.click('[data-id="generated-0"]');
  await chat.waitForSelector('#previewImage');
  await chat.keyboard.press('Escape');
  await loaded('generated-0');
  assert.equal((await stats()).calls,top.calls,'从预览返回不重复读取图片');
  await chat.evaluate(()=>{
    window.delayThumbnail='ref-99';
    const list=document.getElementById('turns');
    list.scrollTop=list.scrollHeight;
  });
  await chat.waitForFunction(()=>!!window.finishThumbnail);
  await chat.evaluate(()=>window.notify('chat',false));
  assert.equal((await stats()).count,0,'收起对话释放缩略图');
  await chat.evaluate(()=>window.notify('chat',true));
  await loaded('generated-98');
  assert.equal((await stats()).lastCalls,top.lastCalls+1,'展开时复用仍在读取的缩略图');
  await chat.evaluate(()=>{window.finishThumbnail(window.png);window.finishThumbnail=null;});
  await loaded('ref-99');
  await chat.evaluate(()=>{document.getElementById('turns').scrollTop=0;});
  await loaded('generated-0');
  await chat.evaluate(()=>{document.getElementById('turns').scrollTop=1e6;});
  await chat.waitForFunction(()=>!!window.finishThumbnail);
  await chat.evaluate(()=>{document.getElementById('turns').scrollTop=0;});
  await loaded('generated-0');
  await chat.evaluate(()=>window.finishThumbnail(window.png));
  assert((await stats()).unloaded,'延迟返回的图片不能重新占用远处气泡');
}
async function checkClearDialog(chat,medium) {
  const modal=chat.getByRole('dialog',{name:'清空此模型的对话和'+medium+'？',exact:true});
  await modal.waitFor();
  assert(await modal.evaluate(el=>{
    const r=el.getBoundingClientRect(), area=document.getElementById('chat').getBoundingClientRect();
    const style=getComputedStyle(el);
    return el.matches(':modal') && Math.abs(r.x+r.width/2-area.x-area.width/2)<1 &&
      Math.abs(r.y+r.height/2-area.y-area.height/2)<1 && r.width===260 &&
      r.height<area.height && style.borderRadius==='16px' && document.activeElement.id==='cancelClear' &&
      getComputedStyle(el,'::after').content==='none' && getComputedStyle(el,'::before').content==='none';
  }),'清空确认应居中在下方对话窗口内，默认取消且没有引导角');
  assert.equal(await modal.getAttribute('aria-describedby'),'clearWarning');
  assert.equal(await chat.textContent('#clearWarning'),'将删除本次会话和旧版记录、临时文件及草稿。导入的原图和另存副本会保留。');
}
async function checkImageBubbles(chat,picture,png) {
  const shot=async name=>{
    if (process.env.UI_OUTPUT) await chat.screenshot({path:path.join(process.env.UI_OUTPUT,name+'.png'),omitBackground:true});
  };
  const set=patch=>chat.evaluate(patch=>window.setState(patch),patch);
  const group=n=>[{role:'user',content:'',imageIDs:Array.from({length:n},(_,i)=>'ref'+i)},
    {role:'user',content:'把这些图片做成一张海报'}];
  const file={name:'sample.png',mimeType:'image/png',buffer:png};
  await set({selected:picture,phase:'ready',turns:[],imageHistory:false});
  const mediaDraft=()=>chat.evaluate(()=>window.calls.findLast(([op])=>op==='mediaDraft')?.[1]);
  await chat.fill('#message','未发送的图片描述');
  assert.equal(await mediaDraft(),picture.id);
  await chat.evaluate(()=>window.notify('chat',false));
  await set({phase:'off'});
  await chat.evaluate(()=>window.notify('chat',true));
  assert.equal(await chat.inputValue('#message'),'未发送的图片描述');
  assert(await chat.isEnabled('#clear') && await chat.isDisabled('#message') && await chat.isDisabled('#send'));
  await chat.click('#clear');
  await chat.click('#confirmClear');
  assert.equal(await mediaDraft(),null);
  await set({phase:'ready'});
  await chat.setInputFiles('#imageFile',file);
  await chat.waitForSelector('#sourceImage:not([hidden])');
  const src=await chat.getAttribute('#sourceImage','src');
  assert.equal(await mediaDraft(),picture.id,'仅有参考图时也可重新打开');
  const other={...picture,id:'other-video',imageMode:'video'};
  await set({selected:other});
  assert.equal(await mediaDraft(),null,'其他会话有草稿不代表当前会话有草稿');
  await chat.setInputFiles('#imageFile',file);
  await chat.waitForSelector('#sourceImage:not([hidden])');
  await chat.evaluate(()=>window.notify('chat',false));
  await set({selected:picture,phase:'off'});
  assert.equal(await mediaDraft(),picture.id);
  await set({selected:other});
  assert.equal(await mediaDraft(),other.id);
  await chat.evaluate(()=>window.notify('chat',true));
  assert(await chat.isDisabled('#attach') && await chat.isDisabled('#send') && await chat.isEnabled('#clear'));
  assert.equal(await chat.getAttribute('#sourceImage','src'),src);
  await set({phase:'ready'});
  await chat.hover('#attach');
  assert.equal(await chat.locator('#attach').evaluate(el=>getComputedStyle(el).cursor),'default');
  assert.equal(await chat.locator('#message').evaluate(el=>getComputedStyle(el).cursor),'text');
  await chat.mouse.down();
  await set({selected:picture});
  await chat.mouse.up();
  assert(await chat.isVisible('#sourceImage'),'按下参考图后切换模型不应移除另一会话的图片');
  assert.equal(await chat.getAttribute('#message','placeholder'),'输入修改要求');
  await chat.focus('#attach');
  await chat.keyboard.down('Space');
  await set({selected:other});
  await chat.keyboard.up('Space');
  assert(await chat.isVisible('#sourceImage'),'按住空格时切换模型也应保留参考图');
  assert.equal(await chat.getAttribute('#message','placeholder'),'输入画面变化要求');
  await chat.click('#attach');
  await set({selected:{...other,imageMode:'edit'}});
  assert.equal(await chat.getAttribute('#message','placeholder'),'请先添加参考图');
  await set({selected:picture});
  await chat.setInputFiles('#imageFile',[file,file]);
  assert.equal(await chat.textContent('#notice'),'当前模型仅支持一张参考图');
  assert.equal(await chat.getAttribute('#sourceImage','src'),src);
  await chat.click('#notice');
  await chat.click('#attach');
  await set({selected:{...picture,imageLimit:32}});
  await chat.setInputFiles('#imageFile',[file,file]);
  await chat.waitForSelector('#sourceCount:not([hidden])');
  assert.equal(await chat.textContent('#sourceCount'),'2');
  await chat.click('#attach');
  assert(await chat.isHidden('#sourceCount') && await chat.isVisible('#sourceImage'));
  for (const [i,type] of ['paste','drop'].entries()) {
    await chat.evaluate(async type=>{
      const transfer=new DataTransfer();
      const bytes=Uint8Array.from(atob(window.png.split(',')[1]),c=>c.charCodeAt(0));
      for (const name of ['a','b']) transfer.items.add(new File([bytes],name+'.png',{type:'image/png'}));
      document.querySelector('#message').dispatchEvent(type==='paste' ?
        new ClipboardEvent(type,{bubbles:true,clipboardData:transfer}):new DragEvent(type,{bubbles:true,dataTransfer:transfer}));
    },type);
    await chat.waitForFunction(n=>document.querySelector('#sourceCount').textContent===String(n),3+i*2);
  }
  await chat.fill('#message','合成一张图片');
  await chat.evaluate(()=>{window.delaySend=true;});
  await chat.click('#send');
  await chat.waitForFunction(()=>window.calls.findLast(([op])=>op==='send')?.[1].images?.length===5);
  await chat.evaluate(()=>window.finishSend('chatRolledBack'));
  await chat.waitForFunction(()=>document.querySelector('#message').value==='合成一张图片');
  assert.equal(await chat.textContent('#sourceCount'),'5');
  await chat.click('#send');
  await set({generating:true,turns:group(5)});
  assert(await chat.isHidden('#sourceImage'));
  await chat.fill('#message','下一条纯文字');
  assert.deepEqual(await chat.locator('.turn > img').evaluateAll(rows=>rows.map(el=>el.alt)),['我','我']);
  await set({generating:false,turns:[...group(5),{role:'assistant',content:'',imageID:'generated'}]});
  await chat.evaluate(()=>{window.finishSend('success');window.delaySend=false;});
  await chat.waitForSelector('#sourceImage',{state:'hidden'});
  assert.equal(await chat.inputValue('#message'),'下一条纯文字');
  assert.equal(await chat.locator('.bubble').count(),3);
  for (const cancel of [true,false]) {
    await chat.setInputFiles('#imageFile',file);
    await chat.waitForSelector('#sourceImage:not([hidden])');
    await chat.fill('#message','带参考图的描述');
    await chat.evaluate(cancel=>{window.waitForCancel=cancel;window.delaySend=!cancel;},cancel);
    await chat.keyboard.press('Enter');
    if (!cancel) await set({generating:true});
    assert(await chat.isHidden('#sourceImage'));
    await chat.fill('#message','全新的文生图');
    if (cancel) await chat.click('#send');
    else {
      await set({generating:false});
      await chat.evaluate(()=>window.finishSend('chatRolledBack'));
    }
    assert.equal(await chat.inputValue('#message'),'全新的文生图');
    assert(await chat.isHidden('#sourceImage'),'取消或失败不能将上一条的参考图转给新描述');
    await chat.evaluate(()=>{window.waitForCancel=false;window.delaySend=true;});
    await chat.keyboard.press('Enter');
    assert.deepEqual(await chat.evaluate(()=>window.calls.findLast(([op])=>op==='send')[1]),{prompt:'全新的文生图'});
    await chat.evaluate(()=>{window.finishSend('success');window.delaySend=false;});
  }
  for (const n of [1,2,3,4,6,7,9,10]) {
    await set({turns:group(n)});
    const bubble=chat.locator('.user.imageBubble');
    assert.equal(await bubble.locator('button').count(),Math.min(n,9));
    assert.deepEqual(await bubble.locator('button img').evaluateAll(images=>images.map(img=>img.dataset.id)),group(n)[0].imageIDs.slice(0,9));
    assert.equal(await bubble.locator('.moreImages').count(),n>9?1:0);
    assert.equal(await chat.locator('.user:not(.imageBubble)').textContent(),group(n)[1].content);
    assert(await chat.locator('#turns').evaluate(el=>el.clientWidth===el.scrollWidth));
    assert.equal(await bubble.locator('button').evaluateAll(buttons=>new Set(buttons.map(b=>b.offsetTop)).size),Math.min(3,Math.ceil(n/3)));
    if ([1,3,6,9,10].includes(n)) {
      await chat.locator('#turns').evaluate(el=>{el.scrollTop=0;});
      await chat.waitForFunction(()=>[...document.querySelectorAll('.imageBubble img')].every(img=>img.naturalWidth));
      await shot('chat-references-'+n);
    }
  }
  await chat.click('.moreImages');
  await chat.waitForSelector('#previewImage');
  await chat.keyboard.press('ArrowRight');
  assert.equal(await chat.evaluate(()=>window.calls.findLast(([op])=>op==='readImage')[1]),'ref8');
  assert.equal(await chat.locator('#preview button').count(),3);
  await holdKey(chat,'Escape');
  assert(await chat.locator('#message:focus').count(),'长按 Esc 退出预览时不应同时关闭对话窗口');
  const turns=Array.from({length:100},(_,i)=>({role:i%2?'assistant':'user',content:'消息 '+i}));
  const full=[...group(3),...turns.slice(2)];
  await set({turns:full});
  await chat.setInputFiles('#imageFile',[file,file]);
  await chat.waitForSelector('#sourceCount:not([hidden])');
  await chat.fill('#message','合成');
  await chat.evaluate(()=>{window.delaySend=true;});
  await chat.click('#send');
  await set({turns:[...full.slice(2),...group(2)],generating:true});
  assert.equal(await chat.locator('.bubble').count(),100);
  assert.equal(await chat.locator('.bubble').first().textContent(),'消息 2');
  assert.equal(await chat.locator('.imageGrid button').count(),2);
  await set({turns:full,generating:false});
  await chat.evaluate(()=>{window.finishSend('chatRolledBack');window.delaySend=false;});
  await chat.waitForFunction(()=>document.querySelector('#message').value==='合成');
  assert.equal(await chat.locator('.imageGrid button').count(),3);
  assert.equal(await chat.locator('.bubble').last().textContent(),'消息 99');
  assert.equal(await chat.textContent('#sourceCount'),'2');
  await chat.click('#clear');
  await chat.click('#confirmClear');
  assert.equal(await chat.locator('.bubble, #sourceImage[src], #previewImage[src]').count(),0);
  await set({selected:{id:'text'},turns});
  await chat.fill('#message','失败后保留');
  await chat.evaluate(()=>{window.delaySend=true;});
  await chat.click('#send');
  await set({generating:true,turns:[...turns.slice(2),{role:'user',content:'失败后保留'},{role:'assistant',content:''}]});
  assert.equal(await chat.locator('.bubble').first().textContent(),'消息 2');
  await set({generating:false,turns});
  await chat.evaluate(()=>{window.finishSend('chatRolledBack');window.delaySend=false;});
  await chat.waitForFunction(()=>document.querySelector('#message').value==='失败后保留');
  assert.equal(await chat.locator('.bubble').first().textContent(),'消息 0');
  assert.equal(await chat.locator('.bubble').last().textContent(),'消息 99');
  await chat.fill('#message','第 101 条消息');
  await chat.click('#send');
  assert.equal(await chat.locator('.bubble').count(),100);
  assert.equal(await chat.locator('.bubble').first().textContent(),'消息 2');
  assert.equal(await chat.locator('.bubble').nth(98).textContent(),'第 101 条消息');
  assert.equal(await chat.inputValue('#message'),'');
}
async function checkScaleChange(page){
  const session=await page.context().newCDPSession(page);
  const chat=new URL(page.url()).hash==='#chat',masks=chat ? 1:2;
  await page.evaluate(()=>{
    // Block resize callbacks to exercise the DPI-only path of a fixed-size window.
    window.blockResize=e=>e.stopImmediatePropagation();
    window.addEventListener('resize',window.blockResize,true);
    const encode=HTMLCanvasElement.prototype.toDataURL;
    window.maskCount=0;
    HTMLCanvasElement.prototype.toDataURL=function(...args){
      window.maskCount++;
      return encode.apply(this,args);
    };
  });
  try {
    for(const [index,scale] of [1.25,1.5,1.75,1].entries()){
      await session.send('Emulation.setDeviceMetricsOverride',{...page.viewportSize(),mobile:false,deviceScaleFactor:scale});
      await page.evaluate(()=>window.notify('displayScale'));
      await page.waitForFunction(n=>window.maskCount>=n,(index+1)*masks,{timeout:3000});
      assert.deepEqual(await page.evaluate(async chat=>{
        const mask=async selector=>{
          const image=new Image();
          image.src=getComputedStyle(document.querySelector(selector)).maskImage.slice(5,-2);
          await image.decode();
          return image.naturalWidth;
        };
        return [devicePixelRatio,await mask('body'),chat ? null:await mask('#toggle')];
      },chat),[scale,Math.round((390+(scale*2%1 ? 2:0))*scale),chat ? null:Math.round(168*scale)]);
    }
    assert.equal(await page.evaluate(()=>{
      window.removeEventListener('resize',window.blockResize,true);
      for(let i=0;i<100;i++)window.dispatchEvent(new Event('resize'));
      return window.maskCount;
    }),4*masks,'重复 resize 不应重绘蒙版');
  } finally {
    await session.send('Emulation.clearDeviceMetricsOverride');
    await session.detach();
  }
}
// Exercise both normal and windowed lists. Refreshing another row must not
// scroll a partly visible keyboard selection into view, even one frame later.
async function checkPickerRefreshFocus(list) {
  for (const [index,top] of [[0,18],[0,45],[3,28]]) {
    const check=await list.evaluate(async(el,[index,top])=>{
      const frame=()=>new Promise(requestAnimationFrame);
      el.scrollTop=top;
      await frame();
      const row=el.querySelectorAll('.entry')[index];
      row.focus({preventScroll:true});
      const visible=Math.min(row.offsetTop+row.offsetHeight,top+el.clientHeight)-Math.max(row.offsetTop,top);
      const partial=visible>0 && visible<row.offsetHeight;
      const {models}=await window.glimmer.invoke('state');
      const changed=models.map((m,i)=>i===5 ? {...m,badges:[...m.badges,'TEST']}:m);
      window.setState({models:changed});
      const during=el.scrollTop;
      await frame();
      window.setState({models});
      await frame();
      return [partial,during,el.scrollTop,document.activeElement.modelId===row.modelId];
    },[index,top]);
    assert.deepEqual(check,[true,top,top,true],'刷新保留半露出的焦点卡片及上下边缘的滚动位置');
  }
}
async function checkLargeCatalog(page){
  const saved=await page.evaluate(()=>window.glimmer.invoke('state'));
  await page.evaluate(({models:[selected,last]})=>{
    const models=Array.from({length:998},(_,i)=>({...selected,id:'batch'+i,name:'Qwen-Lab-'+i}));
    window.setState({models:[...models,selected,last],folders:['C:\\Models']});
  },saved);
  await page.click('#model');
  const list=page.locator('#list'),rows=list.locator('.entry');
  const focused=()=>page.evaluate(()=>document.activeElement.modelId || document.activeElement.id);
  assert.equal(await page.textContent('#count'),'1000');
  assert.deepEqual(await list.evaluate(el=>{
    const first=el.querySelector('.entry');
    return [el.clientHeight,el.scrollHeight,first.offsetTop,first.offsetHeight,first.modelId,first.ariaSetSize];
  }),[202,69000-5,1,62,'q','1000']);
  assert(await rows.count()<=16,'大目录只创建可见区域、缓冲区和焦点卡片');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(),'q');
  await checkPickerRefreshFocus(list);
  await list.locator('.entry').first().focus();
  assert.deepEqual(await list.evaluate(el=>{
    el.scrollTop=69*500;
    el.onscroll();
    return [...el.querySelectorAll('.entry')].filter(card=>card.offsetTop>=el.scrollTop &&
      card.offsetTop+card.offsetHeight<=el.scrollTop+el.clientHeight).map(card=>[
        card.modelId,card.ariaPosInSet,getComputedStyle(card).opacity==='1'
      ]);
  }),[['batch499','501',true],['batch500','502',true],['batch501','503',true]]);
  assert(await rows.count()<=16);
  await entries(0,list);
  await checkFreeScroll(page,list);
  assert.equal((await entries(69*500+17,list)).length,2);
  await entries(69*500,list);
  await page.locator('#items [aria-posinset="502"]').focus();
  assert.equal(await focused(),'batch500');
  const partial=await entries(69*900+18,list);
  assert.equal(partial.length,2);
  await page.evaluate(async()=>{
    const {models}=await window.glimmer.invoke('state');
    window.setState({models:models.slice(1)});
  });
  assert.equal(await focused(),'batch500','离屏焦点根据原始 ID 保留');
  assert.equal(await list.evaluate(el=>el.scrollTop),69*900+18);
  assert.deepEqual(await entries(69*900+18,list),partial,'后台刷新不应使半行卡片突然显现');
  await page.keyboard.press('Tab');
  assert.equal(await focused(),'batch501');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(),'batch500');
  assert.deepEqual(await list.evaluate(async el=>{
    const {models}=await window.glimmer.invoke('state');
    window.setState({selected:models.find(model=>model.id==='batch500')});
    return [document.activeElement.modelId,el.scrollTop,el.querySelector('[aria-posinset="2"]')?.modelId];
  }),['batch500',0,'batch1'],'刷新时可见焦点随当前模型移到首行，填满新的视口');
  await page.keyboard.press('End');
  assert.equal(await focused(),'g');
  await page.keyboard.press('Tab');
  assert.equal(await focused(),'add');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(),'g');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(),'batch500');
  await page.fill('#search','localhost:8080');
  assert.equal(await list.textContent(),'接入本机');
  assert(await list.evaluate(el=>el.clientHeight===el.scrollHeight && !el.onscroll));
  await page.fill('#search','');
  await page.click('#manage');
  assert.equal(await list.locator('.folder').count(),1);
  await page.evaluate(()=>window.setState({folders:Array.from({length:16},(_,i)=>'C:\\Models'+i)}));
  const enterFolder=await list.evaluate(el=>[...el.firstElementChild.children].find(c=>c.offsetTop>=el.clientHeight).offsetTop-el.clientHeight+10);
  assert((await entries(enterFolder,list)).length>0);
  await page.evaluate(()=>window.setState({folders:['C:\\Models']}));
  await page.click('#folderBack');
  await page.focus('#search');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(),'g');
  await page.keyboard.press('Enter');
  assert.equal(await page.textContent('#model'),'Gemma-4');
  assert(await list.evaluate(el=>!el.onscroll && !el.querySelector('.entry')));
  await page.evaluate(state=>window.setState(state),saved);
}
async function checkCatalogUpdates(page){
  await page.evaluate(async()=>{
    const full=await window.glimmer.invoke('state');
    const {models,...rest}=full;
    window.notify('state',{...full,catalogRevision:1,stateRevision:1});
    for(let n=2;n<102;n++)window.notify('state',{...rest,catalogRevision:1,stateRevision:n});
    window.notify('state',{...full,models:models.slice(0,2),catalogRevision:2,stateRevision:102});
    window.notify('state',{...full,catalogRevision:1,stateRevision:101});
    window.notify('state',{...rest,catalogRevision:2,stateRevision:103});
  });
  await page.click('#model');
  assert.equal(await page.locator('#items .entry').count(),2,'旧通知不能覆盖新目录，省略目录时沿用对应版本');
  await page.evaluate(async()=>{
    const full=await window.glimmer.invoke('state');
    const {models,...rest}=full;
    const original=window.glimmer.invoke;
    window.glimmer.invoke=async (action,...args)=>action==='state' ?
      {...full,catalogRevision:3,stateRevision:105}:original(action,...args);
    window.notify('state',{...rest,catalogRevision:3,stateRevision:104});
    window.glimmer.invoke=original;
  });
  await page.waitForFunction(()=>document.querySelectorAll('#items .entry').length===3);
  await page.keyboard.press('Escape');
}
async function checkUsagePeriods(page,scale){
  const {report}=require('../Windows/usage.cjs');
  const records=[
    {day:'2026-12-23',source:'chat',values:{calls:1,reported:1,input:9e5,output:1e5,cache:0,timedTokens:600,seconds:5}},
    {day:'2026-11-23',source:'lan',values:{calls:20,reported:20,input:1e9,output:2e8,cache:5e7,timedTokens:600,seconds:15}}
  ];
  const periods=[0,1,2].map(i=>report(records,i,new Date(2026,11,24)));
  await page.evaluate(async periods=>{
    window.totals={periods};
    window.notify('usagePanel');
    await document.fonts.ready;
  },periods);
  const layout=()=>page.evaluate(()=>{
    const measure=selector=>[...document.querySelectorAll(selector)].map(el=>{
      const {top,height}=el.getBoundingClientRect();
      const text=[...el.childNodes].find(n=>n.nodeType===Node.TEXT_NODE && n.textContent.trim());
      if (!text) return [top,height];
      const range=document.createRange();
      range.selectNodeContents(text);
      return [top,height,range.getBoundingClientRect().bottom];
    });
    const mark=document.querySelector('#usageHeadline b:not(:empty)').getBoundingClientRect();
    return {
      speedCenter:mark.top+mark.height/2,
      summary:measure('#tokenSum,#tokenUnit,#usageHeadline > span,#usageHeadline img,#usageSpeed+span,#usageDial,#tokenParts div,#tokenParts b,.usageHeader span,#usageRows'),
      rows:measure('#usageRows .usageRow,#usageRows .usageRow > span')
    };
  });
  const empty=await layout();
  for (const i of [1,2,1,0]) {
    await page.locator('#usagePeriod button').nth(i).press('Enter');
    assert.equal(await page.textContent('#usageSpeed'),['','120.0','60.0'][i]);
    assert.deepEqual(await layout(),empty,scale+'× 切换统计周期时总量、速度、分项和明细基线不移动');
  }
}
async function checkWindowEdges(browser,url){
  for (const scale of [1,1.25,1.5,1.75,2]) {
    const page=await browser.newPage({viewport:{width:390,height:366},deviceScaleFactor:scale});
    try {
      await page.addInitScript(preload,modelRules);
      await page.goto(url);
      await page.waitForFunction(initialized);
      const checkEdges=async(checkButton=false)=>{
        const png=await page.screenshot({omitBackground:true});
        const edges=await page.evaluate(async ([data,checkButton])=>{
          const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
          const {width:w,height:h}=image,ctx=new OffscreenCanvas(w,h).getContext('2d');
          ctx.drawImage(image,0,0);
          const pixels=ctx.getImageData(0,0,w,h).data;
          if(checkButton){
            const box=document.querySelector('#toggle').getBoundingClientRect();
            const [left,top,right,bottom]=[box.left,box.top,box.right,box.bottom].map(n=>Math.round(n*devicePixelRatio));
            const radius=Math.round(10*devicePixelRatio);
            for(const [x,dx] of [[left,1],[right-1,-1]]){
              const middle=(top+bottom)>>1;
              const offset=i=>4*(middle*w+x+dx*i);
              // Opposite ends of the gradient must not tile into either border.
              if(pixels[offset(1)]<248 || pixels[offset(-1)]>128 ||
                 (pixels[offset(1)+1]>180)!==(dx===1))throw Error('启动按钮两侧渐变或透明度异常');
              for(const [y,dy] of [[top,1],[bottom-1,-1]]){
                const partial=new Set();
                for(let i=0;i<radius;i++) for(let j=0;j<radius;j++){
                  const red=pixels[4*((y+j*dy)*w+x+i*dx)];
                  if(red>80 && red<235)partial.add(red);
                }
                if(partial.size<4)throw Error('启动按钮圆角缺少抗锯齿过渡');
              }
            }
          }
          const alpha=(x,y)=>pixels[4*(y*w+x)+3];
          const r=Math.ceil(devicePixelRatio*22);
          return [[0,0],[w-1,0],[0,h-1],[w-1,h-1]].map(([x,y])=>{
            const a=(i,j)=>alpha(x?x-i:i,y?y-j:j);
            const partial=new Set();
            for(let i=0;i<r;i++) for(let j=0;j<r;j++) if(a(i,j)>0 && a(i,j)<255) partial.add(a(i,j));
            return [a(0,0),a(r+2,0),a(0,r+2),partial.size>=8];
          });
        },[png.toString('base64'),checkButton]);
        for(const edge of edges) assert.deepEqual(edge,[0,255,255,true],scale+'× 外角透明、直边无留白、弧线抗锯齿');
      };
      await checkEdges(true);
      await checkUsagePeriods(page,scale);
      const bar=page.locator('#usagePeriod');
      const rect=await bar.boundingBox();
      for(const interrupt of ['pointercancel','blur']) {
        await page.mouse.move(rect.x+22,rect.y+14);
        await page.mouse.down();
        await page.mouse.move(rect.x+110,rect.y+14);
        assert.equal(await bar.locator('.preview').textContent(),'累计');
        if(interrupt==='blur') await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
        else await bar.dispatchEvent('pointercancel',{pointerId:1,pointerType:'mouse'});
        await page.mouse.up();
        assert.equal(await bar.locator('[aria-pressed=true]').textContent(),'今日',scale+'× 取消拖动不能提交预览周期');
        assert.equal(await bar.locator('.preview').count(),0);
      }
      await page.keyboard.press('Escape');
      if(scale===1){
        await checkScaleChange(page);
        await checkEdges(true);
        await checkLargeCatalog(page);
        await checkCatalogUpdates(page);
      }
      // A square overlay touching the corners must follow the same curve as the backdrop.
      await page.evaluate(()=>{
        const overlay=document.createElement('div');
        Object.assign(overlay.style,{position:'fixed',inset:'-1px',background:'white',zIndex:'5'});
        document.body.append(overlay);
      });
      await checkEdges();
      await page.goto('about:blank');
      await page.setViewportSize({width:390,height:350});
      await page.goto(url+'#chat');
      await checkEdges();
      if(scale===1){
        await checkScaleChange(page);
        await checkEdges();
      }
      await checkComposerAlignment(page);
      await checkChatWrap(page);
      if (scale===1) {
        await checkTranscriptLoad(page);
        await checkChatFollow(page);
        await checkThumbnailWindow(page);
      }
    } finally {await page.close();}
  }
}
async function checkTray(browser,root){
  const preload=fs.readFileSync(path.join(root,'Windows/tray.cjs'),'utf8');
  const url=pathToFileURL(path.join(root,'Windows/tray.html')).href;
  for(const scale of [1,1.25,1.5,1.75,2]){
    const page=await browser.newPage({viewport:{width:112,height:170},deviceScaleFactor:scale,locale:'zh-CN'});
    try{
      await page.addInitScript({content:`
        window.events=[];
        const ipcRenderer={
          on(channel,fn){window.receive=(dark,enabled=true)=>fn(null,{dark,items:
            ['show','toggle','share','usage','quit'].map((id,i)=>({id,label:['显示窗口','启动模型','网络共享','用量统计','退出软件'][i],enabled:i!==1||enabled}))
          });},
          send(channel,action){window.events.push([channel,action]);}
        };
        (function(require){${preload}})(()=>({ipcRenderer}));
      `});
      await page.goto(url);
      for (const dark of [false,true]){
        await page.evaluate(dark=>window.receive(dark),dark);
        const menu=page.getByRole('menu'),items=page.getByRole('menuitem');
        assert.equal(await items.count(),5);
        const bounds=await menu.boundingBox();
        assert.deepEqual(bounds,{x:6,y:6,width:100,height:158});
        for(let i=0;i<5;i++){
          const row=await items.nth(i).boundingBox();
          assert.deepEqual(row,{x:10,y:10+i*30,width:92,height:30},scale+'× 每行连续且四周等宽');
        }
        const row=dark?items.last():items.first();
        await row.hover();
        const colors=await menu.evaluate(el=>[el,el.querySelector('button:hover')].map(x=>getComputedStyle(x).backgroundColor));
        assert.equal(colors[0],dark?'rgb(44, 44, 44)':'rgb(249, 249, 249)');
        assert.notEqual(colors[1],'rgba(0, 0, 0, 0)');
        if(scale===2 && process.env.UI_OUTPUT){
          fs.mkdirSync(process.env.UI_OUTPUT,{recursive:true});
          await page.screenshot({path:path.join(process.env.UI_OUTPUT,dark?'tray-dark.png':'tray-light.png'),omitBackground:true});
        }
      }
      await page.evaluate(()=>window.receive(true,false));
      for(const key of ['Home','ArrowDown','Enter','ArrowUp','ArrowUp','Enter','Escape'])await page.keyboard.press(key);
      assert.deepEqual(await page.evaluate(()=>window.events),['share','quit','close'].map(id=>['tray:action',id]));
    }finally{await page.close();}
  }
}
async function run(){
  const root=path.join(__dirname,'..');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'glimmer-web-'));
  const browser=await chromium.launch({channel:'chromium',ignoreDefaultArgs:['--hide-scrollbars']});
  try {
    await checkTray(browser,root);
    for(const f of ['index.html','style.css','model-display.js','chat-transcript.js','renderer.js'])fs.copyFileSync(path.join(root,'Windows',f),path.join(tmp,f));
    fs.cpSync(path.join(root,'Resources','Lucide'),path.join(tmp,'Lucide'),{recursive:true});
    for(const f of ['Icon.png','UserAvatar.svg','Tea.png','Share.svg','Usage.svg','ChironGoRoundTCVF.ttf'])fs.copyFileSync(path.join(root,'Resources',f),path.join(tmp,f));
    await checkWindowEdges(browser,pathToFileURL(path.join(tmp,'index.html')).href);
    await checkUsageUpdates(browser,pathToFileURL(path.join(tmp,'index.html')).href);
    const page=await browser.newPage({viewport:{width:390,height:366},locale:'zh-CN',deviceScaleFactor:2,reducedMotion:'no-preference'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
    page.setDefaultTimeout(4000);
    await page.addInitScript(preload,modelRules);
    await page.goto(pathToFileURL(path.join(tmp,'index.html')).href);
    for (const colorScheme of ['dark','light']) {
      await page.emulateMedia({colorScheme});
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme),'dark');
    }
    assert(await page.locator('html,body,#sizes,#turns,#list,#message,#usageRows,#sharePanel,#settingsPanel,#settingRows,#shortcuts')
      .evaluateAll(elements=>elements.every(el=>getComputedStyle(el).scrollbarWidth==='none')));
    const view=async name=>{
      assert.equal(await page.evaluate(contentHeight),366,name+' 不改变主窗口尺寸');
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=390 && document.documentElement.scrollHeight<=innerHeight));
      if(process.env.UI_OUTPUT){
        fs.mkdirSync(process.env.UI_OUTPUT,{recursive:true});
        await page.screenshot({path:path.join(process.env.UI_OUTPUT,name+'.png'),omitBackground:true});
      }
    };
    // Chromium also rounds blurred backgrounds differently in idle frames.
    // Check exact CSS separately. Keep opaque interiors and all alpha values strict.
    const sameControl=async (control,before)=>{
      const after=await control.screenshot();
      if (before.equals(after)) return true;
      return control.evaluate(async (el,frames)=>{
        const blurred=getComputedStyle(el.closest('button') || el).backdropFilter!=='none';
        const [a,b]=await Promise.all(frames.map(data=>createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}))));
        const {width:w,height:h}=a;
        if(w!==b.width || h!==b.height)return false;
        const [left,right]=[a,b].map(image=>{
          const ctx=new OffscreenCanvas(w,h).getContext('2d');
          ctx.drawImage(image,0,0);
          image.close();
          return ctx.getImageData(0,0,w,h).data;
        });
        let changed=0;
        for(let i=0;i<left.length;i+=4){
          const delta=Math.max(Math.abs(left[i]-right[i]),Math.abs(left[i+1]-right[i+1]),Math.abs(left[i+2]-right[i+2]));
          if(left[i+3]!==right[i+3] || delta>1)return false;
          if(!delta || blurred)continue;
          const x=(i/4)%w,y=Math.floor(i/4/w);
          if(Math.min(x,w-1-x,y,h-1-y)>=4 || ++changed>8)return false;
        }
        return true;
      },[before,after].map(buffer=>buffer.toString('base64')));
    };
    // Press, hold through any CSS transition, then release outside without triggering the action.
    const stablePress=async (selector,target=page)=>{
      const control=target.locator(selector);
      await control.hover();
      const appearance=()=>control.evaluate(el=>[el,el.closest('button')].filter(Boolean).map(item=>{
        const style=getComputedStyle(item);
        return [style.background,style.color,style.border,style.boxShadow,style.filter,style.backdropFilter,
          style.opacity,style.transform,item.getBoundingClientRect().toJSON()];
      }));
      const original=await appearance();
      const before=await control.screenshot();
      await target.mouse.down();
      try {
        await target.waitForTimeout(150);
        assert(await control.evaluate(el=>el.matches(':active')),selector+' was not pressed');
        assert.deepEqual(await appearance(),original,selector+' changed style or geometry while pressed');
        assert(await sameControl(control,before),selector+' changed appearance while pressed');
      } finally {
        await target.mouse.move(4,210);
        await target.mouse.up();
      }
    };
    await page.waitForFunction(initialized);
    await page.waitForTimeout(340);
    await page.hover('#model');
    assert.equal(await page.getAttribute('#model','title'),null,'主界面不悬停显示模型全名或原始 ID');
    assert.deepEqual(await page.locator('button').evaluateAll(buttons=>buttons.filter(el=>getComputedStyle(el).cursor!=='default').map(el=>el.id)),[]);
    assert.equal(await page.getAttribute('.card .refresh','title'),'刷新本机模型');
    await checkInterruptedActions(page);
    await checkAutomaticTransitions(page);
    await checkStableLabels(page);
    await page.keyboard.press('Escape');
    await checkRetry(page);
    await page.reload();
    assert(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches));
    await page.waitForFunction(initialized);
    await page.waitForTimeout(340);
    await view('main');
    assert(await page.evaluate(()=>{
      const edge=getComputedStyle(document.body);
      return edge.maskImage.startsWith('url(') && edge.maskSize==='100% 100%' && edge.clipPath==='none' && edge.contain.includes('paint');
    }),'Windows 外框应保持连续圆角');
    assert.deepEqual(await page.locator('#badges > span').allTextContents(),['OLLAMA','NVFP4','DFLASH2']);
    const checkCorners=async (groups,target=page)=>{
      for (const [radius,selector] of Object.entries(groups)) {
        assert(await target.locator(selector).evaluateAll((els,radius)=>els.length>0 && els.every(el=>{
          const style=getComputedStyle(el);
          return style.borderRadius===(radius.endsWith('%')?radius:radius+'px') && style.cornerShape==='superellipse(1.35)';
        }),radius),selector+' 连续曲率圆角与 macOS 不一致');
      }
    };
    await checkCorners({
      16:'.card,#shortcuts button,#updateDialog',
      12:'#shareControls,#shareFields,#usageSummary,.preference',
      '16%':'#appIcon,#appIcon img,#updateDialog img,#aboutContent > img',
      10:'.actions button:not(#toggle),#composer,#searchRow,#usagePeriod,.preferenceIcon',
      7:'#status,#contextControl,#actual,#dismiss,#folderBack,#dismissContext,#dismissShare,#dismissUsage,#dismissShortcuts,#showSettings,#dismissSettings',
      6:'#badges span,#count,#contextLimit'
    });
    assert(await page.locator('#toggle').evaluate(button=>{
      const style=getComputedStyle(button);
      return style.maskImage.startsWith('url(') && style.maskSize==='100% 100%' &&
        style.borderLeftColor==='rgba(0, 0, 0, 0)' && style.backdropFilter==='none' &&
        style.backgroundOrigin==='border-box' && style.backgroundRepeat==='no-repeat';
    }),'主按钮只用一层抗锯齿轮廓，渐变覆盖边框且不在两侧重复');
    const normalModel=await page.evaluate(async()=>(await window.glimmer.invoke('state')).selected);
    const normalModels=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    await page.evaluate(selected=>window.setState({selected,models:[selected]}),{id:'strata',backend:'Strata',
      path:'C:\\Strata\\models\\qwen4-35b-a3b\\prepared\\UD-Q4_K_XL\\trunk40.gguf',capabilities:['文本','视觉'],
      name:'qwen4-35b-a3b-ud-q4_k_xl',badges:['Strata','UD-Q4_K_XL']});
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    assert.equal(await page.textContent('#badges'),'STRATAUD-4BIT');
    await view('strata');
    await page.click('#model');
    assert.equal(await page.textContent('.entry.current .title'),'Qwen4 35B-A3B');
    assert(!/trunk40/i.test(await page.getAttribute('.entry.current','title')));
    await page.keyboard.press('Escape');
    await page.evaluate(t=>{window.totals=t;window.notify('usagePanel');},
      {periods:[0,1,2].map(i=>require('../Windows/usage.cjs').report([],i,new Date()))});
    assert.equal(await page.locator('#usageRows .usageName').last().textContent(),'Qwen4 35B-A3B');
    await page.keyboard.press('Escape');
    const variantModel=require('../Windows/model-metadata.cjs').entry('Strata','qwen4-35b-a3b-abliterated-ud-q4-k-xl');
    const variantFeatures='STRATA · UD-Q4_K_XL · ABLITERATED';
    variantModel.capabilities=['文本'];
    await page.evaluate(selected=>window.setState({selected,models:[selected]}),variantModel);
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    assert.deepEqual(await page.locator('#badges > span').allTextContents(),['STRATA','UD-4BIT','ABLITERATED']);
    assert(await page.locator('#badges').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.equal(await page.locator('#badges > span').nth(1).getAttribute('aria-label'),'UD-Q4_K_XL');
    await view('strata-variant');
    await page.click('#model');
    assert.equal(await page.textContent('.entry.current .title'),'Qwen4 35B-A3B');
    assert.equal(await page.textContent('.entry.current .features'),variantFeatures);
    assert(await page.locator('.entry.current .features').evaluate(el=>el.scrollHeight<=el.clientHeight));
    await view('strata-variant-picker');
    await page.fill('#search','UD-5BIT');
    assert.equal(await page.locator('.entry.current').count(),0);
    await page.fill('#search','ud 4bit');
    assert.equal(await page.textContent('.entry.current .features'),variantFeatures);
    const sameNames=require('./model-search.json').names.slice(1,3).map(name=>({
      ...require('../Windows/model-metadata.cjs').entry('GGUF',name),capabilities:['文本','视觉']
    }));
    await page.evaluate(models=>window.setState({models}),[...sameNames,variantModel]);
    await page.fill('#search','Qwen4');
    assert.deepEqual(await page.locator('.entry .features').allTextContents(),
      [variantFeatures,'GGUF · Q4_K_M','GGUF · IQ4_NL']);
    await view('quant-choices');
    await page.fill('#search','Q4 视觉');
    assert.deepEqual(await page.locator('.entry .features').allTextContents(),['GGUF · Q4_K_M']);
    for (const query of ['去审查 4BIT','ABLITERATED 4BIT']) {
      await page.fill('#search',query);
      assert.deepEqual(await page.locator('.entry .features').allTextContents(),[variantFeatures]);
    }
    await page.fill('#search','');
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.setState({selected:{backend:'GGUF',id:'file',name:'weights-Q4_K_M',
      modelName:'Llama-3.2-3B-Instruct',badges:['GGUF','Q4_K_M']}}));
    assert.equal(await page.getAttribute('#model','aria-label'),'Llama-3.2 3B-Instruct');
    for (const [modelName,title] of [['Qwen4 35B','Qwen4 35B-A3B'],['Qwen4 32B','Qwen4 32B']]) {
      await page.evaluate(modelName=>window.setState({selected:{backend:'GGUF',id:'file',name:'qwen4-35b-a3b-Q4_K_M',
        modelName,badges:['GGUF','Q4_K_M']}}),modelName);
      assert.equal(await page.getAttribute('#model','aria-label'),title);
    }
    await page.evaluate(models=>window.setState({models,selected:models[0]}),normalModels);
    for (const [name,badges,expected] of require('./model-titles.json')) {
      await page.evaluate(selected=>window.setState({selected}),{...normalModel,name,badges});
      assert.equal(await page.getAttribute('#model','aria-label'),expected,name);
      assert(await page.locator('#model').evaluate(el=>el.scrollWidth<=el.clientWidth && getComputedStyle(el).fontSize==='21px'),name);
      assert.equal(await page.getAttribute('#model','title'),null);
    }
    await page.evaluate(selected=>window.setState({selected}),{...normalModel,badges:['Ollama','MLX','NVFP4','MXFP8','DFlash2']});
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    assert.deepEqual(await page.locator('#badges > span').allTextContents(),['OLLAMA','MLX','NVFP4','···']);
    await page.evaluate(selected=>window.setState({selected}),{...normalModel,badges:['Ollama','GGUF','NVFP4','DFlash2']});
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    const full='Qwen3.5-Coder-Distill-Mixed-Long-Instruct-2507';
    const checkShort=async (selector,name,size)=>{
      const {label,text,fit,font}=await page.locator(selector).evaluate(el=>({label:el.getAttribute('aria-label'),
        text:el.textContent,fit:el.scrollWidth<=el.clientWidth,font:getComputedStyle(el).fontSize}));
      assert.equal(label,name);
      assert.equal(size,font);
      assert(fit,text+' 不应溢出');
      assert.match(text,/^.+….+$/u);
      const [left,right]=text.split('…');
      assert(name.startsWith(left) && name.endsWith(right));
      assert(!/[\s_/:·–—.-]…|…[\s_/:·–—.-]/u.test(text));
      return text;
    };
    await page.evaluate(selected=>window.setState({selected}),{...normalModel,name:full});
    const short=await checkShort('#model',full,'21px');
    assert.match(short,/^Qwen3\.5(?:-Coder)?…(?:Instruct-)?2507$/);
    await view('long-model');
    const showBadges=badges=>page.evaluate(selected=>window.setState({selected}),{...normalModel,title:'示例模型',badges});
    const demo=['GGUF','Q4_K_M','MoE','Flash Attention','KV Cache','GPU Offload','RoPE'];
    await showBadges(demo);
    await page.hover('#badges .badgeMark');
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),['GGUF','4BIT','MOE','···']);
    assert.equal(await page.locator('#badges [role="tooltip"],#badges [title],#badges [tabindex]').count(),0);
    const dots=await page.locator('#badges .badgeMark').screenshot();
    assert(await page.evaluate(async data=>{
      const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
      const {width:w,height:h}=image,ctx=new OffscreenCanvas(w,h).getContext('2d');
      ctx.drawImage(image,0,0);image.close();
      const pixels=ctx.getImageData(0,0,w,h).data;
      const xs=[],ys=[];
      for(let i=0;i<w*h;i++) if(pixels[4*i]>170) {xs.push(i%w);ys.push(Math.floor(i/w));}
      const centered=(a,n)=>Math.abs(Math.min(...a)+Math.max(...a)+1-n)<=2;
      return xs.length>0 && centered(xs,w) && centered(ys,h);
    },dots.toString('base64')),'省略提示的三个点应落在色块正中');
    await view('overflow');
    await page.evaluate(selected=>window.setState({selected}),{...variantModel,badges:['Strata','UD-Q4_K_XL','MoE','ABLITERATED']});
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),['STRATA','UD-4BIT','MOE','···']);
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    await showBadges(['GGUF','W'.repeat(45),'DFlash2']);
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),['GGUF','DFLASH2','···']);
    assert(await page.locator('#badges').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.evaluate(selected=>window.setState({selected}),normalModel);
    assert.equal(await page.evaluate(()=>window.calls.filter(([name])=>name==='scan').length),0);
    assert(await page.evaluate(async()=>{
      await document.fonts.ready;
      const loaded=[...document.fonts].some(face=>face.family.includes('Chiron GoRound TC VF') && face.status==='loaded');
      return loaded && [...document.querySelectorAll('h1,#model,#copy,#message,#usagePanel,#sharePanel,#settingsPanel,#search')]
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
    const homeHeight=await page.evaluate(contentHeight);
    assert.equal(await page.textContent('#settings'),'功能');
    assert.equal(await page.getAttribute('#settings img','src'),'Lucide/layout-grid.svg');
    assert(await page.isHidden('#showSettings') && await page.isHidden('#settingsPanel'));
    assert(await page.isHidden('#showAbout') && await page.isHidden('#aboutPanel'));
    await stablePress('#settings');
    await page.click('#settings');
    assert(await page.isVisible('#shortcuts') && await page.isHidden('#settings'));
    await page.click('#appIcon');
    assert(await page.isVisible('#settings') && await page.isHidden('#shortcuts'));
    await stablePress('#appIcon');
    // Keep the pointer fixed and preserve the native click count across page changes.
    await page.mouse.move(iconFrame.x+iconFrame.width/2,iconFrame.y+iconFrame.height/2);
    for(let clickCount=1;clickCount<=6;clickCount++){
      await page.mouse.down({clickCount});
      await page.mouse.up({clickCount});
      const open=clickCount%2===1;
      assert.equal(await page.isVisible('#shortcuts'),open,'点击图标第 '+clickCount+' 次');
      assert.equal(await page.getAttribute('#appIcon','aria-expanded'),String(open));
    }
    await page.click('#appIcon');
    await checkPageEntries(page,'#shortcuts',2);
    await view('shortcuts');
    assert.deepEqual(await page.locator('#appIcon').boundingBox(),iconFrame);
    assert.equal(await page.getAttribute('#appIcon','aria-expanded'),'true');
    assert(await page.isHidden('#model') && await page.isHidden('#status'));
    assert.deepEqual(await page.locator('#shortcuts strong').allTextContents(),['网络共享','用量统计']);
    assert(await page.locator('#shortcuts img').evaluateAll(images=>images.length===2 && images.every(img=>img.naturalWidth>0)));
    assert.equal(await page.evaluate(contentHeight),homeHeight);
    await checkAbout(page,view,homeHeight);
    await checkSettingsPanel(page,view,homeHeight);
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
    for (const fromSettings of [false,true,'idle','tea']) for (const event of ['browse','sharePanel','usagePanel']) {
      await page.click('#appIcon');
      if (fromSettings==='tea') {await page.click('#showAbout');await page.click('#support');}
      else if (fromSettings) await page.click('#showSettings');
      if (fromSettings==='idle') await page.click('#showIdle');
      await page.evaluate(event=>window.notify(event),event);
      assert(await page.isHidden('#shortcuts') && await page.isHidden('#settingsPanel') && await page.isHidden('#aboutPanel') && await page.isHidden('#teaContent') &&
        await page.isHidden('#idleOptions'));
      assert(await page.isVisible(event==='browse'?'#picker':'#'+event));
      await page.keyboard.press('Escape');
      assert(await page.isVisible('#model'));
    }
    await stablePress('#model');
    assert(await page.locator('main .actions img').evaluateAll(images=>images.length===5 && images.every(img=>img.naturalWidth>0)));
    assert(await page.isVisible('#toggle .play') && await page.isHidden('#toggle svg'));
    await stablePress('#toggle');
    const before=await page.locator('#toggle').screenshot();
    const refreshMotion=selector=>page.locator(selector+' svg').evaluate(svg=>svg.getAnimations().map(({effect})=>[
      effect.getTiming().duration,effect.getTiming().easing,effect.getKeyframes().map(f=>f.transform)
    ]));
    await page.click('main .refresh');
    const spin=await refreshMotion('main .refresh');
    assert.deepEqual(spin,[[480,'ease-in-out',['rotate(0turn)','rotate(1turn)']]]);
    const finishAction=()=>page.locator('#toggle').evaluate(async el=>{
      getComputedStyle(el).backgroundImage;
      await Promise.all(el.getAnimations().map(a=>a.finished));
    });
    const checkLiveRefresh=async selector=>{
      assert(await page.isEnabled(selector));
      assert.equal(await page.getAttribute(selector,'title'),'刷新本机模型');
      await finishAction();
      const paint=()=>controlPaint(page,'.refresh,#model,#badges span,#phase,#contextControl,#copy,#toggle,#items .entry,#footer button,#infoText');
      const before=await paint();
      const watcher=await page.evaluateHandle(()=>{
        const changed=new Set();
        const observer=new MutationObserver(records=>records.forEach(r=>changed.add(r.target.parentElement?.id || r.target.id)));
        for (const el of document.querySelectorAll('#model,#badges,#phase,#toggle span,#items'))
          observer.observe(el,{subtree:true,childList:true,characterData:true});
        return {observer,changed};
      });
      await page.click(selector);
      assert.deepEqual(await refreshMotion(selector),spin);
      assert(await page.locator('.refresh').evaluateAll(buttons=>buttons.every(b=>b.disabled && b.getAttribute('aria-busy')==='true')));
      assert.deepEqual(await paint(),before,'刷新中保留标签、模型列表和按钮外观');
      await page.waitForFunction(()=>!document.querySelector('.refresh:disabled'));
      assert.deepEqual(await paint(),before,'刷新结束后布局不变');
      assert.deepEqual(await watcher.evaluate(({observer,changed})=>{observer.disconnect();return [...changed];}),[],
        '同一模型刷新不应重建标题、标签或列表节点');
      await watcher.dispose();
      assert.equal(await page.textContent('#phase'),'运行中');
    };
    assert.equal(await page.textContent('#model'),'Qwen4 35B-A3B');
    assert(await sameControl(page.locator('#toggle'),before));
    await page.mouse.move(4,210);
    const idle = await page.locator('#toggle').screenshot();
    await page.hover('#toggle');
    assert(await sameControl(page.locator('#toggle'),idle));
    assert.equal(await page.locator('select,#contextControl svg').count(),0);
    const initialHeight=await page.evaluate(contentHeight);
    await page.evaluate(()=>Promise.all(document.getAnimations().map(animation=>animation.finished)));
    await checkReasoning(page,view);
    await stablePress('#contextControl');
    await page.click('#contextControl');
    await view('context');
    assert.equal(await page.textContent('.row:has(#contextControl) .label'),'模型参数');
    assert.equal(await page.textContent('#contextTitle'),'模型参数');
    assert.match(await page.getAttribute('#contextControl','aria-label'),/^选择模型参数，上下文 /);
    const sizes=page.locator('#sizes button');
    assert.deepEqual(await sizes.allTextContents(),['8K最小档位','16K轻量档位','32K标准档位','64K扩展档位']);
    const cells=await sizes.evaluateAll(rows=>rows.map(el=>{
      const {x,y,width,height}=el.getBoundingClientRect();
      return {x,y,width,height,layers:el.querySelector('.contextStack').childElementCount};
    }));
    assert.deepEqual(cells.map(c=>c.layers),[1,2,3,4]);
    assert.equal(cells[0].height,101);
    const grid=page.locator('#sizes');
    assert(await grid.evaluate(el=>el.clientHeight===el.scrollHeight));
    for(const [i,c] of cells.entries()){
      assert(Math.abs(c.width-cells[0].width)<.05);
      assert.equal(c.height,cells[0].height);
      assert(Math.abs(c.x-cells[0].x-(i%3)*(c.width+12))<.05);
      assert.equal(c.y,cells[0].y+Math.floor(i/3)*(c.height+8));
    }
    assert.equal(await page.locator('#sizes .check').count(),1);
    await stablePress('#sizes button:first-child');
    await page.click('#dismissContext');
    await page.click('#contextControl');
    for(const [key,index] of [['ArrowRight',0],['ArrowUp',3],['ArrowLeft',3],['ArrowDown',0],['ArrowLeft',2]]){
      await page.keyboard.press(key);
      assert(await sizes.nth(index).evaluate(el=>el===document.activeElement));
    }
    await page.keyboard.press('Escape');
    assert.equal(await page.textContent('#contextText'),'32K');
    assert.equal(await page.evaluate(()=>window.calls.filter(([k])=>k==='context').length),0);
    assert(Math.abs(parseFloat(await page.locator('#contextText .contextUnit').evaluate(el=>getComputedStyle(el).marginLeft))-8/3)<.01);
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
      assert.equal(await page.evaluate(contentHeight),initialHeight);
    }
    const sizesFor=async (contextOptions,context)=>page.evaluate(({contextOptions,context})=>{
      const selected={...window.currentModel,maxContext:contextOptions.at(-1)*1024};
      window.setState({selected,contextOptions,context});
    },{contextOptions,context});
    await page.evaluate(async()=>{window.currentModel=(await window.glimmer.invoke('state')).selected;});
    await sizesFor([8,16,32,64,128,256,512,1024],32);
    await page.click('#contextControl');
    assert.equal(await page.textContent('#contextLimit'),'最高 1M');
    const checkTracking=async (selector,target=page)=>{
      const values=await target.locator(selector).evaluateAll(els=>els.map(el=>{
        const s=getComputedStyle(el);
        return [parseFloat(s.letterSpacing),parseFloat(s.wordSpacing)];
      }));
      assert(values.length && values.every(([l,w])=>Math.abs(l-0.5*96/72)<0.001 && Math.abs(2*l+w)<0.001),
        selector+' 应使用 0.5 pt 字距，空格两侧不增加额外距离');
    };
    await checkTracking('#phase,#badges span,.label,.actions button,#shortcuts strong,#settingsTitle,.preference,#message,#send,#contextTitle,.contextCaption,#shareTitle,#shareToggle,#shareReset,#usageTitle,#usagePeriod button,.usageHeader,#add,#manage');
    assert.deepEqual(await page.locator('h1,.brand,#runtime').evaluateAll(els=>els.map(el=>getComputedStyle(el).letterSpacing)),
      ['0.6px','3.8px','0.5px']);
    const checkEditor=async (selector,target=page)=>{
      for (const text of ['中 A','中  A','  中  A B']) {
        await target.fill(selector,text);
        assert.equal(await target.inputValue(selector),text);
        const extra=await target.locator(selector).evaluate(el=>{
          const style=getComputedStyle(el),probe=document.createElement('span');
          probe.textContent=el.value;
          Object.assign(probe.style,{position:'absolute',whiteSpace:'pre',font:style.font,
            letterSpacing:style.letterSpacing,wordSpacing:style.wordSpacing});
          document.body.append(probe);
          const width=probe.getBoundingClientRect().width;
          Object.assign(probe.style,{letterSpacing:'normal',wordSpacing:'normal'});
          const base=probe.getBoundingClientRect().width;
          probe.remove();
          return width-base;
        });
        // Chromium also includes one final advance after the last glyph.
        assert(Math.abs(extra-2/3)<.05,selector+' 空格不应多占宽度 '+text+' '+extra);
      }
      await target.fill(selector,'');
    };
    await checkTracking('#contextText,#actual,#copy span,#contextLimitValue,.sizeValue');
    assert.equal(await sizes.count(),8);
    const checkCards=async()=>assert(await sizes.evaluateAll(buttons=>buttons.every(button=>{
      const {left,width,bottom}=button.getBoundingClientRect();
      const [digits,caption]=[...button.querySelector('.contextCaption').children].map(el=>el.getBoundingClientRect());
      const centered=box=>Math.abs(box.left+box.width/2-left-width/2)<0.1;
      return centered(digits) && centered(caption) && digits.bottom<=caption.top && caption.bottom<bottom &&
        digits.width<=width && button.querySelector('.contextStack').getBoundingClientRect().bottom<=digits.top;
    })),'上下文数字和说明应上下排列并在卡片内居中');
    await checkCards();
    const labels=await page.locator('.contextCaption span:last-child').allTextContents();
    assert.deepEqual(labels,['最小档位','轻量档位','标准档位','扩展档位','加长档位','超长档位','超大档位','最大档位']);
    assert(labels.every(label=>[...label].length===4));
    assert.deepEqual(await grid.evaluate(el=>[el.scrollHeight,el.clientHeight]),[319,210]);
    const header=await page.locator('#contextTitle').boundingBox();
    const badge=await page.locator('#contextLimit').boundingBox();
    assert.equal(header.height,26);
    assert.equal(badge.x,header.x+header.width+10);
    assert(Math.abs((badge.y+badge.height/2)-(header.y+header.height/2))<.1);
    const left=await sizes.nth(0).boundingBox(), right=await sizes.nth(2).boundingBox();
    assert.equal(left.x,header.x);
    assert.equal(left.y,header.y+header.height+12);
    assert(Math.abs(390-right.x-right.width-left.x)<.05);
    assert(await grid.evaluate(el=>el.clientWidth===el.offsetWidth && el.clientWidth===el.firstElementChild.offsetWidth));
    await checkCorners({12:'#sizes button',9:'.contextStack i'});
    await view('context-first');
    const contextRows=top=>grid.evaluate(async(el,top)=>{
      if(top!==null)el.scrollTop=top;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const viewport=el.getBoundingClientRect();
      return Array.from(el.querySelectorAll('button')).flatMap(card=>{
        const y=viewport.top+card.offsetTop-el.scrollTop;
        if(y>=viewport.bottom || y+card.offsetHeight<=viewport.top)return [];
        const rect=card.getBoundingClientRect();
        if(Math.abs(rect.top-y)>.01)throw Error('上下文卡片应与滚动位置同步');
        const edge=rect.top<viewport.top ? rect.bottom-4 : rect.top+4;
        if(edge>viewport.top && edge<viewport.bottom && document.elementFromPoint(rect.x+rect.width/2,edge)?.closest('button')!==card)
          throw Error('滚动时上下文卡片的点击位置偏移');
        return [Math.round(100*Number(getComputedStyle(card).opacity))];
      });
    },top);
    const fullyShown=n=>Array(n).fill(100);
    assert.deepEqual(await contextRows(null),fullyShown(6));
    await checkGridMotion(grid,2);
    assert.deepEqual(await contextRows(20),[...fullyShown(6),13,13]);
    assert.deepEqual(await contextRows(40),[94,94,94,...fullyShown(3),45,45]);
    assert.deepEqual(await contextRows(109),fullyShown(5));
    assert.deepEqual(await contextRows(89),[13,13,13,...fullyShown(5)]);
    assert.deepEqual(await contextRows(0),fullyShown(6));
    await checkFreeScroll(page,grid);
    const middle=await sizes.nth(1).boundingBox(), below=await sizes.nth(3).boundingBox();
    const gapCalls=await page.evaluate(()=>window.calls.length);
    const wheelGap=async (x,y,delta)=>{
      assert(await page.evaluate(([x,y])=>document.elementFromPoint(x,y)?.id==='contextGrid' &&
        document.getElementById('main').inert,[x,y]),'上下文间隙应命中当前网格并隔离主页');
      await page.mouse.click(x,y);
      await page.mouse.wheel(0,delta);
      await page.waitForFunction(d=>{
        const el=document.getElementById('sizes');
        return d<0 ? el.scrollTop===0 : el.scrollTop+el.clientHeight===el.scrollHeight;
      },delta);
      assert(await page.isVisible('#contextPicker'));
    };
    await wheelGap((left.x+left.width+middle.x)/2,left.y+left.height/2,600); // 列间隙
    await wheelGap(right.x+right.width/2,below.y+below.height/2,-600); // 末行空位
    await wheelGap(left.x+left.width/2,(left.y+left.height+below.y)/2,600); // 行间隙
    assert.deepEqual(await page.locator('#contextTitle').boundingBox(),header);
    assert.equal(await page.evaluate(()=>window.calls.length),gapCalls,'空白处点击和滚动不应触发操作');
    assert(!await page.evaluate(()=>window.calls.some(([op])=>op==='close'||op==='minimize')));
    await sizes.nth(7).click();
    assert.equal(await page.textContent('#contextText'),'1M');
    await page.click('#contextControl');
    assert(await sizes.nth(7).evaluate(el=>el===document.activeElement && el.getBoundingClientRect().bottom<=el.closest('#sizes').getBoundingClientRect().bottom));
    await view('context-last');
    assert.deepEqual(await contextRows(null),fullyShown(5));
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    assert(await sizes.nth(1).evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Escape');
    await sizesFor([8,16,32,64,98000/1024],64);
    await page.click('#contextControl');
    assert.equal(await sizes.nth(4).textContent(),'98000最大档位');
    assert(await grid.evaluate(el=>el.scrollHeight===el.clientHeight));
    await page.keyboard.press('ArrowRight');
    assert(await sizes.nth(4).evaluate(el=>el===document.activeElement));
    await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#contextText'),'98000');
    await sizesFor([8,16,32,64,128,256],256);
    await page.click('#contextControl');
    assert(await grid.evaluate(el=>el.scrollHeight===el.clientHeight));
    await view('context-six');
    await page.keyboard.press('Escape');
    await sizesFor([8,16,32,64,128,256,512,1024,2048,4096],8);
    await page.click('#contextControl');
    assert.deepEqual(await contextRows(240),fullyShown(4));
    await page.keyboard.press('Escape');
    const maximum=0x7fffffff/1024;
    await sizesFor([8,maximum],maximum);
    assert.equal(await page.textContent('#contextText'),'2147483647');
    assert(await page.locator('#contextText').evaluate(el=>el.scrollWidth<=el.parentElement.clientWidth));
    await page.click('#contextControl');
    assert.equal((await sizes.first().boundingBox()).x,header.x);
    await checkCards();
    await view('context-two');
    await page.keyboard.press('Escape');
    await sizesFor([4],4);
    await page.click('#contextControl');
    assert.equal(await sizes.count(),1);
    assert.equal(await sizes.first().textContent(),'4K最大档位');
    assert.equal((await sizes.first().boundingBox()).x,header.x);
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
    const noUsageTips=async()=>assert.equal(await page.locator('#usageSummary [title], #usageDetails [title]').count(),0);
    const checkSpeedMark=async mark=>{
      await noUsageTips();
      assert.equal(await page.textContent('#speedMark'),mark);
      assert.equal(await page.isVisible('#speedMark'),!!mark);
      const row=page.locator('#usageHeadline > span');
      const png=await row.screenshot();
      const ink=await row.evaluate(async(el,data)=>{
        const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
        const {width:w,height:h}=image,ctx=new OffscreenCanvas(w,h).getContext('2d');
        ctx.drawImage(image,0,0);
        const pixels=ctx.getImageData(0,0,w,h).data;
        const origin=el.getBoundingClientRect().left;
        return [...el.children].filter(n=>n.offsetWidth).map(n=>{
          const box=n.getBoundingClientRect(),scale=devicePixelRatio;
          let left=w,right=-1,top=h,bottom=-1;
          for(let x=Math.floor((box.left-origin)*scale);x<Math.ceil((box.right-origin)*scale);x++)
            for(let y=0;y<h;y++) if(pixels[4*(y*w+x)+1]>128) {
              left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
            }
          return {left,right,y:(top+bottom)/2};
        });
      },png.toString('base64'));
      assert(ink.every(b=>b.right>=b.left && Math.abs(b.y-ink[0].y)<=1.5),'速度图标、符号、数字和单位应垂直居中');
      if(mark){
        const [icon,symbol,value]=ink;
        assert(Math.abs((symbol.left-icon.right)-(value.left-symbol.right))<=2,'速度符号左右净空应一致');
      }
    };
    await checkTracking('#tokenSum,#tokenUnit,#usageSpeed,#usageHeadline > span > span,#tokenParts b,#usageRows .usageRow span:not(:first-child)');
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
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'1,080,000 Token');
    await checkSpeedMark('');
    assert.match(await page.getAttribute('#usageHeadline > span','aria-description'),/估算/);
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
    }))),['Lucide/monitor.svg','Lucide/globe.svg','Lucide/square-text.svg']);
    assert.deepEqual(await usageRows.locator('.usageName').allTextContents(),['本机','网络','Qwen4 35B-A3B']);
    assert(await usageRows.locator('.usageName').last().evaluate(el=>el.scrollWidth<=el.clientWidth));
    await checkTracking('#model,#usageRows .usageName,#shareModel');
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
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'1,080,045 Token');
    await page.getByRole('button',{name:'今日'}).click();
    await checkSpeedMark('');
    assert.equal(await page.textContent('#usageSpeed'),'30.0');
    const exactSpeedBox=await page.locator('#usageSpeed').boundingBox();
    records.at(-1).estimated=true;
    await updateUsage(totals());
    await checkSpeedMark('');
    assert.deepEqual(await page.locator('#usageSpeed').boundingBox(),exactSpeedBox);
    assert.match(await page.getAttribute('#usageHeadline > span','aria-description'),/估算/);
    assert.equal(await page.textContent('#usageSpeed'),'30.0');
    assert.deepEqual(await rowCalls.allTextContents(),['00','01','01']);
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'45 Token');
    assert.equal(await page.textContent('#inputSum'),'0.00 M');
    assert.equal(await page.evaluate(contentHeight),initialHeight);
    const longName='超长模型名称'.repeat(8);
    const record={day:'2026-12-24',model:longName,source:'local',values:{
      calls:1234567,reported:1234567,input:123456789012,output:0,cache:0,timedTokens:0,seconds:0}};
    const single=report([record],0,now);
    const beforeLoad=await page.evaluate(({longName,single})=>{
      window.totals={periods:[single]};
      window.setState({selected:{id:'extra',name:longName,title:longName}});
      return document.querySelector('#tokenSum').getAttribute('aria-description');
    },{longName,single});
    assert.equal(beforeLoad,'0 Token');
    assert.equal(await arcs.count(),1);
    assert.equal(await arcs.first().getAttribute('stroke-dasharray'),'none');
    assert.equal(await rowCalls.first().textContent(),'1,234,567');
    assert.equal(await page.textContent('#tokenSum'),'123.46');
    assert.equal(await page.textContent('#tokenUnit'),'B Token');
    assert(Math.abs(parseFloat(await page.locator('.usageUnit').first().evaluate(el=>getComputedStyle(el).marginLeft))-16/3)<.01);
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'123,456,789,012 Token');
    assert.equal(await usageRows.locator('.usageName').last().getAttribute('aria-description'),longName);
    await checkShort('.usageName[aria-label]',longName,'13px');
    await checkColumns();
    const mix=report([record,{...record,source:'lan',values:{...record.values,calls:1,reported:1,input:0,output:600000000,cache:100000000}}],0,now);
    await updateUsage({periods:[mix]});
    assert.deepEqual(await rowTotals.allTextContents(),['123.46 B','700.00 M','124.16 B']);
    assert.deepEqual(await arcs.evaluateAll(els=>els.map(el=>[getComputedStyle(el).strokeLinecap,
      getComputedStyle(el).strokeWidth,parseFloat(el.getAttribute('stroke-dasharray'))===0])),
      [['round','7px',false],['round','7px',true],['round','7px',true]]);
    await checkColumns();
    const detailHeader=await page.locator('.usageHeader').boundingBox();
    const detailBox=await usageRows.boundingBox();
    await settlePeriod();
    await noUsageTips();
    await view('usage-large');
    for (const [input,result] of [[999994999,'999.99 M'],[999995000,'1.00 B'],[1000000000,'1.00 B'],
      [999994999999,'999.99 B'],[999995000000,'1.00 T'],[123456789123456,'123.46 T'],[1500000000000000,'1,500.00 T'],
      [99_999_994_000_000_000,'99,999.99 T'],[99_999_995_000_000_000,'1.00E5 T'],[1e18,'1.00E6 T']]) {
      const extreme=report([{...record,values:{...record.values,calls:123456789,reported:123456789,input}}],0,now);
      await updateUsage({periods:[extreme]});
      assert.equal(await rowTotals.first().textContent(),result);
      assert.equal(await page.textContent('#inputSum'),result);
      assert.equal(await page.textContent('#tokenSum'),result.split(' ')[0]);
      assert.equal(await page.textContent('#tokenUnit'),result.split(' ')[1]+' Token');
      assert.equal(await page.getAttribute('#tokenSum','aria-description'),input.toLocaleString('zh-CN')+' Token');
      assert.deepEqual(await page.evaluate(()=>['#tokenSum','#inputSum','#usageSpeed','#usageRows .usageRow span:nth-child(2)',
        '#usageRows .usageRow span:last-child'].map(s=>getComputedStyle(document.querySelector(s)).fontSize)),
        ['29px','14px','13px','13px','13px']);
      assert.equal(await rowCalls.first().textContent(),'1.23亿');
      assert.equal(await rowCalls.first().getAttribute('aria-label'),'123,456,789 次调用');
      await checkColumns();
      if (input===1e18) await view('usage-extreme');
    }
    const missing=report([{...record,values:{...record.values,input:0,reported:0}}],0,now);
    await updateUsage({periods:[missing],failed:true,unavailable:true});
    assert.equal(await page.textContent('#tokenSum'),'—');
    assert.equal(await arcs.count(),0);
    assert.equal(await usageRows.locator('.usageNotice').count(),1);
    assert.match(await page.textContent('#notice'),/用量记录读写失败/);
    assert(!/OpenCode/.test(await page.innerHTML('#usagePanel')));
    const noticeHeight=await usageRows.locator('.usageNotice').evaluate(el=>el.offsetHeight);
    assert((await entries(noticeHeight-4,usageRows)).length>0,'用量提示超出视口时应跟随滚动');
    assert(await usageRows.evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>0;}));
    assert.deepEqual(await page.locator('.usageHeader').boundingBox(),detailHeader);
    assert.deepEqual(await usageRows.boundingBox(),detailBox,'未返回 Token 提示只增加可滚动内容，不改变明细视口');
    await page.evaluate(empty=>{window.totals={periods:[empty]};window.setState({selected:null});},report([],0,now));
    assert.equal(await page.textContent('.usageEmpty'),'未选择模型');
    assert.equal(await page.textContent('#tokenSum'),'0.00');
    await page.evaluate(t=>{window.totals=t;window.setState({selected:window.currentModel});},totals());
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'45 Token');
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
    await checkTracking('#pickerTitle,#search,.entry .details .title,.entry .description');
    await checkEditor('#search');
    await checkCorners({12:'.entry',7:'.modelIcon'});
    assert.deepEqual(await page.locator('.entry.current .details > span').allTextContents(),
      ['Qwen4 35B-A3B','OLLAMA · NVFP4 · DFLASH2','文本 · 视觉 · 工具 · 思考']);
    assert.deepEqual(await page.locator('.entry .capabilities').allTextContents(),['文本 · 视觉 · 工具 · 思考','能力未标明','能力未标明']);
    assert(!/\d\s*G[I]?B/i.test(await page.textContent('#items')));
    await page.locator('.entry .title').nth(1).hover();
    assert.equal(await page.locator('.entry .title').nth(1).evaluate(el=>getComputedStyle(el).cursor),'default');
    assert.equal(await page.locator('.entry .features').nth(1).evaluate(el=>el.getAnimations({subtree:true}).length),0);
    assert.equal(await page.locator('#search').evaluate(el=>getComputedStyle(el).cursor),'text');
    assert.equal(await page.locator('.entry[title],.entry [title]').count(),0,'模型卡片和标题悬浮时不显示文件路径');
    assert.equal(await page.textContent('.entry:nth-child(2) .title'),'Gemma-4');
    assert(await page.locator('.entry').evaluateAll(rows=>rows.every(el=>el.getBoundingClientRect().height===62)));
    await view('picker');
    const footerPaint=()=>controlPaint(page,'#add,#add img,#infoText,#infoMemory,#footer .refresh');
    const checkHardwareCenter=async()=>{
      const [left,right]=await page.locator('#footer').evaluate(el=>{
        const bounds=selector=>el.querySelector(selector).getBoundingClientRect();
        const button=el.querySelector('#manage').hidden ? '#add':'#manage';
        return [bounds('#infoText').left-bounds(button).right,bounds('.refresh').left-bounds('#infoMemory').right];
      });
      assert(left>0 && Math.abs(left-right)<0.1,`硬件信息应在可见按钮之间居中，左右间距 ${left} / ${right}`);
    };
    await checkHardwareCenter();
    const idleFooter=await footerPaint();
    await page.click('#footer .refresh');
    assert(await page.isDisabled('#add'));
    assert.deepEqual(await footerPaint(),idleFooter,'扫描时只转动刷新图标');
    assert.deepEqual(await refreshMotion('#footer .refresh'),spin);
    await page.waitForFunction(()=>!document.querySelector('#footer .refresh').disabled);
    assert.deepEqual(await footerPaint(),idleFooter);
    const savedModels=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    for (const n of [1,12,128]) {
      await page.evaluate(({models,n})=>window.setState({models:Array.from({length:n},(_,i)=>({...models[0],id:'test'+i}))}),{models:savedModels,n});
      assert.equal(await page.textContent('#count'),String(n));
      await view('picker'+n);
    }
    await page.evaluate(models=>window.setState({models:[...models,...[8000,8001].map(servicePort=>({
      ...models[2],id:'lm'+servicePort,servicePort,scoped:true,name:'duplicate'
    }))]}),savedModels);
    await page.fill('#search','duplicate');
    assert.deepEqual(await page.locator('.entry .features').allTextContents(),
      ['LM STUDIO · 127.0.0.1:8000','LM STUDIO · 127.0.0.1:8001']);
    await view('duplicates');
    await page.fill('#search','8001');
    assert.equal(await page.locator('.entry').count(),1);
    await page.fill('#search','http://example.com:8000/v1');
    assert.equal(await page.locator('.entry').count(),0);
    await page.evaluate(()=>window.setState({scanning:true}));
    await page.fill('#search','http://127.0.0.1:8000/v1');
    assert(await page.isDisabled('.connectLocal'));
    const connectPaint=await controlPaint(page,'.connectLocal');
    await page.evaluate(()=>window.setState({scanning:false}));
    assert(await page.isEnabled('.connectLocal'));
    assert.deepEqual(await controlPaint(page,'.connectLocal'),connectPaint);
    assert.equal(await page.textContent('.entry .title'),'接入本机');
    await page.keyboard.press('Enter');
    assert(await page.isDisabled('.connectLocal'));
    assert.deepEqual(await controlPaint(page,'.connectLocal'),connectPaint);
    await page.evaluate(()=>window.setState({hardware:'Updated processor',scanning:false}));
    assert.equal(await page.textContent('.connectLocal .title'),'正在连接');
    assert(await page.isDisabled('.connectLocal'));
    await page.evaluate(()=>window.setState({hardware:'AMD Ryzen 7 9700X'}));
    await page.evaluate(()=>{window.connected=false; window.finishService();});
    assert.equal(await page.textContent('.connectLocal .title'),'接入本机');
    assert.match(await page.textContent('#notice'),/未找到模型/);
    assert(await page.isVisible('#picker'));
    await page.click('.connectLocal');
    await page.evaluate(()=>{window.connected=true; window.finishService();});
    assert.equal(await page.inputValue('#search'),'');
    assert(await page.locator('#search:focus').count());
    await page.evaluate(models=>window.setState({models}),savedModels);
    await page.fill('#search','http://127.0.0.1:8000/v1');
    await view('connect');
    for (const q of ['QWEN4 35B A3B','Ｑｗｅｎ４　３５Ｂ','qwen4_35b_a3b','qwen435ba3b','qwen4:35b-a3b-dflash2-nvfp4']) {
      await page.fill('#search',q);
      assert.deepEqual(await page.locator('.entry .title').allTextContents(),['Qwen4 35B-A3B']);
    }
    await page.fill('#search','Qwen4 35B-A3B');
    await view('model-search');
    assert.equal(await page.inputValue('#search'),'Qwen4 35B-A3B');
    await page.evaluate(({full,models})=>window.setState({models:[models[0],{
      ...models[1],id:'long',name:full,backend:'本机 API',servicePort:8000,
      badges:['本机 API','mlx','MLX','4bit','DFlash2','12GB','flash attention'],
      capabilities:['视频','text','视觉','音频','image','工具','思考','补全','custom']
    },models[1]]}),{full,models:savedModels});
    await page.fill('#search','');
    await view('picker-features');
    assert.equal(await page.textContent('#info'),'AMD Ryzen 7 9700X · 32 GB');
    assert(await page.evaluate(()=>{
      const top=document.getElementById('titlebar').getBoundingClientRect().bottom;
      const bottom=document.getElementById('searchRow').getBoundingClientRect().top;
      const title=document.querySelector('#picker > .row').getBoundingClientRect();
      return title.top-top===bottom-title.bottom;
    }),'选择模型一行上下间距应相等');
    assert.equal(await page.locator('#footer').evaluate(el=>getComputedStyle(el).borderTopWidth),'0px');
    assert(await page.locator('#list').evaluate(el=>el.scrollHeight===el.clientHeight && el.querySelectorAll('.entry').length===3));
    const footer=await page.locator('#footer').boundingBox();
    await page.evaluate(()=>window.setState({phase:'ready',hardware:'AMD Ryzen Threadripper PRO 9995WX',memoryGB:128}));
    await checkHardwareCenter();
    await checkLiveRefresh('#footer .refresh');
    assert(await page.isEnabled('#add'));
    await page.click('#add');
    assert(await page.isVisible('#manage'));
    const checkFolderIcon=async (id,name,icon)=>{
      const button=page.locator(id);
      assert.equal(await button.textContent(),'');
      assert.equal(await button.getAttribute('aria-label'),name);
      assert.equal(await button.getAttribute('title'),name);
      const image=button.locator('img');
      assert.equal(await image.getAttribute('src'),'Lucide/'+icon+'.svg');
      await image.evaluate(el=>el.decode());
    };
    await checkFolderIcon('#add','添加目录','folder-plus');
    await checkFolderIcon('#manage','管理目录','folder-cog');
    assert.equal(await page.getAttribute('#info','title'),'AMD Ryzen Threadripper PRO 9995WX · 128 GB');
    const processor=page.locator('#infoText');
    const shortCPU=await processor.textContent();
    assert.match(shortCPU,/^AMD[^…]*…[^…]*9995WX$/);
    await checkHardwareCenter();
    assert(await processor.evaluate(el=>el.scrollWidth<=el.clientWidth && getComputedStyle(el).fontSize==='11px'));
    assert(await page.locator('#infoMemory').evaluate(el=>el.scrollWidth===el.clientWidth && el.clientWidth>0));
    assert.deepEqual(await page.locator('#footer').boundingBox(),footer);
    await view('picker-running');
    const dismissBox=await page.locator('#dismiss').boundingBox();
    await page.click('#manage');
    assert(await page.isDisabled('.folder button') && await page.isVisible('#infoMemory'));
    assert.equal(await processor.textContent(),'AMD Ryzen Threadripper PRO 9995WX');
    await checkHardwareCenter();
    assert.equal(await page.getAttribute('.folder','title'),'C:\\Models');
    assert(await page.isHidden('#manage') && await page.isVisible('#add'));
    await checkFolderIcon('#folderBack','返回列表','arrow-left');
    assert.deepEqual(await page.locator('#dismiss').boundingBox(),dismissBox);
    assert.deepEqual(await page.locator('#folderBack.glass').boundingBox(),{...dismissBox,x:dismissBox.x-dismissBox.width-8});
    assert.equal(await page.evaluate(()=>document.activeElement.id),'folderBack');
    await view('picker-folders');
    await page.keyboard.press('Enter');
    assert(await page.isHidden('#folderBack') && await page.isVisible('#manage'));
    assert.equal(await processor.textContent(),shortCPU);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'manage');
    await checkFolderIcon('#manage','管理目录','folder-cog');
    await page.evaluate(()=>window.setState({hardware:'LongProcessorModelWithoutAnyDelimiters1234567890'}));
    assert.match(await processor.textContent(),/^Long[^…]*…[^…]*7890$/);
    assert.equal(await page.textContent('#infoMemory'),' · 128 GB');
    await checkHardwareCenter();
    await page.evaluate(()=>window.setState({phase:'off',hardware:'AMD Ryzen 7 9700X',memoryGB:32,folders:[]}));
    assert.equal(await page.textContent('#info'),'AMD Ryzen 7 9700X · 32 GB');
    await page.fill('#search','Distill-Mixed');
    await checkShort('.entry .title',full,'14px');
    assert.equal(await page.getAttribute('.entry','title'),null);
    assert.equal(await page.textContent('.entry .features'),'本机 API · 127.0.0.1:8000 · MLX · 4BIT · DFLASH2 · FLASH ATTENTION');
    assert.equal(await page.textContent('.entry .capabilities'),'文本 · 视觉 · 音频 · 视频 · 工具 · 思考 · 补全 · CUSTOM');
    await page.hover('#search');
    const features=page.locator('.entry .features');
    const resting=()=>features.evaluate(el=>el.firstElementChild.scrollWidth>el.clientWidth && el.scrollHeight<=el.clientHeight &&
      getComputedStyle(el.firstElementChild).textOverflow==='"⋯"' && !el.getAnimations({subtree:true}).length);
    assert(await resting());
    assert.equal((await page.locator('.entry').boundingBox()).height,62);
    await view('long-picker');
    const rowBox=await page.locator('.entry').boundingBox();
    await page.hover('.entry .title');
    assert(await features.evaluate(el=>{
      const track=el.querySelector('.roll');
      const motion=track.getAnimations().find(a=>a.animationName==='read-features');
      if (!motion || el.closest('.entry').getAnimations({subtree:true}).filter(a=>a instanceof CSSAnimation).length!==1) return false;
      const fades=el.getAnimations({subtree:true}).filter(a=>a.transitionProperty==='opacity');
      if (fades.length!==2 || track.textContent!==el.firstElementChild.textContent) return false;
      for (const a of fades) {a.pause();a.currentTime=a.effect.getTiming().duration/2;}
      if ([el.firstElementChild,track].some(e=>Math.abs(Number(getComputedStyle(e).opacity)-.5)>.02)) return false;
      fades.forEach(a=>a.finish());
      motion.pause();
      const {delay,duration,iterations}=motion.effect.getTiming();
      const {left,width}=el.getBoundingClientRect();
      const distance=track.getBoundingClientRect().width-width;
      const at=t=>{
        motion.currentTime=delay+t*duration;
        return left-track.getBoundingClientRect().left;
      };
      return distance>0 && iterations===Infinity && Math.abs(at(0))<1 && Math.abs(at(.5)-distance/2)<1 &&
        Math.abs(at(1)-distance)<1 && Math.abs(at(1.5)-distance/2)<1 && Math.abs(at(2))<1;
    }),'悬停只滚动超宽的技术行，完整露出末尾后返回起点');
    await page.hover('#search');
    await features.locator('.roll').waitFor({state:'detached',timeout:2000});
    assert(await resting(),'移出卡片后应恢复静态省略');
    assert(await features.evaluate(el=>{
      const row=el.closest('.entry');
      row.dispatchEvent(new MouseEvent('mouseenter'));
      row.dispatchEvent(new MouseEvent('mouseleave'));
      return el.childElementCount===1;
    }),'快速划过卡片不应留下隐藏的滚动副本');
    assert.deepEqual(await page.locator('.entry').boundingBox(),rowBox);
    assert(await features.evaluate(el=>{
      const pieces=[...el.querySelectorAll('.join')];
      return pieces.some(e=>e.textContent===' · M') && pieces.some(e=>e.textContent===':8') &&
        pieces.every(e=>getComputedStyle(e).display==='inline-block' && /[\p{L}\d]$/u.test(e.textContent));
    }),'省略号前不应孤立显示分隔符');
    await page.evaluate(models=>window.setState({models}),savedModels);
    await page.fill('#search','视觉');
    assert.equal(await page.locator('.entry').count(),1);
    await page.fill('#search','');
    const models=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    await page.evaluate(models=>window.setState({models:[...models,...Array.from({length:10},(_,i)=>({...models[0],id:'test'+i}))]}),models);
    const list=page.locator('#list');
    await page.keyboard.press('ArrowDown');
    assert.deepEqual(await list.evaluate(async el=>{
      const {models}=await window.glimmer.invoke('state');
      el.scrollTop=200;
      window.setState({models:models.map((item,i)=>i===5 ? {...item,name:'updated'}:item)});
      return [el.scrollTop,document.activeElement.modelId];
    }),[200,models[0].id],'刷新保留键盘焦点，不把手动滚动的列表拉回顶部');
    await checkPickerRefreshFocus(list);
    await page.focus('#search');
    assert.deepEqual(await list.evaluate(el=>{
      el.scrollTop=130;
      const row=el.querySelector('.entry');
      window.setState({phase:'ready',memoryGB:64});
      return [el.scrollTop,row.isConnected];
    }),[130,true],'运行状态和硬件信息变化不应重排模型列表');
    const ime=await page.context().newCDPSession(page);
    try {
      await ime.send('Input.imeSetComposition',{text:'shijue',selectionStart:6,selectionEnd:6});
      assert.equal(await page.locator('.entry').count(),models.length+10);
      await page.evaluate(async()=>{
        const {models}=await window.glimmer.invoke('state');
        window.setState({phase:'off',memoryGB:32,models:models.slice(0,-1)});
      });
      assert.deepEqual(await list.evaluate(el=>[el.scrollTop,el.querySelectorAll('.entry').length]),[130,models.length+9],
        '目录更新应保留滚动位置且只按已确认文字筛选');
      await ime.send('Input.insertText',{text:'视觉'});
      assert.deepEqual(await list.evaluate(el=>[el.scrollTop,el.querySelectorAll('.entry').length]),[0,10]);
    } finally {await ime.detach();}
    await page.fill('#search','');
    const enter=await list.evaluate(el=>[...el.firstElementChild.children].find(c=>c.offsetTop>=el.clientHeight).offsetTop-el.clientHeight+12);
    assert.equal((await entries(enter,list)).length,2);
    await page.evaluate(models=>window.setState({models}),models);
    assert.deepEqual(await entries(null,list),[]);
    await stablePress('.entry.current');
    await page.fill('#search','Gemma-4-Q4_K_M');
    assert.equal(await page.textContent('.entry .title'),'Gemma-4');
    await page.fill('#search','gguf');
    assert.equal(await page.locator('.entry').count(),1);
    await page.locator('#search').dispatchEvent('keydown',{key:'Enter',keyCode:229});
    assert(await page.isVisible('#picker'),'输入法确认候选词时不能切换模型');
    await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#model'),'Gemma-4');
    await page.evaluate(()=>window.notify('browse'));
    const beforeFolder=await footerPaint();
    await page.click('#add');
    assert(await page.isVisible('#manage'));
    await checkHardwareCenter();
    const managedFooter=await controlPaint(page,'#footer button,#footer img,#infoText,#infoMemory');
    await page.evaluate(()=>window.setState({scanning:true}));
    assert(await page.isDisabled('#add') && await page.isEnabled('#manage'));
    assert.deepEqual(await controlPaint(page,'#footer button,#footer img,#infoText,#infoMemory'),managedFooter);
    await page.click('#manage');
    assert.deepEqual(await footerPaint(),beforeFolder);
    assert(await page.isDisabled('.folder button'));
    const removePaint=await controlPaint(page,'.folder button');
    await page.evaluate(()=>window.setState({scanning:false}));
    assert(await page.isEnabled('.folder button'));
    assert.deepEqual(await controlPaint(page,'.folder button'),removePaint);
    await page.click('#add');
    assert(await page.isHidden('#folderBack') && await page.locator('#search:focus').count());
    await page.click('#manage');await page.locator('.folder button').first().click();
    assert(await page.isHidden('#folderBack') && await page.locator('#search:focus').count());
    assert.deepEqual(await footerPaint(),beforeFolder);
    const openShare=()=>page.evaluate(()=>window.notify('sharePanel'));
    await openShare();
    assert(await page.isHidden('#picker'));
    assert(await page.isVisible('#sharePanel'));
    assert.equal(await page.textContent('#shareTitle'),'网络共享');
    const shareStatus=page.locator('#sharePanel [role="status"]');
    assert.equal(await shareStatus.textContent(),'开启后可供局域网设备访问');
    assert.deepEqual(await page.locator('#shareFields .row').evaluateAll(els=>els.map(el=>[el.firstChild.textContent,el.offsetHeight])),
      [['本机 API',42],['网络 API',42],['模型 ID',42],['访问密钥',42]]);
    assert.equal(await page.textContent('#shareLocalURL'),'http://127.0.0.1:11434/v1');
    assert(await page.isEnabled('#shareToggle'));
    assert(await page.getByRole('switch',{name:'启用共享',exact:true}).isVisible());
    assert(await page.isEnabled('#shareReset'));
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    const resetBox=await page.locator('#shareReset').boundingBox();
    const switchBox=await page.locator('#shareToggle').boundingBox();
    assert(resetBox.x>switchBox.x+switchBox.width);
    assert.equal(resetBox.y+resetBox.height/2,switchBox.y+switchBox.height/2);
    assert.equal(await page.locator('#shareFields button:disabled').count(),0);
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    assert.equal(await page.textContent('#shareModel'),'Gemma-4-Q4_K_M');
    assert.match(await page.textContent('#shareKeyMask'),/^•+$/);
    await checkTracking('#shareFields .row,#shareFields button,#shareStatus');
    await view('share-off');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'false');
    await stablePress('#shareToggle');
    await stablePress('#shareReset');
    const dragCalls=await checkShareSwitch(page);
    const keyPaint=await controlPaint(page,'#shareReset');
    await page.evaluate(()=>{window.cancelReset=true;window.holdKeyReset=true;});
    await page.click('#shareReset');
    assert(await page.isDisabled('#shareReset'));
    assert.deepEqual(await controlPaint(page,'#shareReset'),keyPaint);
    await page.evaluate(()=>{window.holdKeyReset=false;window.releaseKeyReset();});
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    await page.evaluate(()=>{window.cancelReset=false;window.resetError='密钥保存失败。';});
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'重置密钥');
    assert.equal(await page.textContent('#notice'),'密钥保存失败');
    await page.evaluate(()=>window.resetError='');
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'已重置');
    await page.locator('#notice').waitFor({state:'hidden'});
    await page.evaluate(()=>window.setState({shareBusy:true}));
    assert(await page.isDisabled('#shareToggle'));
    await page.evaluate(()=>window.setState({shareBusy:false,shareError:'未找到可用的局域网地址。'}));
    assert.equal(await page.textContent('#notice'),'未找到可用的局域网地址');
    await page.click('#shareToggle');
    await page.locator('#notice').waitFor({state:'hidden'});
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.equal(await page.locator('#shareFields button:disabled').count(),0);
    assert.equal(await shareStatus.textContent(),'等待模型启动');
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
    assert.equal(await page.textContent('#shareModel'),'Gemma-4-Q4_K_M');
    assert.equal(await shareStatus.textContent(),'正在启动模型');
    assert.equal(await page.locator('#shareFields button:disabled').count(),0);
    await view('share-loading');
    await page.keyboard.press('Escape');
    assert.equal(await page.textContent('#phase'),'加载中');
    assert.equal(await page.textContent('#toggle'),'加载中');
    assert.equal(await page.getAttribute('#toggle','title'),'取消加载');
    await view('loading');
    await page.click('#toggle');
    assert.equal(await page.textContent('#phase'),'已停止');
    await page.click('#toggle');
    assert(await page.isEnabled('#contextControl'));
    assert(await page.isVisible('#toggle .stop') && await page.isHidden('#toggle .play'));
    const actionStyle=()=>page.locator('#toggle').evaluate(el=>{
      const {backgroundImage,backgroundColor}=getComputedStyle(el);
      return {backgroundImage,backgroundColor,icon:getComputedStyle(el.querySelector('.stop')).filter};
    });
    assert.match(await page.locator('#toggle').evaluate(el=>getComputedStyle(el).transitionProperty),/--action-center/);
    await finishAction();
    const stopStyle=await actionStyle();
    assert.match(stopStyle.backgroundImage,/rgb\(255, 135, 120\)/);
    assert.equal(stopStyle.icon,'none');
    await view('running');
    const stopLabel = await page.locator('#toggle span').boundingBox();
    await page.waitForFunction(()=>document.getElementById('runtime').textContent==='00:00:01');
    assert.deepEqual(await page.locator('#toggle span').boundingBox(),stopLabel);
    const since=Date.now()-65000;
    await page.evaluate(readySince=>window.setState({readySince}),since);
    for (const phase of ['stopping','starting','loading','ready']) {
      await page.evaluate(s=>window.setState(s),{phase,readySince:since});
      assert.equal(await page.locator('.refresh:disabled').count(),phase==='ready'?0:2);
      assert(await page.isVisible('#runtime'));
      assert.match(await page.textContent('#runtime'),/^00:01:/);
      assert.equal(await page.evaluate(contentHeight),initialHeight);
    }
    for (const [sleeping,waking,label] of [[true,false,'休眠中'],[true,true,'正在唤醒'],[false,false,'运行中']]) {
      await page.evaluate(s=>window.setState(s),{sleeping,waking});
      assert.equal(await page.locator('.refresh:disabled').count(),waking?2:0);
      assert.equal(await page.textContent('#phase'),label);
      assert.equal(await page.textContent('#toggle span'),'停止模型');
      assert(await page.isEnabled('#chatToggle') && await page.isEnabled('#toggle'));
      assert.equal(await page.isHidden('#runtime'),sleeping);
      assert.equal(await page.evaluate(contentHeight),initialHeight);
    }
    await page.evaluate(()=>window.setState({generating:true}));
    await checkLiveRefresh('main .refresh');
    await page.evaluate(()=>window.setState({generating:false}));
    await openShare();
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    assert.equal(await page.textContent('#shareModel'),'Gemma-4-Q4_K_M');
    assert.match(await page.textContent('#shareKeyMask'),/^•+$/);
    assert.equal(await page.evaluate(contentHeight),initialHeight);
    assert.equal(await shareStatus.textContent(),'等待设备接入');
    await view('share');
    const fieldsBox=await page.locator('#shareFields').boundingBox();
    const heights=await page.evaluate(()=>window.calls.filter(([name])=>name==='height').length);
    const devices=count=>page.evaluate(n=>window.setShareDevices(n),count);
    await devices(2);
    assert.equal(await shareStatus.textContent(),'当前连接 2 台设备');
    for (const height of [360,initialHeight]) {
      await page.setViewportSize({width:390,height});
      assert(await shareStatus.evaluate(el=>{
        const {x,y,width,height}=el.getBoundingClientRect();
        const bottom=document.getElementById('shareFields').getBoundingClientRect().bottom;
        const panel=el.parentElement;
        return x+width/2===innerWidth/2 && Math.abs(y+height/2-(innerHeight+bottom)/2)<=1 &&
          getComputedStyle(el).textAlign==='center' && el.scrollWidth<=el.clientWidth &&
          panel.scrollHeight<=panel.clientHeight;
      }),'连接设备数应在原有留白中居中显示，无需滚动');
      assert.deepEqual(await page.locator('#shareFields').boundingBox(),fieldsBox);
    }
    await view('share-devices');
    await page.evaluate(()=>window.setState({sleeping:true,waking:true}));
    assert.equal(await shareStatus.textContent(),'当前连接 2 台设备');
    await devices(0);
    assert.equal(await shareStatus.textContent(),'正在唤醒模型');
    await page.evaluate(()=>window.setState({waking:false}));
    assert.equal(await shareStatus.textContent(),'模型已休眠 请求时唤醒');
    await page.evaluate(()=>window.setState({sleeping:false}));
    assert.equal(await shareStatus.textContent(),'等待设备接入');
    assert.deepEqual(await page.locator('#shareFields').boundingBox(),fieldsBox);
    assert.equal(await page.evaluate(()=>window.calls.filter(([name])=>name==='height').length),heights);
    await page.evaluate(shareModel=>window.setState({shareModel}),full);
    assert.match(await page.textContent('#shareModel'),/^Qwen3\.5.*….*2507$/);
    assert.equal(await page.getAttribute('#shareModel','aria-description'),full);
    assert.deepEqual(await page.locator('#shareFields [data-copy]').evaluateAll(buttons=>buttons.map(b=>b.title)),
      ['复制本机 API 地址','复制网络 API 地址','复制模型 ID','复制访问密钥']);
    await view('long-share');
    await page.evaluate(()=>window.setState({shareModel:'Gemma-4-Q4_K_M'}));
    assert(await page.locator('#sharePanel').evaluate(el=>el.scrollHeight<=el.clientHeight));
    assert(await page.locator('#shareURL span:first-child').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await stablePress('#shareFields [data-copy="key"]');
    for(const field of ['localURL','url','model','key']){
      const button=page.locator('#shareFields [data-copy="'+field+'"]');
      await button.click();
      assert.equal(await button.textContent(),'已复制');
      await devices(1);
      assert.equal(await button.textContent(),'已复制');
      await page.evaluate(()=>window.setState({}));
      assert.equal(await button.textContent(),'已复制');
    }
    assert.deepEqual(await page.evaluate(()=>window.calls.filter(([k])=>k==='shareCopy')),
      [['shareCopy','localURL'],['shareCopy','url'],['shareCopy','model'],['shareCopy','key']]);
    await page.waitForFunction(()=>/^•+$/.test(document.getElementById('shareKeyMask').textContent));
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    await page.click('#shareReset');
    assert.equal(await page.textContent('#shareReset'),'已重置');
    assert.equal(await shareStatus.textContent(),'等待设备接入');
    await page.waitForFunction(()=>document.getElementById('shareReset').textContent==='重置密钥');
    assert.equal(await page.evaluate(()=>window.calls.filter(([op])=>op==='resetShareKey').length),4);
    await page.click('#dismissShare');
    assert(await page.isHidden('#sharePanel'));
    await devices(1);
    await openShare();
    assert.equal(await shareStatus.textContent(),'当前连接 1 台设备');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    await page.click('#shareToggle');
    assert.equal(await shareStatus.textContent(),'开启后可供局域网设备访问');
    await devices(1);
    assert.equal(await shareStatus.textContent(),'当前连接 1 台设备','未启用共享时也显示正在使用的本机');
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'false');
    await page.evaluate(()=>window.setOneShareDevices(9));
    assert.equal(await shareStatus.textContent(),'当前连接 1 台设备','不接受另一个模式的迟到事件');
    await devices(0);
    assert.equal(await shareStatus.textContent(),'开启后可供局域网设备访问');
    assert.equal(await page.locator('#shareFields button:disabled').count(),0);
    assert.equal(await page.textContent('#shareURL'),'http://192.168.111.233:65535/v1');
    for(const selector of ['#shareLocalURL','#shareURL','#shareModel','#shareKeyMask']) {
      await page.click(selector);
      assert.equal(await page.textContent(selector),'已复制');
    }
    assert.deepEqual(await page.evaluate(n=>window.calls.filter(([k])=>k==='share').slice(n),dragCalls),[['share',true],['share',false]]);
    await page.keyboard.press('Escape');
    const homeSize=await page.evaluate(contentHeight);
    await page.setViewportSize({width:390,height:homeSize});
    const chat=await browser.newPage({viewport:{width:390,height:350},locale:'zh-CN',deviceScaleFactor:2});
    chat.on('pageerror',e=>errors.push(e.message));
    chat.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
    chat.setDefaultTimeout(4000);
    await chat.addInitScript(preload,modelRules);
    for(const [from,to] of [[page,chat],[chat,page]]) {
      await from.exposeFunction('relayChat',open=>to.evaluate(open=>{
        window.chatOpen=open;
        window.notify('chat',open);
      },open));
    }
    await chat.goto(page.url()+'#chat');
    await chat.evaluate(()=>{window.setState({phase:'ready'});window.notify('chat',false);});
    assert.deepEqual(await chat.evaluate(()=>window.calls.map(([op])=>op)),['state']);
    const focused=()=>chat.evaluate(()=>document.activeElement.id);
    const calls=action=>chat.evaluate(action=>window.calls.filter(([name])=>name===action).length,action);
    const openChat=async()=>{
      await page.click('#chatToggle');
      await chat.locator('#chat').waitFor();
      assert.equal(await focused(),'message');
      assert.equal(await page.textContent('#chatToggle'),'收起');
      assert.equal(await page.evaluate(contentHeight),homeSize);
      assert(await page.isHidden('#chat') && await chat.isHidden('#homeViewport') && await chat.isHidden('#titlebar'));
    };
    const closeChat=async()=>{
      await page.click('#chatToggle');
      await chat.locator('#chat').waitFor({state:'hidden'});
      assert.equal(await page.textContent('#chatToggle'),'对话');
      assert.equal(await page.evaluate(contentHeight),homeSize);
    };
    await openChat();
    await checkCorners({7:'#clear,#dismissChat'},chat);
    const clearChat=chat.getByRole('button',{name:'清空对话',exact:true});
    assert(await clearChat.isDisabled());
    assert.equal(await clearChat.textContent(),'');
    assert.equal(await clearChat.locator('img').getAttribute('src'),'Lucide/eraser.svg');
    assert(await clearChat.locator('img').evaluate(async img=>{await img.decode();return img.naturalWidth>0 && !img.draggable;}));
    assert.equal(await chat.textContent('#chatTitle'),'本地对话');
    let previousTurnsHeight;
    for (const height of [160,229,230,300,350]) {
      await chat.setViewportSize({width:390,height});
      assert(await chat.evaluate(()=>{
        const rect=id=>document.getElementById(id).getBoundingClientRect();
        const short=innerHeight<230, gap=short ? 8:14;
        return rect('chat').width===390 && rect('chat').height===innerHeight &&
          rect('dismissChat').top===(short ? 12:18) && rect('dismissChat').right===367 &&
          rect('clear').width===rect('dismissChat').width && rect('clear').height===rect('dismissChat').height &&
          rect('clear').top===rect('dismissChat').top && rect('dismissChat').left-rect('clear').right===10 &&
          rect('turns').top-rect('dismissChat').bottom===gap && rect('turns').height>=50 &&
          rect('composer').top-rect('turns').bottom===gap && innerHeight-rect('composer').bottom===(short ? 12:23) &&
          rect('composer').left===23 && rect('composer').width===344 &&
          ![...document.querySelectorAll('#chat,#chat *')].some(el=>getComputedStyle(el).webkitAppRegion==='drag');
      }),'独立对话窗口应适配可用高度 '+height);
      if (height===300) previousTurnsHeight=(await chat.locator('#turns').boundingBox()).height;
      if (height===350) assert.equal((await chat.locator('#turns').boundingBox()).height-previousTurnsHeight,50,'新增高度应全部留给消息区');
      await chat.fill('#message','第一行\n第二行\n第三行');
      assert((await chat.locator('#turns').boundingBox()).height>=50);
      await chat.fill('#message','');
    }
    await chat.click('#dismissChat');
    await page.locator('#chatToggle[aria-expanded=false]').waitFor();
    await openChat();
    await chat.keyboard.press('Escape');
    await page.locator('#chatToggle[aria-expanded=false]').waitFor();
    assert(await chat.evaluate(()=>window.calls.filter(([op])=>op==='chat').every(([,flag])=>flag===false)));
    await page.evaluate(()=>window.notify('chatFailed'));
    assert.equal(await page.textContent('#notice'),'对话窗口未能打开 请重试');
    await page.click('#notice');
    await openChat();
    await page.click('#settings');
    await page.click('#showAbout');
    await page.keyboard.press('Escape');
    await page.click('#dismissShortcuts');
    await page.evaluate(()=>window.notify('usagePanel'));
    await page.getByRole('button',{name:'累计'}).click();
    await settlePeriod();
    await checkColumns();
    assert(await chat.isVisible('#message'));
    await page.keyboard.press('Escape');
    assert(await page.isVisible('#chatToggle .collapse') && await page.isHidden('#chatToggle .openChat'));
    await stablePress('#chatToggle');
    await stablePress('#send',chat);
    await checkEditor('#message',chat);
    await chat.fill('#message','输入中');
    await page.evaluate(()=>window.notify('update',{phase:'available',automatic:true,version:'1.2.3'}));
    assert(await chat.isHidden('#updateDialog') && await focused()==='message');
    await page.click('#dismissUpdate');
    await page.click('#settings');
    assert(await page.locator('#shortcuts').evaluate(el=>!el.getAnimations({subtree:true}).length));
    await page.click('#showSettings');
    assert(await page.isVisible('#settingsPanel') && await chat.isVisible('#message'));
    assert.equal(await page.evaluate(contentHeight),homeSize);
    await page.keyboard.press('Escape');
    assert(await page.isVisible('#shortcuts'));
    await page.click('#showUsage');
    await page.keyboard.press('Escape');
    assert.equal(await focused(),'message');
    assert.equal(await chat.inputValue('#message'),'输入中');
    await openShare();
    await page.click('#shareToggle');
    await page.evaluate(()=>window.setState({phase:'stopping',sharing:false,shareURL:'',shareModel:''}));
    await chat.evaluate(()=>window.setState({phase:'stopping'}));
    assert(await chat.isDisabled('#message') && await chat.isEnabled('#dismissChat'));
    assert(await page.isEnabled('#shareToggle'));
    assert.equal(await page.getAttribute('#shareToggle','aria-checked'),'true');
    assert.match(await page.textContent('#shareKeyMask'),/^•+$/);
    await page.evaluate(()=>window.setState({phase:'ready'}));
    await chat.evaluate(()=>window.setState({phase:'ready'}));
    await page.keyboard.press('Escape');
    await closeChat();
    await openChat();
    assert.equal(await chat.inputValue('#message'),'输入中');
    await page.click('#copy');
    await chat.locator('#composer').click({position:{x:8,y:8}});
    assert.equal(await focused(),'message');
    const draft='<b>测试  消息</b>\n    A B';
    await chat.fill('#message',draft);
    await chat.keyboard.press('Shift+Enter');
    assert((await chat.inputValue('#message')).endsWith('\n'));
    await chat.evaluate(()=>{
      const field=document.querySelector('#message');
      field.dispatchEvent(new CompositionEvent('compositionstart'));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
      field.dispatchEvent(new CompositionEvent('compositionend'));
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,bubbles:true}));
    });
    assert.equal(await calls('send'),0);
    await chat.keyboard.press('Enter');
    assert(await chat.isDisabled('#clear'),'生成中禁止清空');
    assert.equal(await chat.locator('.bubble b').count(),0);
    assert.equal(await chat.locator('.bubble').count(),2);
    assert.equal(await chat.locator('.bubble.user').textContent(),draft);
    await checkTracking('.bubble',chat);
    await checkCorners({8:'.turn > img[src="UserAvatar.svg"]','16%':'.turn > img[src="Icon.png"]',10:'.bubble'},chat);
    const avatars=await chat.locator('.turn').evaluateAll(rows=>Promise.all(rows.map(async row=>{
      const [image,message]=row.children;
      await image.decode();
      const a=image.getBoundingClientRect(),b=message.getBoundingClientRect();
      return [image.getAttribute('src'),a.width,a.height,a.top-b.top,a.left>b.left?a.left-b.right:a.right-b.left];
    })));
    assert.deepEqual(avatars,[['UserAvatar.svg',32,32,2,8],['Icon.png',32,32,2,-8]]);
    const fills=await chat.locator('.bubble').evaluateAll(els=>els.map(el=>getComputedStyle(el).backgroundColor));
    assert.notEqual(fills[0],fills[1],'用户与模型的气泡颜色应易于区分');
    assert.deepEqual(await chat.locator('.bubble.user .indent').allTextContents(),[' ','    ']);
    assert(await chat.locator('.bubble.user .indent').evaluateAll(els=>els.every(el=>{
      const style=getComputedStyle(el);
      return style.letterSpacing==='normal' && style.wordSpacing==='0px';
    })));
    await chat.fill('#message','下一条草稿');
    await chat.keyboard.press('Enter');
    await closeChat();
    await openChat();
    assert.equal(await chat.inputValue('#message'),'下一条草稿');
    assert.equal(await calls('send'),1);
    assert.equal(await calls('cancel'),0);
    await chat.click('#send');
    assert.equal(await calls('cancel'),1);
    assert.equal(await focused(),'message');
    if (process.env.UI_OUTPUT) await chat.screenshot({path:path.join(process.env.UI_OUTPUT,'chat.png'),omitBackground:true});
    await chat.dblclick('#send');
    assert.equal(await calls('send'),2);
    assert.equal(await calls('cancel'),1);
    await chat.click('#send');
    assert.equal(await calls('cancel'),2);
    await chat.fill('#message','下一条草稿');
    await chat.click('#clear',{position:{x:5,y:13}});
    assert(await chat.isHidden('#clearDialog') && !await chat.getAttribute('#clear','aria-haspopup'));
    assert.equal(await chat.locator('.bubble').count(),0);
    assert.equal(await chat.inputValue('#message'),'');
    assert(await chat.isDisabled('#clear'));
    assert.equal(await focused(),'message');
    await chat.evaluate(()=>window.setState({turns:Array.from({length:20},(_,i)=>({role:'assistant',content:'测试 '+i}))}));
    const turns=chat.locator('#turns');
    const end=await turns.evaluate(el=>el.scrollTop);
    assert.deepEqual(await entries(null,turns),[],'自动定位不播放滚动动画');
    const initialTop=await turns.evaluate(el=>el.scrollTop);
    await entries(initialTop-1,turns);
    await entries(initialTop,turns);
    const enterHistory=await turns.evaluate(el=>{
      const row=[...el.firstElementChild.children].findLast(c=>c.offsetTop+c.offsetHeight<=el.scrollTop);
      return row.offsetTop+row.offsetHeight-8;
    });
    assert((await entries(enterHistory,turns)).length>0,'滚动历史消息时播放入场动画');
    assert.equal(await turns.evaluate(el=>el.scrollHeight-el.clientHeight),end);
    await entries(end,turns);
    await chat.evaluate(async()=>{
      const {turns}=await window.glimmer.invoke('state');
      window.setState({turns:[...turns,{role:'assistant',content:'恢复自动跟随'}]});
    });
    assert.deepEqual(await entries(null,turns),[],'用户滚回底部后再次自动跟随不能触发入场动画');
    assert(await turns.evaluate(el=>el.scrollTop===el.scrollHeight-el.clientHeight && el.getAnimations({subtree:true}).length===0));
    await entries(enterHistory,turns);
    assert(await turns.evaluate(el=>{
      window.notify('chat',false);
      window.notify('chat',true);
      return el.scrollTop===el.scrollHeight-el.clientHeight && !el.getAnimations({subtree:true}).length;
    }),'动画未完就收起再展开对话应直接显示最新消息');
    await chat.evaluate(()=>window.setState({turns:[]}));
    const history=[{role:'user',content:'第一问'},{role:'assistant',content:'长回复'.repeat(300)}];
    await chat.evaluate(turns=>window.setState({turns}),history);
    await chat.locator('#turns').evaluate(el=>{el.scrollTop=0;});
    await chat.fill('#message','第二问');
    await chat.keyboard.press('Enter');
    assert(await chat.locator('#turns').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<=1),'发送新消息时应回到底部');
    const stream=[...history,{role:'user',content:'第二问'},{role:'assistant',content:'回复中'}];
    const idleWrites=await chat.evaluate(turns=>{
      const log=document.getElementById('turns');
      log.scrollTop=0;
      window.setState({turns,replyId:42});
      const observer=new MutationObserver(()=>{});
      observer.observe(document.body,{attributes:true,childList:true,subtree:true});
      window.setState({});
      const count=observer.takeRecords().length;
      observer.disconnect();
      return count;
    },stream);
    assert.equal(idleWrites,0,'相同状态无需改写界面');
    const reply=(replyId,offset,text)=>chat.evaluate(data=>window.notify('reply',data),{replyId,offset,text});
    const bubble=chat.locator('.bubble').last();
    await reply(41,3,'旧消息');
    assert.equal(await bubble.textContent(),'回复中','上一轮迟到的消息不能串入新回复');
    await reply(42,2,'中 👋');
    await reply(42,2,'中 👋');
    assert.equal(await bubble.textContent(),'回复中 👋','与中途状态重叠的增量只能生效一次');
    assert.equal(await chat.locator('#turns').evaluate(el=>el.scrollTop),0,'回复更新时应保留阅读位置');
    await closeChat();
    await reply(42,6,'继续');
    assert.equal(await bubble.textContent(),'回复中 👋','收起时暂停更新气泡');
    await openChat();
    assert.equal(await bubble.textContent(),'回复中 👋继续','重新展开时应显示最新增量');
    await closeChat();
    stream.at(-1).content='完成';
    await chat.evaluate(turns=>window.setState({turns,generating:false}),stream);
    assert.notEqual(await chat.locator('.bubble').last().textContent(),'完成','收起时暂停更新气泡');
    await openChat();
    await reply(42,2,'迟到');
    assert.equal(await chat.locator('.bubble').last().textContent(),'完成');
    await chat.click('#clear');
    await reply(42,0,'旧消息');
    assert.equal(await chat.locator('.bubble').count(),0,'清空后不可恢复历史回复');
    await chat.evaluate(()=>window.delayClear=true);
    await chat.fill('#message','待清除的旧草稿');
    await chat.click('#clear');
    await chat.fill('#message','清空请求发出后输入的新草稿');
    await chat.evaluate(()=>{window.delayClear=false;window.finishClear();});
    assert.equal(await chat.inputValue('#message'),'清空请求发出后输入的新草稿','清空完成时保留后续输入');
    assert(await chat.isEnabled('#clear'));
    await chat.click('#clear');
    assert.equal(await chat.inputValue('#message'),'');
    await chat.evaluate(()=>{window.failSend=true;});
    await chat.fill('#message','草稿内容\n第二行');
    await chat.keyboard.press('Enter');
    assert.equal(await chat.inputValue('#message'),'草稿内容\n第二行','请求失败且没有回复时应恢复原始草稿');
    await chat.evaluate(()=>{window.failSend=false;window.waitForCancel=true;});
    await chat.keyboard.press('Enter');
    await chat.click('#send');
    assert.equal(await chat.inputValue('#message'),'草稿内容\n第二行','首字前取消应恢复原始草稿');
    await chat.keyboard.press('Enter');
    await chat.fill('#message','下一条');
    await chat.click('#send');
    assert.equal(await chat.inputValue('#message'),'下一条','取消不能覆盖新输入');
    const switchDraft=id=>chat.evaluate(id=>window.setState({selected:{id,name:'same',badges:[]}}),id);
    await switchDraft('draft-a');
    assert.equal(await chat.inputValue('#message'),'');
    await switchDraft('draft-other');
    await chat.fill('#message','B');
    await switchDraft('draft-a');
    await chat.fill('#message','A 不应误发');
    const sendCount=await calls('send');
    await chat.hover('#send');
    await chat.mouse.down();
    await switchDraft('draft-other');
    await chat.mouse.up();
    assert.equal(await calls('send'),sendCount,'按下发送至松开之间切换模型不能发送另一个模型的草稿');
    await chat.evaluate(()=>window.setState({turns:[{role:'assistant',content:'保留此记录'}]}));
    const clears=await calls('clear');
    await chat.hover('#clear');
    await chat.mouse.down();
    await switchDraft('draft-a');
    await chat.mouse.up();
    assert.equal(await calls('clear'),clears,'按住清空时切换模型不清除另一个模型的对话');
    for (const [button,id] of [['#send','draft-other'],['#clear','draft-a']]) {
      await chat.focus(button);
      await chat.keyboard.down('Space');
      await switchDraft(id);
      await chat.keyboard.up('Space');
    }
    assert.equal(await calls('send'),sendCount);
    assert.equal(await calls('clear'),clears);
    await chat.evaluate(()=>{window.delaySend=true;window.waitForCancel=false;});
    for (const reason of ['chatStale','chatRolledBack']) {
      await switchDraft('draft-a');
      const text='  '+reason+'\n保留原文  ';
      await chat.fill('#message',text);
      await chat.keyboard.press('Enter');
      await switchDraft('draft-other');
      await chat.evaluate(reason=>window.finishSend(reason),reason);
      assert.equal(await chat.inputValue('#message'),'B');
      await switchDraft('draft-a');
      assert.equal(await chat.inputValue('#message'),text,'发送撤回或过期后恢复原模型草稿');
    }
    const switchSource=(id,conversationId)=>chat.evaluate(selected=>window.setState({
      selected,turns:[{role:'assistant',content:selected.conversationId}]
    }),{id,conversationId,name:'Qwen'});
    await switchSource('service:q','digest-a');
    await chat.fill('#message','同一个模型的草稿');
    await chat.locator('#message').evaluate(el=>el.setSelectionRange(2,4));
    await switchSource('disk:q','digest-a');
    assert.equal(await chat.inputValue('#message'),'同一个模型的草稿');
    assert.deepEqual(await chat.locator('#message').evaluate(el=>[el.selectionStart,el.selectionEnd]),[2,4]);
    await chat.keyboard.press('Enter');
    await switchSource('service:q','digest-a');
    await chat.evaluate(()=>window.finishSend('chatStale'));
    assert.equal(await chat.inputValue('#message'),'同一个模型的草稿','身份验证通过时能跨服务和磁盘恢复草稿');
    await switchSource('service:q','digest-b');
    assert.equal(await chat.inputValue('#message'),'','同名不同摘要不能混用草稿');
    assert.equal(await chat.locator('.bubble').textContent(),'digest-b');
    await switchSource('disk:q','digest-a');
    assert.equal(await chat.inputValue('#message'),'同一个模型的草稿');
    assert.equal(await chat.locator('.bubble').textContent(),'digest-a');
    await switchDraft('draft-a');
    await chat.evaluate(()=>{window.delaySend=false;});
    await chat.fill('#message','  A  \n第二行');
    await switchDraft('draft-b');
    assert.equal(await chat.inputValue('#message'),'');
    assert.equal(await chat.evaluate(()=>window.calls.findLast(([op])=>op==='chatDraft')[1]),true);
    await page.evaluate(()=>window.notify('update',{phase:'available',version:'1.2.3'}));
    await page.click('#installUpdate');
    assert.equal(await page.evaluate(()=>window.calls.findLast(([op])=>op==='installUpdate')[1]),undefined);
    await page.click('#dismissUpdate');
    await chat.fill('#message','B');
    await switchDraft('draft-a');
    assert.equal(await chat.inputValue('#message'),'  A  \n第二行');
    await chat.fill('#message','');
    await switchDraft('draft-b');
    assert.equal(await chat.inputValue('#message'),'B');
    await switchDraft('draft-a');
    assert.equal(await chat.inputValue('#message'),'');
    await closeChat();
    assert(await chat.evaluate(()=>{
      const drafts=window.calls.filter(([op])=>op==='chatDraft').map(([,flag])=>flag);
      return drafts.length && drafts.every((v,i)=>typeof v==='boolean' && drafts[i-1]!==v);
    }),'仅在有无草稿发生变化时通知主进程');
    assert(await chat.evaluate(()=>['cancel','clear','send'].every(k=>window.calls.some(([op])=>op===k))));
    const picture={name:'Qwen-Image-2.1-Turbo',id:'photo',backend:'Diffusers',imageMode:'strength',badges:['Diffusers','SAFETENSORS']};
    const png=fs.readFileSync(path.join(tmp,'Icon.png'));
    await openChat();
    await chat.evaluate(({selected,png})=>{
      window.png=png;
      window.setState({selected,phase:'off',turns:[{role:'user',content:'夕阳下的行星'},{role:'assistant',content:'',imageID:'test'}]});
    },{selected:picture,png:'data:image/png;base64,'+png.toString('base64')});
    await chat.waitForFunction(()=>document.querySelector('.imageResult img')?.naturalWidth>0);
    assert(await chat.isDisabled('#message'));
    assert.equal(await chat.getAttribute('#message','placeholder'),'模型就绪后可输入');
    await chat.click('.imageResult');
    assert(await chat.isVisible('#previewImage') && await chat.isDisabled('#editImage'));
    await chat.click('#saveImage');
    assert.equal(await calls('saveImage'),1);
    await chat.keyboard.press('Escape');
    await chat.evaluate(()=>window.setState({phase:'ready'}));
    await chat.click('.imageResult');
    await chat.click('#editImage');
    assert(await chat.isVisible('#sourceImage'));
    await chat.click('#attach');
    assert(await chat.isHidden('#sourceImage'));
    const attachPaint=await controlPaint(chat,'#attach,#send');
    await chat.evaluate(()=>{
      const read=FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL=function(file){
        FileReader.prototype.readAsDataURL=read;
        window.finishRead=()=>read.call(this,file);
      };
    });
    await chat.setInputFiles('#imageFile',{name:'sample.png',mimeType:'image/png',buffer:png});
    assert(await chat.isDisabled('#attach'));
    assert.deepEqual(await controlPaint(chat,'#attach,#send'),attachPaint);
    await chat.evaluate(()=>window.finishRead());
    await chat.waitForSelector('#sourceImage:not([hidden])');
    await chat.fill('#message','改成蓝色');
    await chat.evaluate(()=>{window.delaySend=true;});
    await chat.click('#send');
    await chat.waitForFunction(()=>window.calls.some(([op,payload])=>op==='send' && payload?.prompt==='改成蓝色'));
    assert(await chat.evaluate(()=>window.calls.at(-1)[1].image===window.png));
    await chat.evaluate(()=>window.finishSend('chatRolledBack'));
    await chat.waitForFunction(()=>document.querySelector('#message').value==='改成蓝色');
    const mediaClears=await calls('clear');
    assert.equal(await clearChat.getAttribute('aria-haspopup'),'dialog');
    await clearChat.press('Space');
    await checkClearDialog(chat,'图片');
    await chat.evaluate(()=>document.getElementById('confirmClear').click());
    assert(await chat.isVisible('#clearDialog'),'脚本点击不能清空');
    await chat.keyboard.press('Enter');
    assert(await chat.isHidden('#clearDialog') && await clearChat.evaluate(el=>el===document.activeElement));
    await clearChat.click();
    await chat.keyboard.press('Escape');
    assert(await chat.isHidden('#clearDialog') && await chat.isVisible('#chat'));
    await clearChat.click();
    await chat.mouse.click(20,30);
    assert(await chat.isHidden('#clearDialog'));
    await clearChat.click();
    await chat.mouse.move(195,175);
    await chat.mouse.wheel(0,25);
    await chat.locator('#clearDialog').waitFor({state:'hidden'});
    await clearChat.click();
    await chat.evaluate(()=>window.dispatchEvent(new Event('blur')));
    assert(await chat.isHidden('#clearDialog'));
    await clearChat.click();
    await chat.click('#cancelClear');
    assert.equal(await calls('clear'),mediaClears);
    assert.equal(await chat.inputValue('#message'),'改成蓝色');
    assert(await chat.isVisible('#sourceImage') && await chat.isVisible('.imageResult'));
    await chat.click('#clear');
    await chat.focus('#confirmClear');
    await chat.keyboard.press('Enter');
    assert.equal(await calls('clear'),mediaClears+1);
    assert.equal(await chat.inputValue('#message'),'');
    assert(await chat.isDisabled('#clear'));
    assert.equal(await chat.locator('.bubble, #sourceImage[src], #previewImage[src]').count(),0);
    await switchDraft('draft-b');
    assert.equal(await chat.inputValue('#message'),'B','保留其他模型的草稿');
    await chat.evaluate(selected=>window.setState({selected,phase:'off',imageHistory:true}),picture);
    assert.equal(await chat.inputValue('#message'),'');
    assert(await chat.isHidden('#sourceImage') && await chat.isEnabled('#clear'));
    await chat.click('#clear');
    await chat.click('#confirmClear');
    assert(await chat.isDisabled('#clear'));
    await checkImageBubbles(chat,picture,png);
    const clip={...picture,id:'video',name:'LTX-2.5',imageMode:'video',imageLimit:1};
    await chat.evaluate(async selected=>{
      // Generate a tiny silent local clip so playback tests never need network access or model weights.
      const canvas=document.createElement('canvas');
      canvas.width=64;
      canvas.height=32;
      const ctx=canvas.getContext('2d');
      const stream=canvas.captureStream(24);
      const recorder=new MediaRecorder(stream,{mimeType:'video/mp4;codecs="avc1.42E01E"'});
      const data=new Promise(resolve=>recorder.ondataavailable=e=>resolve(e.data));
      recorder.start();
      for (let i=0;i<5;i++) {
        ctx.fillStyle=i%2?'#111':'#222';
        ctx.fillRect(0,0,64,32);
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      recorder.stop();
      stream.getTracks().forEach(track=>track.stop());
      window.mp4='data:video/mp4;base64,'+new Uint8Array(await (await data).arrayBuffer()).toBase64();
      window.setState({selected,phase:'ready',generating:false,turns:[{role:'assistant',content:'',imageID:'movie',video:true}]});
    },clip);
    assert.equal(await chat.getAttribute('#message','placeholder'),'输入视频描述');
    await clearChat.click();
    await checkClearDialog(chat,'视频');
    const beforeSwitch=await calls('clear');
    await chat.evaluate(selected=>window.setState({selected}),picture);
    assert(await chat.isHidden('#clearDialog'),'切换模型时清空确认应自动关闭');
    await chat.evaluate(selected=>window.setState({selected}),clip);
    assert.equal(await calls('clear'),beforeSwitch);
    await chat.fill('#message','');
    await chat.click('#send');
    assert.equal(await chat.textContent('#notice'),'请输入视频描述');
    await chat.click('#notice');
    await chat.click('.videoResult');
    await chat.waitForFunction(()=>document.querySelector('#previewVideo').videoWidth===64);
    assert(await chat.isHidden('#editImage') && await chat.isHidden('#previewImage'));
    assert.equal(await chat.textContent('#saveImage'),'保存视频');
    const pausedWhenHidden=await chat.locator('#previewVideo').evaluate(async video=>{
      video.loop=true;
      await video.play();
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      return video.paused;
    });
    assert(pausedWhenHidden,'窗口隐藏时应暂停播放，恢复时不自动播放');
    await chat.click('#saveImage');
    assert.equal(await chat.evaluate(()=>window.calls.findLast(([op])=>op==='saveImage')[1]),'movie');
    await chat.click('#closeImage');
    assert.equal(await chat.getAttribute('#previewVideo','src'),null);
    await chat.close();
    const previous=await page.evaluate(async()=>window.glimmer.invoke('state'));
    const unknown={id:'api',name:'Local',backend:'本机 API',badges:['本机 API']};
    await page.evaluate(models=>window.setState({models}),[previous.selected,picture,clip,unknown]);
    await page.click('#model');
    const pickerIcons=page.locator('.entry .modelIcon img');
    assert.deepEqual(await pickerIcons.evaluateAll(images=>Promise.all(images.map(async img=>{
      await img.decode();
      return [img.getAttribute('src'),img.width,img.height,!img.alt && !img.draggable];
    }))),['square-text','image','video','box'].map(symbol=>['Lucide/'+symbol+'.svg',20,20,true]));
    assert.equal(await pickerIcons.first().evaluate(el=>getComputedStyle(el).filter===getComputedStyle(document.querySelector('#add img')).filter),true);
    assert.notEqual(await pickerIcons.first().evaluate(el=>getComputedStyle(el).filter),await pickerIcons.nth(1).evaluate(el=>getComputedStyle(el).filter));
    await page.evaluate(async()=>{
      const {models}=await window.glimmer.invoke('state');
      models[1].imageMode='video';
      window.setState({models});
    });
    assert.equal(await pickerIcons.nth(1).getAttribute('src'),'Lucide/video.svg');
    await page.keyboard.press('Escape');
    await page.evaluate(models=>window.setState({models}),previous.models);
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'704x448',seconds:4},phase:'ready'}),clip);
    await page.hover('#contextControl');
    await page.mouse.down();
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'1024x1024',steps:8,strength:0.7},phase:'ready'}),picture);
    await page.mouse.up();
    assert(await page.isHidden('#contextPicker'),'按下尺寸按钮后切换模型，松开不应打开新模型的设置');
    assert.equal(await page.textContent('#contextText'),'1024 × 1024');
    await page.click('#contextControl');
    assert.equal(await page.textContent('#contextTitle'),'模型参数');
    assert.equal(await page.getAttribute('#contextControl','aria-label'),'选择模型参数，尺寸 1024 × 1024');
    assert(await page.isHidden('#effortRow'));
    const imageGrid=page.locator('#imageSizes');
    assert.equal(await imageGrid.locator('button').count(),9);
    assert.equal(await imageGrid.evaluate(el=>el.clientHeight),154);
    assert.equal((await imageGrid.locator('button').first().boundingBox()).height,72);
    const optionHeights=()=>page.locator('#imageOptions label:visible').evaluateAll(rows=>rows.map(row=>row.offsetHeight));
    assert.deepEqual(await optionHeights(),[44,44]);
    assert.equal(await page.inputValue('#imageSteps'),'8');
    assert.equal(await page.textContent('#imageSteps + output'),'08');
    assert.equal(await page.textContent('#imageStrength + output'),'70%');
    await checkNativeSlider(page,'imageSteps');
    await checkNativeSlider(page,'imageStrength');
    const strength=await page.locator('#imageStrength').boundingBox();
    await page.mouse.click(strength.x+strength.width-3,strength.y+strength.height/2);
    assert.equal(await page.textContent('#imageStrength + output'),'100%');
    assert.equal(await page.evaluate(()=>window.calls.findLast(([op])=>op==='imageSettings')[1].strength),1);
    await checkNativeSlider(page,'imageStrength');
    assert.deepEqual(await page.locator('#imageStrength').boundingBox(),strength);
    await page.mouse.move(180,52);
    await view('Windows-image');
    await page.focus('#imageSizes button[aria-pressed="true"]');
    assert(await imageGrid.locator('[aria-pressed="true"] .check').isVisible());
    const sliders=await page.locator('#imageSteps').boundingBox();
    await checkGridMotion(imageGrid,3);
    await checkFreeScroll(page,imageGrid);
    assert.deepEqual(await page.locator('#imageSteps').boundingBox(),sliders);
    await page.keyboard.press('ArrowUp');
    assert(await imageGrid.evaluate(el=>el.scrollTop>0 && el.querySelector('button:last-child').getBoundingClientRect().bottom<=el.getBoundingClientRect().bottom));
    assert.deepEqual(await page.locator('#imageSteps').boundingBox(),sliders);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.click('#contextControl');
    assert(await imageGrid.evaluate(el=>el.scrollTop>0 && document.activeElement.textContent==='1024 × 1536'));
    await view('image-options-scrolled');
    await page.click('#imageSizes button:first-child');
    assert(await imageGrid.locator('button:first-child .check').isVisible());
    assert.equal(await imageGrid.locator('.check').count(),1);
    await page.locator('#imageSteps').press('Home');
    assert.equal(await page.textContent('#imageSteps + output'),'01');
    assert.equal(await page.evaluate(()=>window.calls.findLast(([op])=>op==='imageSettings')[1].steps),1);
    await page.locator('#imageSteps').press('End');
    await page.locator('#imageStrength').press('Home');
    assert.equal(await page.inputValue('#imageSteps'),'80');
    assert.equal(await page.textContent('#imageSteps + output'),'80');
    assert.equal(await page.inputValue('#imageStrength'),'10');
    await view('image-options');
    await page.keyboard.press('Escape');
    assert.equal(await page.textContent('#contextText'),'512 × 512');
    for (const [steps,imageMode,name] of [[8,'both','step'],[null,'strength','strength'],[null,'both','no-slider']]) {
      const hasSlider=steps!==null || imageMode==='strength';
      await page.evaluate(({picture,steps,imageMode})=>window.setState({selected:{...picture,imageMode},
        imageSettings:{size:'512x512',steps,strength:0.7}}),{picture,steps,imageMode});
      await page.click('#contextControl');
      assert.equal(await page.isVisible('#imageSteps'),steps!==null);
      assert.equal(await page.isVisible('#imageStrength'),imageMode==='strength');
      assert.deepEqual(await optionHeights(),hasSlider?[44]:[]);
      assert.equal(await imageGrid.evaluate(el=>el.clientHeight),hasSlider ? 210:266);
      assert.equal((await imageGrid.locator('button').first().boundingBox()).height,hasSlider ? 64:82);
      assert(await imageGrid.evaluate(el=>el.clientHeight===el.scrollHeight &&
        el.querySelector('button:last-child').getBoundingClientRect().bottom===el.getBoundingClientRect().bottom));
      await view('image-options-'+name);
      await imageGrid.evaluate(el=>el.firstChild.append(el.querySelector('button').cloneNode(true)));
      await checkGridMotion(imageGrid,1);
      await checkFreeScroll(page,imageGrid);
      await page.keyboard.press('ArrowUp');
      assert(await imageGrid.evaluate(el=>el.scrollTop>0 && document.activeElement===el.querySelector('button:last-child')));
      await page.keyboard.press('Escape');
    }
    const videoOptions=async videoSizes=>{
      await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'704x448',seconds:3}}),{...clip,videoSizes});
      await page.click('#contextControl');
      assert.equal(await page.textContent('#contextTitle'),'模型参数');
      assert.equal(await page.getAttribute('#contextControl','aria-label'),'选择模型参数，尺寸 704 × 448，时长 3 秒');
      assert.equal(await imageGrid.locator('button').count(),videoSizes.length);
      assert.equal(await imageGrid.evaluate(el=>el.clientHeight),210);
      assert.equal((await imageGrid.locator('button').first().boundingBox()).height,64);
      assert(await imageGrid.evaluate(el=>el.querySelector('button').getBoundingClientRect().top===el.getBoundingClientRect().top));
    };
    await videoOptions(['512x320','704x448','768x512']);
    assert.deepEqual(await optionHeights(),[44]);
    assert(await imageGrid.evaluate(el=>el.scrollHeight===el.clientHeight));
    const durationSlider=await page.locator('#videoSeconds').boundingBox();
    assert.equal(await imageGrid.locator('button[aria-pressed="true"] .ratio').textContent(),'11:7');
    assert.equal(await page.textContent('#videoSeconds + output'),'3 秒');
    await page.locator('#videoSeconds').press('End');
    await page.click('#imageSizes button:last-child');
    assert.deepEqual(await page.evaluate(()=>window.calls.findLast(([op])=>op==='imageSettings')[1]),
      {id:clip.id,size:'768x512',seconds:5});
    await view('video-options-short');
    await page.keyboard.press('Escape');
    await videoOptions(['1024x576','576x1024','576x576','704x448','448x704','768x512',
      '512x768','768x576','576x768','640x512','512x640','512x320']);
    assert.deepEqual(await imageGrid.locator('button:nth-child(-n+3) .ratio').allTextContents(),['16:9','9:16','1:1']);
    assert(await imageGrid.getByRole('button',{name:'16 比 9，1024 × 576'}).isVisible());
    assert(await imageGrid.evaluate(el=>el.scrollHeight>el.clientHeight &&
      el.querySelector('button:nth-child(9)').getBoundingClientRect().bottom===el.getBoundingClientRect().bottom &&
      Array.from(el.querySelectorAll('button')).every(button=>{
        const [w,h]=button.querySelector('.ratio').textContent.split(':').map(Number);
        const rect=button.querySelector('i').getBoundingClientRect();
        return Math.abs(rect.width/rect.height-w/h)<.01;
      })));
    assert.deepEqual(await page.locator('#videoSeconds').boundingBox(),durationSlider);
    await checkNativeSlider(page,'videoSeconds');
    await page.click('#contextTitle');
    await view('Windows-video');
    await view('video-options');
    await checkGridMotion(imageGrid,3);
    await checkFreeScroll(page,imageGrid);
    await page.click('#imageSizes button:last-child');
    assert.deepEqual(await page.locator('#videoSeconds').boundingBox(),durationSlider);
    await page.keyboard.press('Escape');
    await page.click('#contextControl');
    assert(await imageGrid.evaluate(el=>el.scrollTop>0 && document.activeElement===el.querySelector('button:last-child') &&
      el.querySelector('button:last-child').getAttribute('aria-pressed')==='true' &&
      el.querySelector('button:last-child').getBoundingClientRect().bottom===el.getBoundingClientRect().bottom));
    assert.deepEqual(await page.locator('#videoSeconds').boundingBox(),durationSlider);
    await view('video-options-scrolled');
    // Rescanning can narrow a model's available sizes while the picker is open.
    await page.evaluate(selected=>window.setState({selected}),{...clip,videoSizes:['512x320']});
    assert.equal(await imageGrid.locator('button').count(),1);
    assert(await imageGrid.evaluate(el=>el.scrollTop===0 && el.querySelector('button')===document.activeElement));
    assert.deepEqual(await page.locator('#videoSeconds').boundingBox(),durationSlider);
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'704x448',seconds:3}}),clip);
    assert.equal(await imageGrid.locator('button').count(),modelRules.videoSizes.length);
    assert.equal(await imageGrid.locator('button[aria-pressed="true"] .ratio').textContent(),'11:7');
    await view('video-options-default');
    // A replacement checkpoint can have the same catalog ID but different controls.
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'512x512',steps:20,strength:0.5}}),
      {...clip,imageMode:'strength'});
    assert(await page.isHidden('#videoSeconds') && await page.isVisible('#imageStrength'));
    assert.equal(await page.inputValue('#imageSteps'),'20');
    assert.equal(await imageGrid.locator('[aria-pressed="true"]').textContent(),'512 × 512');
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'704x448',seconds:4}}),clip);
    assert(await page.isVisible('#videoSeconds') && await page.isHidden('#imageSteps'));
    assert.equal(await page.inputValue('#videoSeconds'),'4');
    await page.keyboard.press('Escape');
    const usageImages=patch=>page.evaluate(patch=>{
      const total={calls:3,images:3,imageSeconds:15,reported:0,input:0,cache:0,output:0,...patch};
      window.totals={periods:[0,1,2].map(()=>({total,local:total}))};
      window.notify('usagePanel');
    },patch);
    await usageImages({});
    await page.waitForFunction(()=>document.querySelector('#tokenUnit').textContent==='Video' && document.querySelector('#tokenSum').textContent==='3');
    assert.equal(await page.textContent('#usageSpeed+span'),'Video / s');
    assert.equal(await usageRows.locator('.usageName img').last().getAttribute('src'),'Lucide/video.svg');
    assert.deepEqual(await page.locator('#usageRows .usageRow span:last-child').allTextContents(),['3 部','0 部','3 部']);
    await view('video-usage');
    await page.keyboard.press('Escape');
    await page.evaluate(selected=>window.setState({selected,imageSettings:{size:'512x512',steps:80,strength:0.1}}),picture);
    await usageImages({});
    await page.waitForFunction(()=>document.querySelector('#tokenUnit').textContent==='Picture');
    assert.equal(await page.textContent('#tokenSum'),'3');
    assert.equal(await page.textContent('#usageSpeed'),'0.20');
    assert.equal(await page.textContent('#usageSpeed+span'),'Picture / s');
    assert.equal(await usageRows.locator('.usageName img').last().getAttribute('src'),'Lucide/image.svg');
    assert.equal((await page.textContent('#usageDial')).trim(),'');
    assert.deepEqual(await page.locator('#usageRows .usageRow span:last-child').allTextContents(),['3 张','0 张','3 张']);
    await noUsageTips();
    await view('picture-usage');
    await usageImages({imageSeconds:3600});
    await page.waitForFunction(()=>Number(document.querySelector('#usageSpeed').textContent)<.001);
    assert(+await page.textContent('#usageSpeed')>0);
    await usageImages({input:5,reported:3,missingOutput:3});
    await page.waitForFunction(()=>document.querySelector('#tokenUnit').textContent==='Token');
    assert.equal(await page.textContent('#tokenSum'),'5');
    assert.equal(await page.textContent('#outputSum'),'—');
    assert.equal(await page.textContent('#speedMark'),'—');
    await usageImages({unassigned:27,reported:2,missingInput:2,missingOutput:2});
    await page.waitForFunction(()=>document.querySelector('#tokenSum').textContent==='27');
    assert.equal(await page.textContent('#tokenUnit'),'Token');
    assert.equal(await page.textContent('#usageSpeed+span'),'Token / s');
    assert.equal(await page.textContent('#speedMark'),'—');
    assert.deepEqual(await page.locator('#tokenParts b').allTextContents(),['—','—','—']);
    assert.equal(await page.textContent('.usageNotice'),'有 1 次调用未返回 Token 数');
    await usageImages({output:24,reported:3,missingInput:3,seconds:4,timedTokens:24});
    await page.waitForFunction(()=>document.querySelector('#tokenSum').textContent==='24');
    assert.equal(await page.textContent('#usageSpeed'),'6.0');
    assert.deepEqual(await page.locator('#tokenParts b').allTextContents(),['—','24 Token','—']);
    await usageImages({input:5,output:4096,seconds:8,timedTokens:4096,reported:3,imageEstimate:true});
    await page.waitForFunction(()=>document.querySelector('#tokenSum').textContent==='4101');
    assert.equal(await page.getAttribute('#tokenSum','aria-description'),'约 4,101 Token');
    assert.equal(await page.getAttribute('#outputSum','aria-description'),'约 4,096 Token');
    assert.deepEqual(await page.locator('#tokenParts b').allTextContents(),['5 Token','4096 Token','0.00 M']);
    assert.deepEqual(await rowTotals.allTextContents(),['4101 Token','0.00 M','4101 Token']);
    await checkSpeedMark('');
    assert.match(await page.getAttribute('#usageHeadline > span','aria-description'),/估算/);
    assert.equal(await page.textContent('#usageSpeed'),'512.0');
    assert.equal((await page.textContent('#usageDial')).trim(),'');
    await view('image-usage');
    await page.keyboard.press('Escape');
    await page.evaluate(previous=>window.setState({...previous,imageSettings:null}),previous);
    await page.evaluate(()=>window.setState({borrowed:true,actualContext:8192}));
    assert.equal(await page.textContent('#actual'),'8K');
    assert.equal(await page.textContent('#toggle'),'断开连接');
    await finishAction();
    assert.match((await actionStyle()).backgroundImage,/rgb\(85, 86, 93\)/);
    assert.equal((await actionStyle()).icon,'invert(1)');
    await page.click('#toggle');
    await page.evaluate(()=>window.setState({
      selected:{id:'ov',backend:'OpenVINO',name:'Qwen3-8B',badges:['OpenVINO'],capabilities:['文本']},
      borrowed:false,actualContext:null
    }));
    assert(await page.isHidden('#contextControl'));
    assert.equal(await page.textContent('#actual'),'引擎管理');
    await page.evaluate(()=>window.setState({actualContext:40960}));
    assert.equal(await page.textContent('#actual'),'40K');
    await page.evaluate(()=>window.setState({selected:null,models:[],borrowed:false,actualContext:null,error:''}));
    assert(await page.locator('#toggle').isDisabled());
    assert.equal(await page.textContent('#badges'),'点击刷新查找本机模型');
    await page.evaluate(()=>window.setState({scanning:true}));
    assert.equal(await page.getAttribute('main .refresh','aria-busy'),'true');
    assert(await page.isDisabled('main .refresh'));
    assert(await page.locator('main .refresh svg').evaluate(el=>el.getAnimations().some(a=>a.animationName==='spin')));
    assert.equal(await page.textContent('#badges'),'点击刷新查找本机模型');
    await page.evaluate(()=>window.setState({scanning:false}));
    assert(await page.isEnabled('main .refresh'));
    await openShare();
    assert(await page.isDisabled('#shareToggle'));
    assert(await page.isEnabled('#shareReset'));
    assert.equal(await page.textContent('#shareModel'),'未选择模型');
    assert(await page.isDisabled('#shareModel') && await page.isEnabled('#shareKeyMask'));
    await page.evaluate(()=>{window.offline=true;document.dispatchEvent(new Event('visibilitychange'));});
    assert.equal(await page.textContent('#shareURL'),'未连接局域网');
    assert(await page.isDisabled('#shareURL') && await page.isEnabled('#shareKeyMask') && await page.isEnabled('#shareLocalURL'));
    await page.keyboard.press('Escape');
    await page.click('#model');
    assert(await page.locator('.empty').isVisible());
    assert.equal(await page.textContent('.empty'),'未发现可启动的本机模型');
    await page.keyboard.press('Escape');
    await page.click('#minimize');
    await page.click('#close');
    assert(!await page.evaluate(()=>window.calls.some(([op])=>op==='height')),'主窗永远不向主进程请求改变高度');
    assert(await page.evaluate(()=>['context','chat','minimize','close','removeFolder'].every(k=>window.calls.some(([op])=>op===k))));
    assert.deepEqual(errors,[]);
    console.log('Windows renderer interaction checks passed (Chromium, mocked IPC)');
  } finally {
    await browser.close();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
