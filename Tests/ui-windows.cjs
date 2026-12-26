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
function preload(rules){
  const models = [
    {id:'q',name:'qwen4:35b-a3b-dflash2-nvfp4',title:'Qwen4 35B-A3B',backend:'Ollama',badges:['Ollama','NVFP4','DFlash2'],capabilities:['文本','视觉','工具','思考'],size:36682000000},
    {id:'g',name:'Gemma-4-Q4_K_M',title:'Gemma-4-Q4_K_M',backend:'GGUF',badges:['GGUF','Q4_K_M'],size:12e9},
    {id:'l',name:'Lab/DeepSeek-Long-Name-Model-Example',title:'Lab/DeepSeek-Long-Name-Model-Example',backend:'LM Studio',badges:['LM Studio'],size:7e9}
  ];
  const state={models,selected:models[0],context:32,contextOptions:[8,16,32,64],phase:'off',endpoint:'http://127.0.0.1:11434',turns:[],folders:[],hardware:'AMD Ryzen 7 9700X',memoryGB:32,generating:false,error:'',
    launchAtLogin:false,autoConnect:false,hideTrayIcon:false,hideTaskbarIcon:false,autoCheckUpdates:true,idleEnabled:false,idleMinutes:15,unifiedAccess:false,unifiedPort:null,
    oneShareEnabled:false,oneSharing:false,oneShareBusy:false,oneShareDevices:0,oneShareURL:'',oneShareError:''};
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
    const {phase,selected,turns,replyId,generating,error}=state;
    return structuredClone(child ? {phase,selected,turns,replyId,generating,error} : state);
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
          if(window.cancelReset)return;
          state.shareKeyError=window.resetError || '';
          state.shareError=state.shareKeyError;
          if (!state.shareKeyError) state.shareDevices=0;
          break;
        case 'select':state.selected=models.find(m=>m.id===arg);refreshSharing();break;
        case 'addFolder':state.folders.push(arg);break;
        case 'removeFolder':state.folders=[];break;
        case 'send':
          if (window.failSend) {state.error='未收到文本回复，请重试。';break;}
          if (window.waitForCancel) {
            window.setState({error:'',generating:true});
            await new Promise(resolve=>window.endReply=resolve);
            break;
          }
          state.turns.push({role:'user',content:arg},{role:'assistant',content:'已收到。'});
          state.generating=true;
          break;
        case 'cancel':state.generating=false;window.endReply?.();break;
        case 'clear':state.turns=[];break;
      }
      window.setState({});
      return snapshot();
    },
    async window(action,arg){
      if(child && !['chat','chatDraft'].includes(action))throw Error('子窗不应调用 '+action);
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
      if(action==='about')return {version:window.previewVersion,project:'https://github.com/wow13022024/Glimmer',feedback:'mooebing@gmail.com'};
      if(action==='openFeedback')return window.delayMail ? new Promise(resolve=>window.finishMail=resolve):!window.mailUnavailable;
      if (action==='checkUpdates') window.notify('update',{phase:'checking'});
      if (action==='dismissUpdate') window.notify('update',{phase:'idle'});
      if (action==='installUpdate') window.notify('update',{phase:'downloading',progress:0});
      if (action==='usage') return window.delayUsage ? new Promise(resolve=>window.releaseUsage=resolve):structuredClone(window.totals);
      if (action==='folder') return 'C:\\Models';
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
async function checkPageEntries(page,selector,count){
  assert(await page.locator(selector).evaluate(el=>Array.from(el.children).every(row=>{
    const style=getComputedStyle(row);
    return !row.getAnimations().length && style.opacity==='1' && style.transform==='none';
  })),selector+' 进入页面时应直接显示全部可见卡片');
  const result=await page.locator(selector).evaluate((el,count)=>{
    const original=Array.from(el.children).filter(row=>!row.hidden);
    if (original.length>count) {
      const bounds=el.getBoundingClientRect();
      const last=original[count], top=last.getBoundingClientRect().top;
      const fits=original[count-1].getBoundingClientRect().bottom<=bounds.bottom && top>=bounds.bottom;
      el.scrollTop=top-bounds.bottom+10;
      el.dispatchEvent(new Event('scroll'));
      const animated=original.filter(row=>row.getAnimations().length);
      el.scrollTop=0;
      el.dispatchEvent(new Event('scroll'));
      for (const motion of el.getAnimations({subtree:true}))motion.finish();
      return [fits,animated.length===1 && animated[0]===last];
    }
    const rows=Array.from({length:count+1-el.children.length},()=>{
      const row=el.firstElementChild.cloneNode(true);
      for(const node of [row,...row.querySelectorAll('[id]')])node.removeAttribute('id');
      return row;
    });
    let last=rows.pop();
    el.append(...rows);
    const fits=el.scrollHeight===el.clientHeight && el.lastElementChild.getBoundingClientRect().bottom<=innerHeight-18;
    el.append(last);
    if(last.getBoundingClientRect().top<el.getBoundingClientRect().bottom){
      rows.push(last);
      last=last.cloneNode(true);
      el.append(last);
    }
    el.scrollTop=last.getBoundingClientRect().top-el.getBoundingClientRect().bottom+10;
    el.dispatchEvent(new Event('scroll'));
    const animated=Array.from(el.children).filter(row=>row.getAnimations().length);
    el.scrollTop=0;
    el.dispatchEvent(new Event('scroll'));
    for(const motion of el.getAnimations({subtree:true}))motion.finish();
    for(const row of [...rows,last])row.remove();
    return [fits,animated.length===1 && animated[0]===last];
  },count);
  assert(result[0],selector+' 应完整容纳 '+count+' 项');
  assert(result[1],selector+' 滚动时只让新进入视野的卡片入场');
}
async function checkUpdates(page,view){
  const auto=page.getByRole('switch',{name:'自动检查更新',exact:true});
  const check=page.getByRole('button',{name:'检查更新',exact:true});
  const dialog=page.locator('#updateDialog');
  const signal=data=>page.evaluate(data=>window.notify('update',data),data);
  const available={phase:'available',version:'1.2.3'};
  assert.equal(await auto.getAttribute('aria-checked'),'true');
  const icon=await check.boundingBox(),back=await page.locator('#dismissSettings').boundingBox();
  assert.equal(icon.y,back.y);
  assert.equal(icon.x+icon.width+10,back.x);
  await auto.click();
  assert.equal(await auto.getAttribute('aria-checked'),'false');
  await check.click();
  assert(await check.isDisabled() && await check.locator('svg').evaluate(el=>el.getAnimations().length===1));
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
  await checkPageEntries(page,'#settingRows',4);
  assert(await page.getByRole('dialog',{name:'设置',exact:true}).isVisible());
  assert(await page.isHidden('#shortcuts') && await gear.isHidden());
  assert.deepEqual(await panel.getByRole('switch').evaluateAll(rows=>rows.map(el=>[el.id,el.closest('.preference').offsetHeight])),
    [['launchAtLogin',56],['autoConnect',56],['hideTrayIcon',56],['hideTaskbarIcon',56],['autoCheckUpdates',56],['idleEnabled',56],['unifiedAccess',56]]);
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
    await control.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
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
  await panel.evaluate(el=>Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished)));
  await view('settings-taskbar');
  await taskbar.press('Enter');
  await checkIcons(false,false);
  await taskbar.click();
  await tray.press('Space');
  await checkIcons(true,false);
  assert.equal(await page.getAttribute('#close','aria-label'),'关闭窗口并最小化到任务栏');
  await check(false,false);
  assert(await panel.evaluate(el=>el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth));
  await login.click();
  await check(true,false);
  assert(await panel.locator('.preference').evaluateAll(rows=>rows.every(row=>!row.getAnimations().length)));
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
    assert.equal(await idle.isChecked(),enabled);
    assert.equal(await page.textContent('#idleHint'),'空闲 '+minutes+' 分钟后释放内存');
    assert(await page.locator('#idleHint').evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight));
    assert(await page.isHidden('#idleOptions'));
  };
  await checkIdle(15,false);
  const rows=page.locator('#settingRows');
  await rows.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await page.waitForTimeout(340);
  const initialTop=await rows.evaluate(el=>el.scrollTop);
  await showIdle.click();
  assert(await page.getByRole('dialog',{name:'智能休眠',exact:true}).isVisible());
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
  await panel.evaluate(el=>Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished)));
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
    return {fields,starting,loading,rewrites,ready,short,disabled,off,long,shared,statuses,clearWrites,retained};
  });
  for(const fields of [result.fields,result.shared])for(const value of fields)assert.deepEqual(value,fields[0]);
  assert.deepEqual(result.starting.slice(0,2),['加载中','加载中']);
  assert.deepEqual(result.starting,result.loading);
  assert.equal(result.rewrites,0);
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
  await page.evaluate(()=>document.getElementById('refreshUsage').click());
  assert.equal((await polls()).at(-1),true);
  await page.evaluate(()=>document.getElementById('dismissUsage').click());
  const before=(await polls()).length;
  await page.clock.fastForward(59999);
  assert.equal((await polls()).length,before);
  await page.clock.fastForward(1);
  assert.equal((await polls()).length,before+1);
  await page.emulateMedia({reducedMotion:'reduce'});
  const notice=page.locator('#notice');
  const noticeHidden=async()=>{
    await notice.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    return notice.isHidden();
  };
  const memoryHint='模型文件较大，建议先用较短的上下文。';
  await page.evaluate(async memoryHint=>{
    window.setState({memoryHint});
    await window.glimmer.invoke('select','q');
  },memoryHint);
  assert.equal(await notice.textContent(),'模型文件较大 建议先用较短的上下文');
  assert(await notice.evaluate(el=>el.getAnimations().some(a=>a.transitionProperty==='opacity')));
  await notice.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
  await page.clock.fastForward(4001);
  await page.evaluate(()=>{window.setState({phase:'starting'});window.setState({phase:'off'});});
  assert(await noticeHidden(),'重试不重复弹出内存提示');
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
  assert.deepEqual(errors,[]);
  await page.close();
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
  await chat.setViewportSize({width:680,height:300});
  await chat.waitForFunction(()=>CSS.highlights.get('wrapped').size===0);
  assert.deepEqual(await highlights(),[],'同一词重新排入单行时取消着色');
  await chat.setViewportSize({width:390,height:300});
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
async function checkWindowEdges(browser,url){
  for (const scale of [1,1.25,1.5,1.75,2]) {
    const page=await browser.newPage({viewport:{width:390,height:366},deviceScaleFactor:scale});
    try {
      await page.addInitScript(preload,modelRules);
      await page.goto(url);
      await page.waitForFunction(initialized);
      const checkEdges=async()=>{
        const png=await page.screenshot({omitBackground:true});
        const edges=await page.evaluate(async data=>{
          const image=await createImageBitmap(new Blob([Uint8Array.fromBase64(data)],{type:'image/png'}));
          const {width:w,height:h}=image,ctx=new OffscreenCanvas(w,h).getContext('2d');
          ctx.drawImage(image,0,0);
          const pixels=ctx.getImageData(0,0,w,h).data;
          const alpha=(x,y)=>pixels[4*(y*w+x)+3];
          const r=Math.ceil(devicePixelRatio*18);
          return [[0,0],[w-1,0],[0,h-1],[w-1,h-1]].map(([x,y])=>{
            const a=(i,j)=>alpha(x?x-i:i,y?y-j:j);
            let partial=0;
            for(let i=0;i<r;i++) for(let j=0;j<r;j++) if(a(i,j)>0 && a(i,j)<255) partial++;
            return [a(0,0),a(r+2,0),a(0,r+2),partial>0];
          });
        },png.toString('base64'));
        for(const edge of edges) assert.deepEqual(edge,[0,255,255,true],scale+'× 外角透明、直边无留白、弧线抗锯齿');
      };
      await checkEdges();
      // A square overlay touching the corners must follow the same curve as the backdrop.
      await page.evaluate(()=>{
        const overlay=document.createElement('div');
        Object.assign(overlay.style,{position:'fixed',inset:'-1px',background:'white',zIndex:'5'});
        document.body.append(overlay);
      });
      await checkEdges();
      await page.goto('about:blank');
      await page.setViewportSize({width:390,height:300});
      await page.goto(url+'#chat');
      await checkEdges();
      await checkChatWrap(page);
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
    for(const f of ['index.html','style.css','model-display.js','renderer.js'])fs.copyFileSync(path.join(root,'Windows',f),path.join(tmp,f));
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
    // Press, hold through any CSS transition, then release outside without triggering the action.
    const stablePress=async (selector,target=page)=>{
      const control=target.locator(selector);
      await control.hover();
      const before=await control.screenshot();
      await target.mouse.down();
      try {
        await target.waitForTimeout(150);
        assert(await control.evaluate(el=>el.matches(':active')),selector+' was not pressed');
        assert(before.equals(await control.screenshot()),selector+' changed appearance while pressed');
      } finally {
        await target.mouse.move(4,210);
        await target.mouse.up();
      }
    };
    await page.waitForFunction(initialized);
    await page.waitForTimeout(340);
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
      return edge.borderRadius==='18px' && edge.cornerShape==='superellipse(1.35)' && edge.contain.includes('paint');
    }),'Windows 外框应保持连续圆角');
    assert.deepEqual(await page.locator('#badges > span').allTextContents(),['OLLAMA','NVFP4','DFLASH2']);
    const checkCorners=async (groups,target=page)=>{
      for (const [radius,selector] of Object.entries(groups)) {
        assert(await target.locator(selector).evaluateAll((els,radius)=>els.length>0 && els.every(el=>{
          const style=getComputedStyle(el);
          return style.borderRadius===radius+'px' && style.cornerShape==='superellipse(1.35)';
        }),radius),selector+' 连续曲率圆角与 macOS 不一致');
      }
    };
    await checkCorners({
      16:'.card,#shortcuts button,#updateDialog',
      12:'#shareControls,#shareFields,#usageSummary,.preference',
      10:'#appIcon,#appIcon img,.actions button,#composer,#searchRow,#usagePeriod,.preferenceIcon,#updateDialog img',
      7:'#status,#contextControl,#actual,#dismiss,#dismissContext,#dismissShare,#dismissUsage,#dismissShortcuts,#showSettings,#dismissSettings',
      6:'#badges span,#count,#contextLimit'
    });
    const normalModel=await page.evaluate(async()=>(await window.glimmer.invoke('state')).selected);
    const normalModels=await page.evaluate(async()=>(await window.glimmer.invoke('state')).models);
    await page.evaluate(selected=>window.setState({selected,models:[selected]}),{id:'strata',backend:'Strata',
      path:'C:\\Strata\\models\\qwen4-35b-a3b\\prepared\\UD-Q4_K_XL\\trunk40.gguf',capabilities:['文本','视觉'],
      name:'qwen4-35b-a3b-ud-q4_k_xl',badges:['Strata','UD-Q4_K_XL']});
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B');
    assert.equal(await page.textContent('#badges'),'STRATAUD-Q4_K_XL');
    await view('strata');
    await page.click('#model');
    assert.equal(await page.textContent('.entry.current .title'),'Qwen4 35B-A3B');
    assert(!/trunk40/i.test(await page.getAttribute('.entry.current','title')));
    await page.keyboard.press('Escape');
    await page.evaluate(t=>{window.totals=t;window.notify('usagePanel');},
      {periods:[0,1,2].map(i=>require('../Windows/usage.cjs').report([],i,new Date()))});
    assert.equal(await page.locator('#usageRows .usageName').last().textContent(),'Qwen4 35B-A3B');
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
      assert.equal(await page.getAttribute('#model','title'),name+' · 选择模型');
    }
    await page.evaluate(selected=>window.setState({selected}),{...normalModel,badges:['Ollama','MLX','NVFP4','DFlash2']});
    assert.equal(await page.getAttribute('#model','aria-label'),'Qwen4 35B-A3B-DFlash2');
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
    assert.deepEqual(await page.locator('#badges > *').allTextContents(),['GGUF','Q4_K_M','MOE','···']);
    assert.equal(await page.locator('#badges [role="tooltip"],#badges [title],#badges [tabindex]').count(),0);
    await view('overflow');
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
    assert.equal(await page.textContent('#model'),'Qwen4 35B-A3B');
    assert.deepEqual(before,await page.locator('#toggle').screenshot());
    await page.mouse.move(4,210);
    const idle = await page.locator('#toggle').screenshot();
    await page.hover('#toggle');
    assert.deepEqual(idle,await page.locator('#toggle').screenshot());
    assert.equal(await page.locator('select,#contextControl svg').count(),0);
    const initialHeight=await page.evaluate(contentHeight);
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
    assert.deepEqual(await grid.evaluate(el=>[el.scrollHeight,el.clientHeight]),[352,232]);
    const header=await page.locator('#contextTitle').boundingBox();
    const badge=await page.locator('#contextLimit').boundingBox();
    assert.equal(header.height,26);
    assert.equal(badge.x,header.x+header.width+10);
    assert(Math.abs((badge.y+badge.height/2)-(header.y+header.height/2))<.1);
    const left=await sizes.nth(0).boundingBox(), right=await sizes.nth(2).boundingBox();
    assert.equal(left.x,header.x);
    assert.equal(left.y,header.y+header.height+20);
    assert(Math.abs(390-right.x-right.width-left.x)<.05);
    assert(await grid.evaluate(el=>el.clientWidth===el.offsetWidth && el.clientWidth===el.firstElementChild.offsetWidth));
    await checkCorners({12:'#sizes button',9:'.contextStack i'});
    await view('context-first');
    const entries=(top,area)=>area.evaluate((el,top)=>{
      if(top!==null){
        el.scrollTop=top;
        el.dispatchEvent(new Event('scroll'));
      }
      return el.getAnimations({subtree:true}).map(a=>a.id);
    },top);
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
        const edge=y<viewport.top ? rect.bottom-4 : y+4;
        if(document.elementFromPoint(rect.x+rect.width/2,edge)?.closest('button')!==card)
          throw Error('滚动时上下文卡片的点击位置偏移');
        return [Math.round(100*Number(getComputedStyle(card).opacity))];
      });
    },top);
    const fullyShown=n=>Array(n).fill(100);
    assert.deepEqual(await contextRows(null),fullyShown(6));
    assert.deepEqual(await contextRows(20),[...fullyShown(6),86,86]);
    assert.deepEqual(await contextRows(40),fullyShown(8));
    assert.deepEqual(await contextRows(120),fullyShown(5));
    assert.deepEqual(await contextRows(100),[86,86,86,...fullyShown(5)]);
    assert.deepEqual(await contextRows(0),fullyShown(6));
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
    await checkCards();
    await view('context-two');
    await page.keyboard.press('Escape');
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
    assert.equal(await page.getAttribute('#tokenSum','title'),'1,080,045 Token');
    await page.getByRole('button',{name:'今日'}).click();
    assert(await page.isHidden('#speedMark'));
    await checkSpeedMark('');
    assert.equal(await page.textContent('#usageSpeed'),'30.0');
    records.at(-1).estimated=true;
    await updateUsage(totals());
    await checkSpeedMark('≈');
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
      return document.querySelector('#tokenSum').title;
    },{longName,single});
    assert.equal(beforeLoad,'0 Token');
    assert.equal(await arcs.count(),1);
    assert.equal(await arcs.first().getAttribute('stroke-dasharray'),'none');
    assert.equal(await rowCalls.first().textContent(),'1,234,567');
    assert.equal(await page.textContent('#tokenSum'),'123.46');
    assert.equal(await page.textContent('#tokenUnit'),'B Token');
    assert(Math.abs(parseFloat(await page.locator('.usageUnit').first().evaluate(el=>getComputedStyle(el).marginLeft))-16/3)<.01);
    assert.equal(await page.getAttribute('#tokenSum','title'),'123,456,789,012 Token');
    assert.equal(await usageRows.locator('.usageRow').last().getAttribute('title'),longName);
    await checkShort('.usageRow[title] .usageName',longName,'13px');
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
      [999994999999,'999.99 B'],[999995000000,'1.00 T'],[123456789123456,'123.46 T'],[1500000000000000,'1,500.00 T'],
      [99_999_994_000_000_000,'99,999.99 T'],[99_999_995_000_000_000,'1.00E5 T'],[1e18,'1.00E6 T']]) {
      const extreme=report([{...record,values:{...record.values,calls:123456789,reported:123456789,input}}],0,now);
      await updateUsage({periods:[extreme]});
      assert.equal(await rowTotals.first().textContent(),result);
      assert.equal(await page.textContent('#inputSum'),result);
      assert.equal(await page.textContent('#tokenSum'),result.split(' ')[0]);
      assert.equal(await page.textContent('#tokenUnit'),result.split(' ')[1]+' Token');
      assert.equal(await page.getAttribute('#tokenSum','title'),input.toLocaleString('zh-CN')+' Token');
      assert.deepEqual(await page.evaluate(()=>['#tokenSum','#inputSum','#usageSpeed','#usageRows .usageRow span:nth-child(2)',
        '#usageRows .usageRow span:last-child'].map(s=>getComputedStyle(document.querySelector(s)).fontSize)),
        ['29px','14px','13px','13px','13px']);
      assert.equal(await rowCalls.first().textContent(),'1.23亿');
      assert.equal(await rowCalls.first().getAttribute('title'),'123,456,789 次调用');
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
    await checkTracking('#pickerTitle,#search,.entry .details .title,.entry .description');
    await checkEditor('#search');
    await checkCorners({12:'.entry',7:'.cube'});
    assert.deepEqual(await page.locator('.entry.current .details > span').allTextContents(),
      ['Qwen4 35B-A3B','OLLAMA · NVFP4 · DFLASH2','文本 · 视觉 · 工具 · 思考']);
    assert.deepEqual(await page.locator('.entry .capabilities').allTextContents(),['文本 · 视觉 · 工具 · 思考','能力未标明','能力未标明']);
    assert(!/\d\s*G[I]?B/i.test(await page.textContent('#items')));
    assert(await page.locator('.entry').evaluateAll(rows=>rows.every(el=>el.getBoundingClientRect().height===74)));
    await view('picker');
    await page.click('#footer .refresh');
    assert.deepEqual(await refreshMotion('#footer .refresh'),spin);
    await page.waitForFunction(()=>!document.querySelector('#footer .refresh').disabled);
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
    await page.evaluate(()=>window.setState({scanning:false}));
    assert(await page.isEnabled('.connectLocal'));
    assert.equal(await page.textContent('.entry .title'),'接入本机');
    await page.keyboard.press('Enter');
    assert(await page.isDisabled('.connectLocal'));
    await page.evaluate(()=>{window.connected=false; window.finishService();});
    assert.equal(await page.textContent('.connectLocal .title'),'接入本机');
    assert.match(await page.textContent('#notice'),/未找到模型/);
    assert(await page.isVisible('#picker'));
    await page.click('.connectLocal');
    await page.evaluate(()=>{window.connected=true; window.finishService();});
    assert.equal(await page.inputValue('#search'),'');
    await page.evaluate(models=>window.setState({models}),savedModels);
    await page.fill('#search','http://127.0.0.1:8000/v1');
    await view('connect');
    for (const q of ['QWEN4 35B A3B','qwen4_35b_a3b','qwen435ba3b','qwen4:35b-a3b-dflash2-nvfp4']) {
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
    assert.equal(await page.getAttribute('#info','title'),'AMD Ryzen 7 9700X · 32 GB');
    const hardware='AMD Ryzen Threadripper PRO 7995WX';
    await page.evaluate(hardware=>window.setState({hardware}),hardware);
    assert.equal(await page.getAttribute('#info','title'),hardware+' · 32 GB');
    assert(await page.locator('#infoText').evaluate(el=>el.scrollWidth>el.clientWidth && getComputedStyle(el).textOverflow==='ellipsis'));
    assert.equal(await page.textContent('#infoMemory'),' · 32 GB');
    assert(await page.locator('#info').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.evaluate(()=>window.setState({hardware:''}));
    assert.equal(await page.textContent('#info'),'32 GB');
    await page.evaluate(()=>window.setState({hardware:'AMD Ryzen 7 9700X'}));
    await page.fill('#search','Distill-Mixed');
    await checkShort('.entry .title',full,'14px');
    assert.equal(await page.getAttribute('.entry','title'),full);
    assert.equal(await page.textContent('.entry .features'),'本机 API · 127.0.0.1:8000 · MLX · 4BIT · DFLASH2 · FLASH ATTENTION');
    assert.equal(await page.textContent('.entry .capabilities'),'文本 · 视觉 · 音频 · 视频 · 工具 · 思考 · 补全 · CUSTOM');
    assert(await page.locator('.entry .features').evaluate(el=>el.scrollWidth>el.clientWidth &&
      getComputedStyle(el).textOverflow==='ellipsis' && el.scrollHeight<=el.clientHeight));
    assert.equal((await page.locator('.entry').boundingBox()).height,74);
    await view('long-picker');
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
    await page.fill('#search','Gemma-4-Q4_K_M');
    assert.equal(await page.textContent('.entry .title'),'Gemma-4');
    await page.fill('#search','gguf');
    assert.equal(await page.locator('.entry').count(),1);
    await page.locator('#search').dispatchEvent('keydown',{key:'Enter',keyCode:229});
    assert(await page.isVisible('#picker'),'输入法确认候选词时不能切换模型');
    await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#model'),'Gemma-4');
    await page.evaluate(()=>window.notify('browse'));
    await page.click('#add');await page.click('#manage');await page.click('.folder button');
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
    assert(await page.isDisabled('#contextControl'));
    assert(await page.isVisible('#toggle .stop') && await page.isHidden('#toggle .play'));
    const actionStyle=()=>page.locator('#toggle').evaluate(el=>{
      const {backgroundImage,backgroundColor}=getComputedStyle(el);
      return {backgroundImage,backgroundColor,icon:getComputedStyle(el.querySelector('.stop')).filter};
    });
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
      assert(await page.isVisible('#runtime'));
      assert.match(await page.textContent('#runtime'),/^00:01:/);
      assert.equal(await page.evaluate(contentHeight),initialHeight);
    }
    for (const [sleeping,waking,label] of [[true,false,'休眠中'],[true,true,'正在唤醒'],[false,false,'运行中']]) {
      await page.evaluate(s=>window.setState(s),{sleeping,waking});
      assert.equal(await page.textContent('#phase'),label);
      assert.equal(await page.textContent('#toggle span'),'停止模型');
      assert(await page.isEnabled('#chatToggle') && await page.isEnabled('#toggle'));
      assert.equal(await page.isHidden('#runtime'),sleeping);
      assert.equal(await page.evaluate(contentHeight),initialHeight);
    }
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
    assert.equal(await page.getAttribute('#shareModel','title'),full);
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
    const chat=await browser.newPage({viewport:{width:390,height:300},locale:'zh-CN',deviceScaleFactor:2});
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
    await checkCorners({7:'#dismissChat'},chat);
    assert.equal(await chat.textContent('#chatTitle'),'本地对话');
    for (const height of [160,229,230,300]) {
      await chat.setViewportSize({width:390,height});
      assert(await chat.evaluate(()=>{
        const rect=id=>document.getElementById(id).getBoundingClientRect();
        const short=innerHeight<230, gap=short ? 8:14;
        return rect('chat').width===390 && rect('chat').height===innerHeight &&
          rect('dismissChat').top===(short ? 12:18) && rect('dismissChat').right===367 &&
          rect('turns').top-rect('dismissChat').bottom===gap && rect('turns').height>=50 &&
          rect('composer').top-rect('turns').bottom===gap && innerHeight-rect('composer').bottom===(short ? 12:23) &&
          rect('composer').left===23 && rect('composer').width===344 &&
          ![...document.querySelectorAll('#chat,#chat *')].some(el=>getComputedStyle(el).webkitAppRegion==='drag');
      }),'独立对话窗口应适配可用高度 '+height);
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
    assert.equal(await chat.locator('.bubble b').count(),0);
    assert.equal(await chat.locator('.bubble').count(),2);
    assert.equal(await chat.locator('.bubble.user').textContent(),draft);
    await checkTracking('.bubble',chat);
    await checkCorners({8:'.turn img',10:'.bubble'},chat);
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
    await chat.click('#clear');
    assert.equal(await chat.locator('.bubble').count(),0);
    assert.equal(await focused(),'message');
    await chat.evaluate(()=>window.setState({turns:Array.from({length:20},(_,i)=>({role:'assistant',content:'测试 '+i}))}));
    const turns=chat.locator('#turns');
    const end=await turns.evaluate(el=>el.scrollTop);
    assert.deepEqual(await entries(null,turns),[],'自动定位不播放滚动动画');
    assert((await entries(end-50,turns)).length>0,'滚动历史消息时播放入场动画');
    assert.equal(await turns.evaluate(el=>el.scrollHeight-el.clientHeight),end);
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
    await chat.close();
    await page.evaluate(()=>window.setState({borrowed:true,actualContext:8192}));
    assert.equal(await page.textContent('#actual'),'8K');
    assert.equal(await page.textContent('#toggle'),'断开连接');
    assert.deepEqual(await actionStyle(),{backgroundImage:'none',backgroundColor:'rgb(85, 86, 93)',icon:'invert(1)'});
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
