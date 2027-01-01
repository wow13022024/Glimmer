'use strict';
// Sample one quadrant and mirror it. A single mask keeps the straight edges
// seamless at fractional DPI, without softening text or rendering per frame.
function cornerMask(width,height,radius,curve) {
    const canvas=document.createElement('canvas'), scale=devicePixelRatio;
    const w=canvas.width=Math.round(width*scale), h=canvas.height=Math.round(height*scale);
    const r=Math.min(Math.round(radius*scale),w>>1,h>>1), samples=16;
    const ctx=canvas.getContext('2d'), pixels=ctx.createImageData(r,r);
    ctx.fillStyle='white';
    ctx.fillRect(0,0,w,h);
    const distance=Array.from({length:r*samples},(_,i)=>(1-(i+.5)/(r*samples))**(2**curve));
    for(let y=0;y<r;y++) for(let x=0;x<=y;x++) {
        let inside=0;
        for(let i=0;i<samples;i++) for(let j=0;j<samples;j++)
            if(distance[x*samples+i]+distance[y*samples+j]<=1) inside++;
        pixels.data[4*(y*r+x)+3]=pixels.data[4*(x*r+y)+3]=Math.round(255*inside/(samples*samples));
    }
    ctx.putImageData(pixels,0,0);
    for(const [x,y] of [[-1,1],[1,-1],[-1,-1]]) {
        ctx.setTransform(x,0,0,y,x<0?w:0,y<0?h:0);
        ctx.clearRect(0,0,r,r);
        ctx.drawImage(canvas,0,0,r,r,0,0,r,r);
    }
    return 'url("'+canvas.toDataURL()+'")';
}
let maskGeometry;
function applyCornerMasks() {
    const root=document.documentElement;
    if(!innerWidth || !innerHeight) return;
    const toggle=location.hash==='#chat' ? null:document.getElementById('toggle');
    const width=toggle?.offsetWidth,height=toggle?.offsetHeight;
    const geometry=[devicePixelRatio,innerWidth,innerHeight,width,height].join('/');
    if (geometry===maskGeometry) return;
    // Give the compositor room to sample at fractional display scales.
    const guard=Number.isInteger(devicePixelRatio*2) ? 0 : 1;
    root.style.setProperty('--guard',guard+'px');
    root.style.setProperty('--window-mask',cornerMask(innerWidth+2*guard,innerHeight+2*guard,22+2*guard,1.6));
    if(width && height) root.style.setProperty('--action-mask',cornerMask(width,height,10,1.35));
    root.classList.add('smoothEdges');
    maskGeometry=geometry;
}
// Dragging between monitors need not change a fixed window's CSS dimensions.
function watchScale() {
    applyCornerMasks();
    matchMedia('(resolution: '+devicePixelRatio+'dppx)').addEventListener('change',watchScale,{once:true});
}
watchScale();
window.addEventListener('resize',applyCornerMasks);

const api = window.glimmer;
const $ = id => document.getElementById(id);
const chatWindow = location.hash === '#chat';
let chatOpen = chatWindow;
const labels = {off:'已停止', loading:'加载中', ready:'运行中', stopping:'正在停止'};
const displayPhase = phase => phase === 'starting' ? 'loading' : phase;
const selectable = () => !state.generating && ['off','ready'].includes(state.phase);
const contextLabel = k => k%1024===0 ? k/1024+'M' : Number.isInteger(k) ? k+'K' : String(k*1024);
let state = {phase:'off', models:[], folders:[], turns:[], endpoint:'http://127.0.0.1:11434'};
let folders = false, feedback, revision = 0;

// Pointer and Space activate on release. Cancel a held press if its action or target changed.
function guardPress(...ids) {
  let pointer,space;
  for (const id of ids) {
    const button=$(id);
    button.addEventListener('pointerdown',()=>{pointer=button.disabled ? null : button;});
    button.addEventListener('click',e=>{
      if (e.detail && pointer!==button) e.stopImmediatePropagation();
    });
    button.addEventListener('keydown',e=>{if (e.key===' ' && !e.repeat) space=button;});
    button.addEventListener('keyup',e=>{if (e.key===' ' && space!==button) e.preventDefault();});
  }
  return ()=>{pointer=space=null;};
}
const cancelTogglePress=guardPress('toggle');
const cancelContextPress=guardPress('contextControl','actual');
const cancelChatPress=guardPress('clear','confirmClear','send','attach','addImage');
const cancelSharePress=guardPress('shareToggle','shareReset','shareLocalURL','shareURL','shareModel','shareKeyMask');

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}
// The first space after a word compensates for its final letter as well.
// Native editors have a single word-spacing value. Keep the run's total
// advance without rewriting the user's text, selection or composition.
function trackInput(field) {
  let spaces=0,gaps=0;
  const text=field.value;
  for (let i=text.indexOf(' ');i!==-1;i=text.indexOf(' ',i+1)) {
    spaces++;
    if (i && /\S/.test(text[i-1])) gaps++;
  }
  field.style.wordSpacing=spaces===gaps ? '' : 'calc(-'+(1+gaps/spaces)+' * var(--tracking))';
  if (chatWindow && field===$('message')) syncDraft();
}
function setInput(field,text) {
  field.value=text;
  trackInput(field);
}
function setAttr(el,name,value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name,value);
}
function node(name, css, text) {
  const el = document.createElement(name);
  el.className = css;
  if (text !== undefined) el.textContent = text;
  return el;
}
function lucide(symbol) {
  const image=node('img','');
  image.alt='';
  image.draggable=false;
  image.src='Lucide/'+symbol+'.svg';
  return image;
}
function icon(id, css) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  if (css) svg.classList.add(css);
  svg.append(document.createElementNS(svg.namespaceURI,'use'));
  use(svg,id);
  return svg;
}
function use(el,id) {
  const child = el.querySelector('use');
  if (child.getAttribute('href') !== '#i-'+id) child.setAttribute('href','#i-'+id);
}
const notice = $('notice');
const memoryWarning='系统可用内存不足 请先释放内存';
let noticeTimer, noticeUntil, remaining, noticeSource, memoryWarned=false;
function checkMemoryWarning() {
  if (state.memoryPressure==='normal') memoryWarned=false;
  if (state.memoryPressure!=='low' || state.phase==='off' || state.phase==='stopping' || (state.sleeping && !state.waking)) {
    if (noticeSource===memoryWarning) dismissNotice();
    return;
  }
  if (memoryWarned || document.hidden || !notice.hidden || $('updateDialog').open) return;
  memoryWarned=true;
  showNotice(memoryWarning);
}
function dismissNotice() {
  clearTimeout(noticeTimer);
  noticeSource = '';
  if (!notice.hidden) notice.hidden = true;
  if (!memoryWarned && state.memoryPressure==='low') queueMicrotask(checkMemoryWarning);
}
function resumeNotice() {
  clearTimeout(noticeTimer);
  noticeUntil = null;
  if (notice.hidden || notice.matches(':hover')) return;
  noticeUntil = performance.now()+remaining;
  noticeTimer = setTimeout(dismissNotice,remaining);
}
function showNotice(text) {
  noticeSource = text;
  // Keep identifiers such as llama.cpp and 127.0.0.1:11434 intact.
  setText(notice,text.replace(/[，。！？：；、…,!?;]|[.:](?![a-z0-9])/gi,' ').replace(/\s+/g,' ').trim());
  if (notice.hidden) notice.hidden = false;
  remaining = 4000;
  resumeNotice();
}
notice.onpointerenter = () => {
  clearTimeout(noticeTimer);
  if (noticeUntil) remaining = Math.max(0,noticeUntil-performance.now());
};
notice.onpointerleave = resumeNotice;
notice.onclick = dismissNotice;
function failure() {
  showNotice('操作未完成，请重试。');
}
async function invoke(name,arg) {
  const current = revision;
  try {
    const target=chatWindow ? {
      modelId:state.selected?.id,conversationId:state.selected?.conversationId,replyId:state.replyId
    } : undefined;
    const result = await api.invoke(name,arg,target);
    // Notifications delivered while a call is pending supersede its return value.
    if (current === revision && result?.phase) update(result);
    return result;
  } catch (error) { failure(error); }
}
function command(name,arg) {
  return api.window(name,arg).catch(failure);
}
const copied = '已复制';
function clearFeedback(animate = false) {
  if (!feedback) return;
  const {button,text,timer} = feedback;
  clearTimeout(timer);
  feedback = null;
  if (button.matches('.shareReset')) setText(button,text);
  else if (animate) {
    button.firstElementChild.textContent = text;
    button.lastElementChild.textContent = '';
  } else copyLabel(button,text);
}
function showFeedback(button) {
  if (button === feedback?.button) clearTimeout(feedback.timer);
  else {
    clearFeedback(true);
    feedback = {button,text:button.textContent};
    if (button.matches('.shareReset')) setText(button,'已重置');
    else {
      button.firstElementChild.textContent = '';
      button.lastElementChild.textContent = copied;
    }
  }
  feedback.timer = setTimeout(()=>clearFeedback(true),1500);
}
function copyLabel(button,text) {
  if (button === feedback?.button) {
    if (text === feedback.text) return;
    clearTimeout(feedback.timer);
    feedback = null;
  }
  if (button.firstElementChild?.textContent === text) return;
  // Keep both layers in the same grid cell, but expose only the active text.
  const original = node('span','',text), note = node('span','');
  original.dataset.label = text;
  note.dataset.label = copied;
  button.replaceChildren(original,note);
}
for (const button of document.querySelectorAll('#copy, [data-copy]')) {
  if (button.dataset.copy) button.title=button.getAttribute('aria-label');
  button.onclick = async () => {
    const field = button.dataset.copy;
    const original = button.firstElementChild;
    if (!original || button.disabled) return;
    const one = Boolean(state.unifiedAccess);
    if (field && one !== displayedShareMode) return;
    const action = one ? 'oneShareCopy' : 'shareCopy';
    const ok = await (field ? command(action,field) : command('copy',state.endpoint));
    if (button.disabled || button.firstElementChild !== original || button.closest('[hidden]') || (field && one!==state.unifiedAccess)) return;
    if (!ok) {
      const keyError=field==='key' && (one ? state.oneShareKeyError : state.shareKeyError);
      showNotice(keyError || '复制失败 请重试');
      if (field) refreshShareInfo();
      return;
    }
    showFeedback(button);
  };
}
const drafts = new Map();
const attachments=new Map();
const imageModel=()=>!!state.selected?.imageMode;
const videoModel=()=>state.selected?.imageMode==='video';
const canChat=()=>state.phase==='ready' || (state.phase==='off' && state.imageHistory===true);
const imageLimit=()=>state.selected?.imageLimit ?? 1;
let readingImages=false;
function showAttachment() {
  const sources=state.generating ? null : attachments.get(conversationId(state.selected));
  const count=sources?.length ?? 0;
  const hint=state.phase!=='ready' ? '模型就绪后可输入' :
    videoModel() ? (count?'输入画面变化要求':'输入视频描述') :
    !imageModel() ? '输入消息' : count ? '输入修改要求' :
    state.selected.imageMode==='edit' ? '请先添加参考图' : '输入提示词';
  setAttr($('message'),'placeholder',hint);
  const unavailable=state.generating || state.phase!=='ready';
  const disabled=readingImages || unavailable;
  setAttr($('composer'),'aria-busy',String(readingImages && !unavailable));
  $('attach').toggleAttribute('hidden',!imageModel());
  $('attach').toggleAttribute('disabled',disabled);
  setAttr($('attach'),'title',count>1 ? '已添加 '+count+' 张 点击移除最后一张' : count ? '移除参考图片':'添加参考图片');
  setAttr($('attach'),'aria-label',$('attach').title);
  $('attach').querySelector('svg').toggleAttribute('hidden',!!count);
  $('sourceImage').toggleAttribute('hidden',!count);
  if (!count) $('sourceImage').removeAttribute('src');
  else setAttr($('sourceImage'),'src',sources.at(-1));
  $('sourceCount').toggleAttribute('hidden',count<2);
  setText($('sourceCount'),count>1 ? String(count) : '');
  $('addImage').toggleAttribute('hidden',!count || count>=imageLimit());
  $('addImage').toggleAttribute('disabled',disabled);
  syncDraft();
}
function canAddImages(count) {
  const limit=imageLimit();
  if (count<=limit) return true;
  showNotice(limit===1 ? '当前模型仅支持一张参考图':'当前模型最多支持 '+limit+' 张参考图');
  return false;
}
function imageBytes(src) {
  return (src.length-src.indexOf(',')-1)*3/4-(src.endsWith('==') ? 2 : src.endsWith('=') ? 1 : 0);
}
function validImageBytes(sources,extra=0) {
  if (sources.reduce((n,src)=>n+imageBytes(src),extra)<=64*1024**2) return true;
  showNotice('参考图片总大小不能超过 64 MiB');
  return false;
}
async function attach(files) {
  if (!files.length || !imageModel() || state.generating || readingImages || sending || clearing || state.phase!=='ready') return;
  const id=conversationId(state.selected),reply=state.replyId;
  const sources=[...(attachments.get(id) || [])];
  if (!canAddImages(sources.length+files.length) || !validImageBytes(sources,files.reduce((n,f)=>n+f.size,0))) return;
  const stale=()=>conversationId(state.selected)!==id || state.generating || state.phase!=='ready' || reply!==state.replyId || clearing;
  readingImages=true;
  showAttachment();
  try {
    // Decode one at a time; reject the entire selection rather than silently dropping files.
    for (const file of files) {
      if (!['image/png','image/jpeg'].includes(file.type) || file.size>10*1024**2) throw Error();
      const src=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result);
        reader.onerror=reject;
        reader.readAsDataURL(file);
      });
      const image=new Image();
      image.src=src;
      await image.decode();
      if (stale()) return;
      if (image.naturalWidth>4096 || image.naturalHeight>4096) throw Error();
      sources.push(src);
    }
    attachments.set(id,sources);
    focusMessage();
  } catch {
    if (!stale()) showNotice('请选择 10 MiB 以内且边长不超过 4096 的 PNG 或 JPG');
  } finally {
    readingImages=false;
    showAttachment();
  }
}
// A file chooser can outlive the model that opened it.
let pickerTarget;
$('imageFile').onclick=()=>{pickerTarget={id:conversationId(state.selected),reply:state.replyId};};
$('imageFile').oncancel=()=>{pickerTarget=null;};
$('imageFile').onchange=e=>{
  if (!pickerTarget || (pickerTarget.id===conversationId(state.selected) && pickerTarget.reply===state.replyId))
    attach([...e.target.files]);
  pickerTarget=null;
  e.target.value='';
};
$('addImage').onclick=()=>$('imageFile').click();
$('attach').onclick=()=>{
  const id=conversationId(state.selected),sources=attachments.get(id);
  if (!sources) return $('imageFile').click();
  if (sources.length>1) attachments.set(id,sources.slice(0,-1));
  else attachments.delete(id);
  showAttachment();
  focusMessage();
};
$('chat').onpaste=e=>{
  if (imageModel() && e.clipboardData.files.length) {e.preventDefault();attach([...e.clipboardData.files]);}
};
$('chat').ondragover=e=>{if (imageModel()) e.preventDefault();};
$('chat').ondrop=e=>{e.preventDefault();attach([...e.dataTransfer.files]);};

let previewID,previewRequest=0;
function closePreview() {
  previewRequest++;
  if (!previewID) return;
  // Drop any delayed visibility changes caused by hiding the chat behind the player.
  thumbnails.takeRecords();
  previewID=null;
  $('preview').hidden=true;
  $('previewImage').removeAttribute('src');
  const player=$('previewVideo');
  if (player.hasAttribute('src')) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  $('chat').hidden=!chatOpen;
  if (chatOpen) focusMessage();
}
async function previewImage(id) {
  if (!id) return;
  const request=++previewRequest;
  const src=await invoke('readImage',id);
  if (request!==previewRequest || !chatOpen || !inHistory(id)) return;
  const video=state.turns.some(turn=>turn.imageID===id && turn.video);
  if (typeof src!=='string' || !src.startsWith(video?'data:video/mp4;base64,':'data:image/'))
    return showNotice(video?'无法读取视频':'无法读取图片');
  previewID=id;
  $('previewImage').hidden=video;
  $('previewVideo').hidden=!video;
  $('editImage').hidden=video;
  setAttr($('preview'),'aria-label',video?'视频预览':'图片预览');
  setText($('saveImage'),video?'保存视频':'保存图片');
  $(video?'previewVideo':'previewImage').src=src;
  $('chat').hidden=true;
  $('preview').hidden=false;
  $('closeImage').focus();
}
function inHistory(id) {
  return state.turns.some(turn=>turn.imageID===id || turn.imageIDs?.includes(id));
}
$('closeImage').onclick=closePreview;
$('editImage').onclick=()=>{
  if (!previewID || $('editImage').hidden || !imageModel() || state.phase!=='ready' || state.generating || readingImages) return;
  const id=conversationId(state.selected),sources=attachments.get(id) || [];
  if (!canAddImages(sources.length+1) || !validImageBytes(sources,imageBytes($('previewImage').src))) return;
  attachments.set(id,[...sources,$('previewImage').src]);
  showAttachment();
  closePreview();
};
$('saveImage').onclick=async()=>{
  const id=previewID;
  const ok=await invoke('saveImage',id);
  if (id===previewID && typeof ok==='boolean') showNotice(($('previewVideo').hidden?'图片':'视频')+(ok?'已保存':'保存失败 请检查目录权限'));
};
const nearbyThumbnails=new WeakSet(), pendingThumbnails=new WeakSet();
function releaseThumbnail(image) {
  nearbyThumbnails.delete(image);
  if (!image.hasAttribute('src')) return;
  image.style.opacity='0';
  image.removeAttribute('src');
}
async function loadThumbnail(image) {
  nearbyThumbnails.add(image);
  if (image.hasAttribute('src') || pendingThumbnails.has(image)) return;
  pendingThumbnails.add(image);
  const reply=state.replyId;
  const src=await invoke('thumbnail',image.dataset.id);
  pendingThumbnails.delete(image);
  if (!image.isConnected || !nearbyThumbnails.has(image)) return;
  if (typeof src==='string' && src) image.src=src;
  else if (reply!==state.replyId) loadThumbnail(image);
}
const thumbnails=new IntersectionObserver(entries=>{
  // Opening a full-size preview temporarily hides the entire scroll area.
  if (!chatOpen || previewID) return;
  for (const {target,isIntersecting} of entries) {
    if (!target.isConnected) continue;
    if (isIntersecting) loadThumbnail(target);
    else releaseThumbnail(target);
  }
},{root:$('turns'),rootMargin:'180px 0px'});
function imageBubble(bubble,turn) {
  const ids=turn.imageIDs || [turn.imageID];
  bubble.classList.add('imageBubble');
  if (turn.video) {
    // Defer MP4 transfer until opened. A long history must not load every clip into the renderer.
    const button=node('button','videoResult','预览视频');
    button.title='播放视频';
    const play=new Image();
    play.src='Lucide/play.svg';
    play.alt='';
    button.prepend(play);
    button.onclick=()=>previewImage(turn.imageID);
    bubble.append(button);
    return;
  }
  bubble.classList.toggle('imageGrid',ids.length>1);
  for (const [index,id] of ids.slice(0,9).entries()) {
    const button=node('button','imageResult');
    if (!turn.imageIDs) button.title='预览图片';
    button.onclick=()=>previewImage(id);
    const image=new Image();
    image.draggable=false;
    image.alt=turn.imageIDs ? '预览参考图 '+(index+1)+' / '+ids.length:'预览生成图片';
    image.dataset.id=id;
    image.style.opacity='0';
    image.onload=()=>{
      if (!image.naturalWidth) return;
      // Single reference images use their natural width. Keep it while unloaded.
      if (turn.imageIDs && ids.length===1) image.style.aspectRatio=image.naturalWidth+'/'+image.naturalHeight;
      image.style.opacity='';
    };
    image.onerror=()=>image.removeAttribute('src');
    button.append(image);
    thumbnails.observe(image);
    if (index===8 && ids.length>9) button.classList.add('moreImages');
    bubble.append(button);
  }
}

// A verified Ollama digest can identify the same conversation through a service or a disk scan.
const conversationId=selected=>selected?.conversationId ?? selected?.id;
const transcript=chatWindow ? createChatTranscript({
  viewport:$('turns'),log:$('messages'),node,imageBubble,thumbnails,trackScrollEntries
}) : null;
let hasDraft = false, mediaDraft=null;
function syncDraft() {
  const typing=$('message').value.length>0;
  const id=conversationId(state.selected), current=typing || attachments.has(id);
  const empty=!state.turns.length && !state.imageHistory && !current;
  $('clear').toggleAttribute('disabled',state.generating || empty);
  if (imageModel()) {
    setAttr($('clear'),'aria-haspopup','dialog');
    setAttr($('clear'),'aria-controls','clearDialog');
  } else {
    $('clear').removeAttribute('aria-haspopup');
    $('clear').removeAttribute('aria-controls');
  }
  // The updater needs to know about all drafts, but only this conversation can reopen offline.
  const media=imageModel() && current ? id : null;
  if (media!==mediaDraft) {
    mediaDraft=media;
    command('mediaDraft',media);
  }
  const next = typing || drafts.size>0 || attachments.size>0;
  if (next===hasDraft) return;
  hasDraft=next;
  command('chatDraft',next);
}
function updateChat(old) {
  const previous=conversationId(old.selected), current=conversationId(state.selected);
  if (previous!==current || old.selected?.id!==state.selected?.id || old.replyId!==state.replyId ||
      old.generating!==state.generating || old.phase!==state.phase || old.selected?.imageMode!==state.selected?.imageMode) {
    cancelChatPress();
    cancelChatClear();
  }
  if (previous!==current) {
    const field=$('message');
    if (previous && field.value) drafts.set(previous,field.value);
    const draft=drafts.get(current) ?? '';
    drafts.delete(current);
    setInput(field,draft);
    closePreview();
    transcript.clear();
    dismissNotice();
  } else if (previewID && !inHistory(previewID)) closePreview();
  renderChat();
  if (old.phase!=='ready' && state.phase==='ready') focusMessage();
  if (chatOpen && (old.generating || sending) && !state.generating && state.error && state.error!==old.error) showNotice(state.error);
}
function renderChat() {
  if (!chatOpen) return;
  showAttachment();
  transcript.render(state.turns);
  $('editImage').toggleAttribute('disabled',state.phase!=='ready' || state.generating);
  $('message').toggleAttribute('disabled',state.phase !== 'ready');
  $('send').toggleAttribute('disabled',state.phase !== 'ready');
  setAttr($('send'),'aria-label',state.generating ? '停止生成' : '发送');
  use($('send'),state.generating ? 'stop' : 'send');
}
let runtimeTimer, runtimeStart;
function tickRuntime() {
  const elapsed = Math.max(0,Date.now()-runtimeStart);
  const seconds = Math.floor(elapsed/1000);
  const parts = [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60];
  setText($('runtime'),parts.map(n=>String(n).padStart(2,'0')).join(':'));
  runtimeTimer=setTimeout(tickRuntime,1000-elapsed%1000);
}
function syncHomeActivity() {
  const paused=document.hidden || $('main').inert || !$('shortcuts').hidden;
  $('main').classList.toggle('paused',paused);
  clearTimeout(runtimeTimer);
  if (!paused && runtimeStart) tickRuntime();
}
function showRuntime(start) {
  if (start === runtimeStart) return;
  runtimeStart = start;
  const el = $('runtime');
  el.hidden = !start;
  if (!start) setText(el,'');
  syncHomeActivity();
}
let stopTimer, retryTimer;
function renderActivity() {
  const status=$('status');
  const active=state.phase==='ready' && !state.sleeping && !state.waking &&
    Boolean(state.generating || state.apiGenerating);
  if (status.hasAttribute('data-active')===active) return;
  // Hand the current brightness back to the next state, even halfway through a pulse.
  const opacity=getComputedStyle(status,'::before').opacity;
  status.toggleAttribute('data-active',active);
  if (Number(opacity)<1) status.animate([{opacity,offset:0}],{
    pseudoElement:'::before',duration:300,easing:'ease-in-out'
  });
}
function renderPhase(retry = false) {
  renderActivity();
  const phase = displayPhase(state.phase);
  const toggle = $('toggle');
  const pending = phase === 'loading' && (retry || retryTimer != null);
  toggle.toggleAttribute('disabled',pending || !state.selected || phase === 'stopping' || (phase === 'off' && state.generating));
  setAttr(toggle,'aria-busy',String(phase === 'loading' || phase === 'stopping'));
  setAttr(toggle,'title',phase === 'loading' && !pending ? '取消加载' : '');
  // A repeated preflight failure can finish before the loading label is readable.
  if (pending) {
    retryTimer ??= setTimeout(()=>{
      retryTimer = null;
      renderPhase();
    },300);
    return;
  }
  clearTimeout(retryTimer);
  retryTimer = null;
  // Keep the last painted action during a quick stop. The underlying action is already disabled.
  if (phase === 'stopping' && document.body.dataset.phase !== 'stopping') {
    stopTimer ??= setTimeout(()=>paintPhase('stopping'),300);
    return;
  }
  clearTimeout(stopTimer);
  stopTimer = null;
  paintPhase(phase);
}
function paintPhase(phase) {
  if (document.body.dataset.phase !== phase) document.body.dataset.phase = phase;
  $('toggle').toggleAttribute('data-borrowed',Boolean(state.borrowed));
  const rest=phase==='ready' && (state.waking?'正在唤醒':state.sleeping?'休眠中':'');
  $('status').toggleAttribute('data-rest',!!rest);
  setText($('phase'),rest || labels[phase]);
  const label = phase === 'off' ? '启动模型' : phase === 'ready' ?
    (state.borrowed ? '断开连接' : '停止模型') : labels[phase];
  setText($('toggle').querySelector('span'),label);
  showRuntime(phase !== 'off' && !state.borrowed && !rest ? state.readySince : null);
}
// Measure in the rendered font without changing the layout while trying candidates.
const titleMeasure=document.createElement('canvas').getContext('2d');
const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'});
function fitName(el,name,available=el.clientWidth) {
  if (!available || !name) return name;
  const style=getComputedStyle(el);
  titleMeasure.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily;
  titleMeasure.letterSpacing=style.letterSpacing;
  titleMeasure.wordSpacing=style.wordSpacing;
  const width=text=>titleMeasure.measureText(text).width;
  const icon=el.querySelector('img');
  const room=available-(icon ? icon.offsetWidth+parseFloat(getComputedStyle(icon).marginRight):0);
  if (width(name)<=room) return name;

  // Prefer whole components on both sides, keeping decimal versions intact.
  const breaks=[...name.matchAll(/(?:[\s_/:·–—-]|(?<!\d)\.|\.(?!\d))+/gu)];
  let best='',score=0;
  for (let i=0,j=1;i<breaks.length-1;i++) {
    const head=name.slice(0,breaks[i].index);
    if (!head) continue;
    if (width(head+'…')>=room) break;
    for (j=Math.max(i+1,j);j<breaks.length;j++) {
      const tail=name.slice(breaks[j].index+breaks[j][0].length);
      if (!tail) break;
      const candidate=head+'…'+tail, used=width(candidate);
      if (used>room) continue;
      const merit=used-.25*Math.abs(width(head)-width(tail));
      if (merit>score) {best=candidate;score=merit;}
      break;
    }
  }
  if (best && width(best)>=room/2) return best;
  // For long undivided names, cut at grapheme boundaries and keep both ends.
  const chars=Array.from(graphemes.segment(name),part=>part.segment);
  let left='',right='';
  while (chars.length) {
    const takeLeft=width(left)<=width(right);
    const nextLeft=takeLeft ? left+chars.shift():left;
    const nextRight=takeLeft ? right:chars.pop()+right;
    if (width(nextLeft+'…'+nextRight)>room) break;
    left=nextLeft;
    right=nextRight;
  }
  return left.replace(/[\s_/:·–—.-]+$/u,'')+'…'+right.replace(/^[\s_/:·–—.-]+/u,'');
}
function fitPanelNames(labels=document.querySelectorAll('#items .details .title, #usageRows .usageName[aria-label]')) {
  const shown=Array.from(labels,el=>fitName(el,el.getAttribute('aria-label')));
  labels.forEach((el,i)=>{if (el.lastChild.data!==shown[i]) el.lastChild.data=shown[i];});
}
function fitBadges() {
  const row = $('badges');
  if (!row.dataset.content) return;
  const labels = modelDisplay.featureLabels(JSON.parse(row.dataset.content));
  const chips = labels.slice(0,3).map(full=>{
    const caption=modelDisplay.compactBadge(full);
    const chip=node('span','',caption);
    if (caption!==full) chip.setAttribute('aria-label',full);
    return chip;
  });
  row.replaceChildren(...chips);
  const right = row.getBoundingClientRect().right;
  if (chips.length && (labels.length > 3 || chips.at(-1).getBoundingClientRect().right > right)) {
    const mark = node('span','badgeMark','···');
    mark.setAttribute('aria-label','已省略部分特性');
    row.append(mark);
    const limit = right - mark.getBoundingClientRect().width - parseFloat(getComputedStyle(row).columnGap);
    for (const chip of chips) {
      if (chip.getBoundingClientRect().right > limit) chip.remove();
    }
  }
  // The title stays the same when a technical label overflows into the picker.
  const name=state.selected ? modelDisplay.displayTitle(state.selected):'选择本机模型';
  setAttr($('model'),'aria-label',name);
  setText($('model'),fitName($('model'),name));
}
let restoringCatalog=false;
function update(next) {
  const old = state;
  if (chatWindow) {
    state=next;
    return updateChat(old);
  }
  if (next.stateRevision<=old.stateRevision) return;
  const sameCatalog=next.catalogRevision!==undefined && old.catalogRevision===next.catalogRevision;
  if (!sameCatalog && !next.models) {
    // A reload or an out-of-order acknowledgment can precede the full notification.
    if (!restoringCatalog) {
      restoringCatalog=true;
      api.invoke('state').then(full=>{if(full?.models)update(full);}).catch(failure)
        .finally(()=>{restoringCatalog=false;});
    }
    return;
  }
  state = sameCatalog ? {...next,models:old.models}:next;
  const listChanged=!sameCatalog && modelDisplay.update(state.models);
  setAttr($('close'),'aria-label',state.hideTrayIcon ? '关闭窗口并最小化到任务栏' : '关闭窗口');
  const {phase, selected, borrowed, actualContext, context} = state;
  const off = phase === 'off';
  const ready = phase === 'ready';
  const changed = old.selected?.id !== selected?.id;
  const mediaChanged=old.selected?.imageMode!==selected?.imageMode;
  if (changed || displayPhase(old.phase)!==displayPhase(phase) || !!old.borrowed!==!!borrowed)
    cancelTogglePress();
  if (changed || old.unifiedAccess!==state.unifiedAccess || old.shareEnabled!==state.shareEnabled ||
      old.oneShareEnabled!==state.oneShareEnabled) cancelSharePress();
  renderPhase(!changed && old.phase === 'off' && !!old.error);
  $('model').toggleAttribute('disabled',!selectable());
  const badges = selected?.badges || ['点击刷新查找本机模型'];
  if (changed || old.selected?.name !== selected?.name || old.selected?.modelName !== selected?.modelName ||
      old.selected?.backend !== selected?.backend || old.selected?.format !== selected?.format ||
      JSON.stringify(badges) !== $('badges').dataset.content) {
    $('badges').dataset.content = JSON.stringify(badges);
    fitBadges();
  }
  const canRefresh=off || (ready && !state.waking);
  for (const button of document.querySelectorAll('.refresh')) {
    setAttr(button,'title',canRefresh ? '刷新本机模型':'模型状态切换中 请稍后刷新');
    button.toggleAttribute('disabled',!canRefresh || !!state.scanning);
    button.toggleAttribute('data-searching',!!state.scanning && !selected);
    setAttr(button,'aria-busy',String(!!state.scanning));
  }
  const engineContext=state.controlled || ['本机 API','OpenVINO'].includes(selected?.backend);
  $('contextControl').toggleAttribute('hidden',Boolean(engineContext || borrowed || (actualContext && actualContext !== context*1024)));
  const allowContext=selected && selectable() && !state.waking && (!imageModel() || !$('contextControl').hidden);
  const contextText=!selected ? '—':imageModel()?state.imageSettings.size.replace('x',' × '):contextLabel(context);
  $('contextControl').classList.toggle('imageSize',imageModel());
  if (changed || mediaChanged || !allowContext) cancelContextPress();
  $('contextControl').toggleAttribute('disabled',!allowContext || $('contextControl').hidden);
  $('actual').toggleAttribute('disabled',!allowContext || !$('contextControl').hidden);
  const parameterValue=(imageModel() ? '尺寸 ':'上下文 ')+contextText+
    (videoModel() ? '，时长 '+state.imageSettings.seconds+' 秒':'');
  setAttr($('contextControl'),'aria-label',selected ? '选择模型参数，'+parameterValue:'尚未选择模型');
  setContextValue($('contextText'),contextText);
  $('actual').toggleAttribute('hidden',!$('contextControl').hidden);
  $('actual').classList.toggle('engineManaged',Boolean(engineContext && !actualContext));
  setContextValue($('actual'),actualContext ? contextLabel(actualContext/1024) :
    !engineContext ? '已有服务' : selected?.maxContext ? '引擎管理 · 最高 '+contextLabel(selected.maxContext/1024) : '引擎管理');
  setAttr($('actual'),'aria-label','选择模型参数，'+$('actual').textContent);
  if (!$('contextPicker').hidden) {
    if (!allowContext || changed) closeContext();
    else if (mediaChanged || old.selected?.maxContext !== selected?.maxContext || old.context !== context ||
      old.phase!==phase || old.actualContext!==actualContext || old.controlled!==state.controlled || old.borrowed!==borrowed ||
      Number.isInteger(old.imageSettings?.steps)!==Number.isInteger(state.imageSettings?.steps) ||
      (videoModel() && JSON.stringify(old.selected?.videoSizes)!==JSON.stringify(selected.videoSizes))) openContext();
    else if (!imageModel() && (old.reasoningEffort!==state.reasoningEffort ||
        JSON.stringify(old.reasoningLevels)!==JSON.stringify(state.reasoningLevels))) renderEffort();
  }
  copyLabel($('copy'),state.endpoint.replace(/^http:\/\//,''));
  if (state.unifiedAccess && state.oneShareError && state.oneShareError !== old.oneShareError) showNotice(state.oneShareError);
  else if (!state.unifiedAccess && state.shareError && state.shareError !== old.shareError) showNotice(state.shareError);
  else if (state.error && state.error !== old.error && !(chatOpen && old.generating)) showNotice(state.error);
  else if (changed || (ready && old.phase!==phase && noticeSource!==memoryWarning) ||
           (old.shareError && !state.shareError && noticeSource===old.shareError) ||
           (old.oneShareError && !state.oneShareError && noticeSource===old.oneShareError)) dismissNotice();
  checkMemoryWarning();
  $('chatToggle').toggleAttribute('disabled',!canChat() && !chatOpen);
  const usageChanged=changed || mediaChanged || old.selected?.usageID!==selected?.usageID || old.selected?.modelName!==selected?.modelName;
  if (usageChanged) invalidateUsage();
  if (usageVisible()) {
    if (usageChanged || modelDisplay.modelIcon(old.selected)!==modelDisplay.modelIcon(selected)) renderUsage();
    if (usageChanged || old.scanning && !state.scanning) loadUsage();
  }
  // A named model may change while the previous model's copy buttons are still visible.
  if (changed && !state.unifiedAccess) displayedShareMode=undefined;
  if (!$('sharePanel').hidden) renderShare();
  if (!$('settingsPanel').hidden) renderSettings();
  if (changed || ['phase','endpoint','unifiedAccess','unifiedPort','shareURL','oneShareURL','shareModel','shareError','oneShareError']
      .some(key=>state[key]!==old[key])) refreshShareInfo();
  if (!$('picker').hidden) {
    $('add').disabled=!!state.scanning;
    const foldersChanged=JSON.stringify(state.folders)!==JSON.stringify(old.folders);
    const phaseChanged=phase!==old.phase && (folders || localServicePort(pickerQuery));
    if (!selectable()) closePicker();
    else if (changed || listChanged || phaseChanged || (folders && foldersChanged))
      renderPicker({refresh:true,selectionChanged:changed});
    else {
      if (foldersChanged || old.hardware!==state.hardware || old.memoryGB!==state.memoryGB) renderPickerFooter();
      if (old.scanning!==state.scanning) {
        if (folders) for (const button of $('items').querySelectorAll('.folder button')) button.disabled=!off || !!state.scanning;
        const connect=$('items').querySelector('.connectLocal');
        if (connect) connect.disabled=!!state.scanning || connectingPort!=null;
      }
    }
  }
}
function fitHardware() {
  const processor=state.hardware || '';
  const memory=state.memoryGB ? (processor ? ' · ' : '')+state.memoryGB+' GB' : '';
  setText($('infoMemory'),memory);
  // Measure the entire slot so the full name can return when a folder button disappears.
  const room=$('info').clientWidth-$('infoMemory').getBoundingClientRect().width;
  setText($('infoText'),fitName($('infoText'),processor,room));
  setAttr($('infoText'),'aria-label',processor);
  setAttr($('info'),'title',processor+memory);
}
function renderPickerFooter() {
  $('manage').hidden = folders || !state.folders.length;
  fitHardware();
}
function localServicePort(query) {
  const port=Number(query.trim().match(/^(?:http:\/\/)?(?:127\.0\.0\.1|localhost):(\d{1,5})(?:\/v1)?\/?$/i)?.[1]);
  return port>=1024 && port<=65535 ? port:undefined;
}
let connectingPort, pickerQuery='', modelWindow;
// Keep one viewport buffered on either side of the visible pages. Leave both
// Tab endpoints and any offscreen keyboard focus mounted in document order.
function windowModels(items,top,focusedModel) {
  const grid=$('list'),list=$('items'),last=items.length-1;
  const style=getComputedStyle(list);
  const inset=parseFloat(style.paddingTop),gap=parseFloat(style.rowGap);
  const step=parseFloat(style.getPropertyValue('--model-height'))+gap;
  const page=Math.max(1,Math.ceil(grid.clientHeight/step));
  list.replaceChildren();
  list.classList.add('windowed');
  list.setAttribute('role','listbox');
  list.setAttribute('aria-labelledby','pickerTitle');
  list.style.height=(items.length*step-gap+2*inset)+'px';
  grid.scrollTop=top;

  let painted;
  function paint(target) {
    const first=Math.floor(grid.scrollTop/(page*step))*page;
    if (painted===first && target==null) return;
    painted=first;
    const needed=new Set([0,last]);
    for(let i=Math.max(0,first-page);i<Math.min(items.length,first+3*page);i++) needed.add(i);
    if (document.activeElement?.modelIndex!=null) needed.add(document.activeElement.modelIndex);
    if (target>=0) needed.add(target);
    for (const row of [...list.children]) if (!needed.delete(row.modelIndex)) row.remove();
    if (!needed.size) return;
    const labels=[];
    for (const i of needed) {
      const row=modelRow(items[i]);
      row.modelIndex=i;
      row.style.top=(i*step+inset)+'px';
      row.setAttribute('role','option');
      row.setAttribute('aria-selected',row.getAttribute('aria-pressed'));
      row.removeAttribute('aria-pressed');
      row.setAttribute('aria-posinset',String(i+1));
      row.setAttribute('aria-setsize',String(items.length));
      list.insertBefore(row,[...list.children].find(el=>el.modelIndex>i) || null);
      labels.push(row.querySelector('.title'));
    }
    fitPanelNames(labels);
  }
  paint(focusedModel ? items.findIndex(item=>item.model.id===focusedModel):-1);
  function navigate(event) {
    const i=event.target.modelIndex;
    if (i==null) return false;
    let next;
    switch (event.key) {
      case 'ArrowUp':next=i===0 ? last:i-1;break;
      case 'ArrowDown':next=i===last ? 0:i+1;break;
      case 'Home':next=0;break;
      case 'End':next=last;break;
      case 'Tab':
        next=i+(event.shiftKey ? -1:1);
        if (next<0 || next>last) return false;
        break;
      default:return false;
    }
    paint(next);
    [...list.children].find(row=>row.modelIndex===next).focus();
    return true;
  }
  function dispose() {
    list.replaceChildren();
    list.classList.remove('windowed');
    list.removeAttribute('role');
    list.removeAttribute('aria-labelledby');
    list.style.height='';
  }
  return {paint,navigate,dispose};
}
function clearModelWindow() {
  $('list').onscroll=null;
  modelWindow?.dispose();
  modelWindow=undefined;
}
function renderPicker({refresh=false,selectionChanged=false}={}) {
  // Background updates must not commit an unfinished IME composition or reset the viewport.
  const top=refresh ? $('list').scrollTop:0;
  if (!refresh) pickerQuery=$('search').value;
  const focused=document.activeElement,focusedModel=focused?.modelId;
  // Follow a newly selected row to the top only if it was visible. Restoring
  // keyboard focus after a metadata refresh must not reveal a clipped row.
  const followSelection=selectionChanged && focusedModel && focusedModel===state.selected?.id &&
    focused.offsetTop+focused.offsetHeight>top && focused.offsetTop<top+$('list').clientHeight;
  clearModelWindow();
  const lastRemoved=folders && !state.folders.length;
  if (lastRemoved) folders=false;
  const off = state.phase === 'off';
  setText($('pickerTitle'),folders ? '模型目录' : '选择模型');
  $('count').hidden = folders;
  setText($('count').firstElementChild,String(state.models.length));
  $('foldersHelp').hidden = !folders;
  $('searchRow').hidden = folders;
  $('erase').hidden = !pickerQuery;
  $('add').disabled=!!state.scanning;
  $('folderBack').hidden = !folders;
  renderPickerFooter();
  if (folders) {
    $('items').replaceChildren(...state.folders.map(path => {
      const row = node('div','folder');
      const remove = node('button','','移除');
      row.title = path;
      remove.disabled=!off || !!state.scanning;
      remove.title=off ? '从列表移除':'停止模型后可移除目录';
      remove.onclick = () => invoke('removeFolder',path);
      row.append(node('span','path',path),remove);
      return row;
    }));
  } else {
    const q = pickerQuery.trim().toLowerCase();
    const port=localServicePort(q);
    if (off && port) {
      const row=node('button','entry connectLocal');
      const title=node('span','title',connectingPort===port ? '正在连接':'接入本机');
      row.append(icon('network'),title);
      row.disabled=!!state.scanning || connectingPort!=null;
      row.onclick=async()=>{
        if (connectingPort!=null || state.scanning || !row.isConnected) return;
        connectingPort=port;
        row.disabled=true;
        setText(title,'正在连接');
        const result=await invoke('addService',port);
        connectingPort=undefined;
        if ($('picker').hidden || folders) return;
        if ($('search').value.trim().toLowerCase()!==q) {
          const other=$('items').querySelector('.connectLocal');
          if (other) {other.disabled=!!state.scanning;setText(other.querySelector('.title'),'接入本机');}
          return;
        }
        if (result?.addedService) {
          dismissNotice();
          setInput($('search'),'');
          renderPicker();
          $('search').focus({preventScroll:true});
        } else {
          const retry=$('items').querySelector('.connectLocal');
          if (!retry) return;
          retry.disabled=state.scanning;
          setText(retry.querySelector('.title'),'接入本机');
          if (result?.addedService===false) showNotice('未找到模型，请检查本机服务后重试。');
        }
      };
      $('items').replaceChildren(row);
      return;
    }
    const items = modelDisplay.search(q,state.selected?.id);
    const empty = state.models.length ? '没有匹配的模型' : '未发现可启动的本机模型';
    if (items.length>64) modelWindow=windowModels(items,top,focusedModel);
    else $('items').replaceChildren(...(items.length ? items.map(modelRow) : [node('div','empty',empty)]));
  }
  if (!modelWindow) {
    fitPanelNames();
    $('list').scrollTop=top;
  }
  if (focusedModel) {
    const row=[...$('items').children].find(item=>item.modelId===focusedModel);
    (row || $('search')).focus({preventScroll:!followSelection});
    modelWindow?.paint();
  } else if (lastRemoved) $('search').focus({preventScroll:true});
  // A catalog refresh replaces rows, not the user's current scroll position.
  const paint=modelWindow ? ()=>modelWindow.paint():null;
  if (refresh && $('items').classList.contains('scrollEntries')) $('list').onscroll=paint;
  else trackScrollEntries($('list'),$('items'),paint);
}
function modelDetail(css,text) {
  const line=node('span','description '+css);
  const track=node('span','');
  // Keep each separator with the next grapheme so it cannot dangle before an ellipsis.
  let start=0;
  const segments=graphemes.segment(text);
  for (const gap of text.matchAll(/[\s_/:·–—.\-]+/gu)) {
    const end=gap.index+gap[0].length;
    if (end===text.length) break;
    if (gap.index>start) track.append(text.slice(start,gap.index));
    start=end+segments.containing(end).segment.length;
    track.append(node('span','join',text.slice(gap.index,start)));
  }
  track.append(text.slice(start));
  line.append(track);
  return line;
}
function modelRow({model:m,title:name,features,inputs}) {
  const current = m.id === state.selected?.id;
  const row = node('button',current ? 'entry current' : 'entry');
  row.modelId=m.id;
  row.setAttribute('aria-pressed',String(current));
  const box = node('span','modelIcon');
  box.append(lucide(modelDisplay.modelIcon(m)));
  const detail = node('span','details');
  const title=node('span','title',name);
  title.setAttribute('aria-label',title.textContent);
  const line=modelDetail('features',features);
  detail.append(title,line,modelDetail('capabilities',inputs));
  // Keep the moving copy at its current position until it has faded out.
  row.onmouseenter=()=>{
    if (line.childElementCount>1) return;
    const track=line.firstElementChild;
    const distance=track.scrollWidth-track.clientWidth;
    if (distance<=0) return;
    // Retain the same spacing around separators during the crossfade.
    const roll=track.cloneNode(true);
    roll.className='roll';
    roll.setAttribute('aria-hidden','true');
    roll.style.setProperty('--travel',distance+'px');
    // A quick pass can end before the first painted frame, without transitionend.
    row.onmouseleave=roll.ontransitionend=()=>{
      if (!row.matches(':hover') && getComputedStyle(roll).opacity==='0') {
        row.onmouseleave=null;
        roll.remove();
      }
    };
    line.append(roll);
  };
  row.setAttribute('aria-label',Array.from(detail.children,el=>el.textContent).join('，'));
  row.append(box,detail);
  if (current) row.append(icon('ok','check'));
  row.onclick = () => {
    if (!selectable() || !row.isConnected || !state.models.some(model=>model.id===m.id)) return;
    closePicker();
    // A stopped selection can now have an engine running outside Glimmer.
    if (!current || state.autoConnect || state.phase==='off') invoke('select',m.id);
  };
  return row;
}
function openPicker() {
  if (!selectable()) return;
  setShortcuts(false);
  if (!$('usagePanel').hidden) closeUsage();
  if (!$('contextPicker').hidden) closeContext();
  if (!$('sharePanel').hidden) closeShare();
  folders = false;
  setInput($('search'),'');
  $('main').inert = true;
  $('picker').hidden = false;
  renderPicker();
  $('search').focus({preventScroll:true});
}
function closePicker() {
  clearModelWindow();
  $('picker').hidden = true;
  $('main').inert = false;
  returnHome($('model'));
}
function focusMessage() {
  if (chatOpen && !$('message').disabled) $('message').focus({preventScroll:true});
}
function returnHome(target=$('appIcon')) {
  (target.hidden || target.disabled ? $('appIcon') : target).focus({preventScroll:true});
}
let aboutRequest;
function setShortcuts(open) {
  if (!open && !$('settingsPanel').hidden) closeSettings(false);
  if (!open && !$('aboutPanel').hidden) closeAbout(false);
  if ($('shortcuts').hidden===!open) return;
  aboutRequest=null;
  $('status').hidden=open;
  $('shortcuts').hidden=$('dismissShortcuts').hidden=$('showSettings').hidden=$('showAbout').hidden=!open;
  $('appIcon').setAttribute('aria-expanded',String(open));
  $('appIcon').setAttribute('aria-label',open ? '返回主界面':'选择界面');
  $('appIcon').title=open ? '返回主界面':'功能';
  if (open) showPageEntries($('shortcuts'));
  trackScrollEntries($('homeViewport'));
}
function toggleShortcuts() {
  setShortcuts($('shortcuts').hidden);
  if ($('shortcuts').hidden) returnHome();
  else $('showShare').focus({preventScroll:true});
}
$('appIcon').onclick=$('settings').onclick=$('dismissShortcuts').onclick=toggleShortcuts;
$('showShare').onclick=openShare;
$('showUsage').onclick=openUsage;
$('showAbout').onclick=async()=>{
  const request=aboutRequest=command('about');
  const info=await request;
  if (!info || aboutRequest!==request || updateDialog.open) return;
  setText($('aboutVersion'),info.version ? '版本 '+info.version:'开发版');
  setText($('projectAddress').querySelector('span'),info.project.replace(/^https:\/\//,''));
  $('projectAddress').title=$('openProject').title=info.project;
  $('openFeedback').title=info.feedback;
  setShortcuts(false);
  $('main').inert=true;
  $('aboutPanel').hidden=false;
  showPageEntries($('aboutPanel'),$('aboutContent'));
  $('dismissAbout').focus({preventScroll:true});
};
function showTea(open) {
  $('aboutContent').hidden=open;
  $('teaContent').hidden=!open;
  setText($('aboutTitle'),open ? '请我喝茶':'关于软件');
  setAttr($('dismissAbout'),'aria-label',open ? '返回关于软件':'返回功能');
  showPageEntries($('aboutPanel'),open ? $('teaContent'):$('aboutContent'));
}
function closeAbout(back=true) {
  if (!$('teaContent').hidden) {
    showTea(false);
    if (back) return $('support').focus({preventScroll:true});
  }
  $('aboutPanel').hidden=true;
  $('main').inert=false;
  if (back) {
    setShortcuts(true);
    $('showAbout').focus({preventScroll:true});
  }
}
$('dismissAbout').onclick=()=>closeAbout();
$('projectAddress').onclick=$('openProject').onclick=()=>command('openProject');
const mailButton=$('openFeedback');
mailButton.onclick=async e=>{
  if (e.detail>1 || mailButton.ariaBusy==='true') return;
  mailButton.ariaBusy='true';
  try {
    if (!await command('openFeedback') && !$('aboutPanel').hidden && !$('aboutContent').hidden)
      showNotice('请发邮件至 '+mailButton.title);
  } finally {
    setTimeout(()=>{ mailButton.ariaBusy='false'; },600);
  }
};
$('support').onclick=()=>{
  if (!$('teaContent').querySelector('img').naturalWidth) return showNotice('无法显示赞赏码');
  showTea(true);
  $('dismissAbout').focus({preventScroll:true});
};
const shareToggle = $('shareToggle');
let shareIntent = null, switchDrag = null, suppressClick = null;
const preferences = [...$('settingsPanel').querySelectorAll('[role="switch"]')];
const pendingSettings = new Map();
const otherIconSetting = {hideTrayIcon:'hideTaskbarIcon',hideTaskbarIcon:'hideTrayIcon'};
const idleOptions = $('idleOptions');
for (const minutes of [5,15,30,60]) {
  const option=node('button','',minutes+' 分钟');
  option.append(icon('ok'));
  option.value=String(minutes);
  option.onclick=()=>{
    closeSettings();
    if (state.idleMinutes!==minutes) invoke('idleMinutes',minutes);
  };
  idleOptions.append(option);
}
idleOptions.onkeydown=e=>{
  const previous=e.key==='ArrowUp' || e.key==='ArrowLeft';
  if (!previous && e.key!=='ArrowDown' && e.key!=='ArrowRight') return;
  e.preventDefault();
  (previous ? e.target.previousElementSibling : e.target.nextElementSibling)?.focus();
};
$('copyAgentInfo').onclick=async()=>showNotice(await command('copyAgentInfo')?'已复制接入指令':'本地服务尚未就绪');
function renderSettings() {
  for (const button of preferences) {
    const key=button.id;
    const enabled = Boolean(state[key]);
    if (switchDrag?.button === button && switchDrag.enabled !== enabled) finishSwitchDrag(false);
    setAttr(button,'aria-checked',String(pendingSettings.get(key) ?? enabled));
  }
  const {idleMinutes=15}=state;
  setText($('idleHint'),'空闲 '+idleMinutes+' 分钟后释放内存');
  for (const button of idleOptions.children) setAttr(button,'aria-pressed',String(+button.value===idleMinutes));
}
async function setPreference(key,enabled) {
  if (pendingSettings.has(key) || Boolean(state[key]) === enabled) return;
  const other=otherIconSetting[key];
  pendingSettings.set(key,enabled);
  if (other) pendingSettings.set(other,false);
  renderSettings();
  try { await invoke(key,enabled); }
  finally {
    pendingSettings.delete(key);
    if (other) pendingSettings.delete(other);
    renderSettings();
  }
}
let settingsTop;
$('showIdle').onclick=()=>{
  cancelUsageReset();
  finishSwitchDrag(false);
  clearFeedback();
  settingsTop=$('settingRows').scrollTop;
  $('settingRows').hidden=true;
  idleOptions.hidden=false;
  setText($('settingsDetail'),$('idleTitle').textContent);
  setAttr($('dismissSettings'),'aria-label','返回设置');
  renderSettings();
  const target=idleOptions.querySelector('[aria-pressed="true"]') || $('dismissSettings');
  target.focus({preventScroll:true});
  target.scrollIntoView({block:'nearest'});
  trackScrollEntries($('settingsPanel'),idleOptions);
};
$('showSettings').onclick = () => {
  setShortcuts(false);
  $('main').inert = true;
  $('settingsPanel').hidden = false;
  renderSettings();
  showPageEntries($('settingRows'));
  $('dismissSettings').focus({preventScroll:true});
};
function closeSettings(back=true) {
  cancelUsageReset();
  finishSwitchDrag(false);
  clearFeedback();
  if (!idleOptions.hidden) {
    idleOptions.hidden=true;
    $('settingRows').hidden=false;
    setText($('settingsDetail'),'');
    setAttr($('dismissSettings'),'aria-label','返回功能');
    if (back) {
      showPageEntries($('settingRows'),undefined,settingsTop);
      $('showIdle').focus({preventScroll:true});
      return;
    }
  }
  $('settingsPanel').hidden = true;
  $('main').inert = false;
  if (back) {
    setShortcuts(true);
    $('showSettings').focus({preventScroll:true});
  }
}
$('dismissSettings').onclick = () => closeSettings();
const updateDialog=$('updateDialog');
let deferredUpdate, deferredPanel;
function renderUpdate(data) {
  const {phase,version,progress,message}=data;
  deferredUpdate=null;
  $('checkUpdates').disabled=phase==='checking';
  setAttr($('checkUpdates'),'aria-busy',String(phase==='checking'));
  if (phase==='checking') return;
  if (!['available','downloading','installing'].includes(phase)) {
    updateDialog.close();
    deferredPanel?.();
    deferredPanel=null;
    if (phase==='current') showNotice(message || '已是最新版本');
    if (phase==='error') showNotice(message || '更新失败 请稍后重试');
    return;
  }
  // Never interrupt typing or Chinese input method composition for a background check.
  if (phase==='available' && data.automatic && document.activeElement?.matches('input,textarea')) {
    deferredUpdate=data;
    return;
  }
  const downloading=phase==='downloading', installing=phase==='installing';
  const fraction=Number.isFinite(progress) ? Math.max(0,Math.min(1,progress)) : 0;
  setText($('updateHeading'),message || (downloading ? '正在下载更新' : installing ? '正在安装更新' : '发现新版本'));
  if (version || !updateDialog.open) setText($('updateVersion'),version ? 'Glimmer '+version : 'Glimmer');
  $('updateProgress').hidden=!downloading;
  $('updateProgress').value=fraction;
  $('dismissUpdate').disabled=installing;
  setText($('dismissUpdate'),downloading ? '取消下载' : '稍后提醒');
  $('installUpdate').disabled=downloading || installing;
  setText($('installUpdate'),downloading ? Math.round(fraction*100)+'%' : installing ? '正在安装' : '立即更新');
  if (!updateDialog.open) {
    cancelUsageReset();
    updateDialog.showModal();
  }
}
document.addEventListener('focusout',()=>{
  if (deferredUpdate) requestAnimationFrame(()=>{if (deferredUpdate) renderUpdate(deferredUpdate);});
});
function bindConfirmation(dialog,viewport,cancelButton) {
  const dismiss=()=>{if (dialog.open) dialog.close();};
  cancelButton.onclick=dismiss;
  viewport.addEventListener('scroll',dismiss,{passive:true});
  window.addEventListener('blur',dismiss);
  document.addEventListener('visibilitychange',()=>{if (document.hidden) dismiss();});
  dialog.addEventListener('wheel',e=>{
    if (e.deltaY) {
      e.preventDefault();
      dismiss();
    }
  },{passive:false});
  return dismiss;
}
const resetDialog=$('resetDialog'), clearDialog=$('clearDialog');
const cancelUsageReset=bindConfirmation(resetDialog,$('settingRows'),$('cancelReset'));
const cancelChatClear=bindConfirmation(clearDialog,$('turns'),$('cancelClear'));
$('resetUsage').onclick=()=>{
  if (resetDialog.open || updateDialog.open || $('settingsPanel').hidden || $('settingRows').hidden) return;
  dismissNotice();
  resetDialog.showModal();
};
$('confirmReset').onclick=async e=>{
  const button=$('resetUsage');
  if (!e.isTrusted || !resetDialog.open || button.disabled || $('settingsPanel').hidden || $('settingRows').hidden) return;
  cancelUsageReset();
  button.disabled=true;
  try {
    const result=await invoke('resetUsage',true);
    if (!result) return;
    if (!result.usageReset) return showNotice('重置失败 请稍后重试');
    invalidateUsage();
    if (usageVisible()) loadUsage();
    showNotice('统计数据已重置');
  } finally { button.disabled=false; }
};
$('checkUpdates').onclick=event=>{
  dismissNotice();
  spinRefresh(event.currentTarget);
  command('checkUpdates');
};
$('installUpdate').onclick=()=>command('installUpdate');
$('dismissUpdate').onclick=()=>command('dismissUpdate');
updateDialog.oncancel=event=>{
  event.preventDefault();
  $('dismissUpdate').click();
};
function shareEnabled() {
  return Boolean(state.unifiedAccess ? state.oneShareEnabled : state.shareEnabled);
}
function shareStatus(enabled,active) {
  const one=state.unifiedAccess;
  // The active mode's count includes local clients, even without a LAN listener.
  const devices=one ? state.oneShareDevices : state.shareDevices;
  if (state.phase==='ready' && devices>0) return '当前连接 '+devices+' 台设备';
  if (!enabled) return '开启后可供局域网设备访问';
  if (displayPhase(state.phase) === 'loading') return '正在启动模型';
  if (state.phase==='off' && active) return '收到请求自动唤醒模型';
  if (state.phase !== 'ready') return '等待模型启动';
  if (!active) return (one ? state.oneShareError : state.shareError) ? '共享已暂停' : '正在开启共享';
  if (state.waking) return '正在唤醒模型';
  return state.sleeping ? '模型已休眠 请求时唤醒' : '等待设备接入';
}
// Keep connection details available without starting a listener or reading a secret.
copyLabel($('shareKeyMask'),'••••••••••••');
let shareInfoTimer,shareInfoTicket=0,displayedShareMode;
async function refreshShareInfo() {
  clearTimeout(shareInfoTimer);
  const ticket=++shareInfoTicket;
  if (document.hidden || $('sharePanel').hidden) return;
  const one=Boolean(state.unifiedAccess);
  const info=await command('shareInfo');
  if (ticket!==shareInfoTicket) return;
  shareInfoTimer=setTimeout(refreshShareInfo,5000);
  if (!info) return;
  displayedShareMode=one;
  const local=$('shareLocalURL');
  local.disabled=!info.localURL;
  copyLabel(local,info.localURL);
  const address=$('shareURL');
  const url=one ? info.oneShareURL : info.shareURL;
  address.toggleAttribute('disabled',!url);
  copyLabel(address,url || '未连接局域网');
  const model=$('shareModel');
  const id=one ? $('unifiedTitle').textContent : info.shareModel;
  model.toggleAttribute('disabled',!id);
  copyLabel(model,fitName(model,id) || '未选择模型');
  setAttr(model,'aria-description',id);
}
function renderShare() {
  const one=Boolean(state.unifiedAccess);
  if (displayedShareMode!==one) {
    clearFeedback();
    if (switchDrag?.button===shareToggle) finishSwitchDrag(false);
  }
  setAttr($('shareReset'),'aria-description',one ? '重置 Glimmer One 的访问密钥' : '重置网络共享的访问密钥');
  setAttr(shareToggle,'aria-description',one ? '关闭后仍可在本机使用 Glimmer One' : '仅共享选中的模型');
  const enabled = shareIntent?.one===one ? shareIntent.enabled : shareEnabled();
  const busy = one ? state.oneShareBusy : state.shareBusy;
  const active = enabled && (one ? state.oneSharing : state.sharing) && !busy;
  shareToggle.toggleAttribute('disabled',(!one && !state.selected) || (busy && shareIntent === null));
  if (switchDrag?.button === shareToggle && (shareToggle.disabled || switchDrag.model !== state.selected?.id ||
      switchDrag.enabled !== shareEnabled())) finishSwitchDrag(false);
  setAttr(shareToggle,'aria-checked',String(enabled));
  shareToggle.classList.toggle('active',Boolean(active));
  setText($('shareStatus'),shareStatus(enabled,active));
}
let usagePeriod=0, usageData, usageTicket=0, usageTimer, usagePainted, usageWarning='';
const usageVisible=()=>!document.hidden && !$('usagePanel').hidden;
const usageKey=()=>JSON.stringify([state.selected?.id,state.selected?.modelName,state.selected?.badges,modelDisplay.modelIcon(state.selected),usagePeriod,
  usageData?.periods[usagePeriod],usageData?.failed,usageData?.unavailable]);
const number=new Intl.NumberFormat('zh-CN');
const precision={minimumFractionDigits:2,maximumFractionDigits:2};
const compactCalls=new Intl.NumberFormat('zh-CN',{...precision,notation:'compact'});
const scientific=new Intl.NumberFormat('zh-CN',{...precision,notation:'scientific'});
const quantity=new Intl.NumberFormat('zh-CN',precision);
const display=n=>number.format(n);
const sum=v=>v.input+v.output+v.cache+(v.unassigned ?? 0);

function setContextValue(el,text) {
  if (/[KM]$/.test(text)) {
    if (el.textContent!==text || !el.firstElementChild)
      el.replaceChildren(text.slice(0,-1),node('i','contextUnit',text.slice(-1)));
  } else setText(el,text);
  const digits=String(text.length);
  if (el.style.getPropertyValue('--digits')!==digits) el.style.setProperty('--digits',digits);
}
function tokenValue(el,count,key) {
  const n=key ? count[key] : sum(count);
  const missing=key==='output'?count.missingOutput:count.missingInput;
  const unknown=count.calls && (!count.reported || (key && missing===count.reported));
  // Promote before rounding would show 1,000.00 M/B or six integer digits in T.
  const [unit,divisor]=n>=999_995_000_000 ? ['T',1e12] : n>=999_995_000 ? ['B',1e9] : ['M',1e6];
  const small=(imageModel() || count.missingInput || count.missingOutput) && n>0 && n<10000;
  const value=n/divisor;
  const approximate=count.imageEstimate && n>0 && !unknown;
  const text=small ? String(n):(value>=99_999.995 ? scientific:quantity).format(value);
  const headline=el.id==='tokenSum';
  if (headline) setText($('tokenUnit'),small?'Token':unit+' Token');
  const exact=unknown ? '未返回 Token 数':(approximate?'约 ':'')+display(n)+' Token';
  setAttr(el,'aria-description',exact);
  const label=small?'Token':unit;
  if (headline || unknown) setText(el,unknown?'—':text);
  else if (el.textContent!==text+' '+label) el.replaceChildren(text,node('i','usageUnit',' '+label));
  return el;
}
function renderUsageRing(total) {
  const tokens=sum(total);
  const perimeter=67*Math.PI, unit=100/perimeter, minimum=7+3;
  const parts=['input','output','cache','unassigned'].map(key=>tokens ? perimeter*(total[key] ?? 0)/tokens : 0);
  const multiple=parts.filter(n=>n>0).length>1;
  // Borrow only from the largest arc so that even adjacent tiny dots stay separate.
  if (multiple) {
    const largest=parts.indexOf(Math.max(...parts));
    for (const [i,length] of parts.entries()) {
      if (length>0 && length<minimum) {
        parts[largest]-=minimum-length;
        parts[i]=minimum;
      }
    }
  }
  let start=0;
  parts.slice(0,3).forEach((length,i)=>{
    const arc=$('usageRing').children[i];
    // A zero-length dash with round caps is a dot exactly as wide as the stroke.
    const dash=Math.max(0,length-minimum);
    setAttr(arc,'stroke-dasharray',multiple ? (dash*unit)+' 100':'none');
    setAttr(arc,'stroke-dashoffset',String(-(start+minimum/2)*unit));
    setAttr(arc,'visibility',length?'visible':'hidden');
    start+=length;
  });
}
function renderUsage() {
  usagePainted=usageKey();
  [...$('usagePeriod').children].forEach((button,i)=>setAttr(button,'aria-pressed',String(usagePeriod===i)));
  if (!periodPress) positionPeriod(usagePeriod);
  const empty={input:0,output:0,cache:0,calls:0};
  const {total=empty,local=empty,lan=empty,openCode=empty}=usageData?.periods[usagePeriod] ?? {};
  const video=videoModel(),unit=video?'Video':'Picture',quantity=video?' 部':' 张';
  const pictures=imageModel() && (video || total.images>0) && !total.reported;
  if (pictures) {
    setText($('tokenSum'),total.images>=1e6?compactCalls.format(total.images):display(total.images || 0));
    setText($('tokenUnit'),unit);
    setAttr($('tokenSum'),'aria-description',display(total.images || 0)+quantity);
  } else tokenValue($('tokenSum'),total);
  setAttr($('usageDial'),'aria-label','用量分布，'+display(total.calls)+' 次调用');
  renderUsageRing(total);
  const estimate=openCode.timedTokens>0 || usageData?.periods[usagePeriod]?.estimated===true;
  const duration=pictures ? total.imageSeconds:total.seconds;
  const amount=pictures ? total.images:total.timedTokens;
  const speed=duration && amount ? amount/duration:null;
  const speedValue=$('usageSpeed'),speedRow=speedValue.parentElement;
  setText($('speedMark'),speed===null?'—':'');
  setText(speedValue.nextElementSibling,pictures?unit+' / s':'Token / s');
  setAttr(speedRow,'aria-label',pictures?(video?'每秒生成视频数':'每秒生成图片数'):'平均生成速度');
  const digits=pictures && speed ? Math.min(6,Math.max(2,1-Math.floor(Math.log10(speed)))):1;
  setText(speedValue,speed===null ? '' : speed>=1e10 ? scientific.format(speed):speed.toFixed(digits));
  const speedHint=pictures?(video?'视频总数除以累计耗时':'生成总张数除以累计耗时'):imageModel() ?
    (speed===null?'未提供图像输出 Token':estimate || total.imageEstimate ?
      '按图像输出 Token 和累计生成耗时估算':'图像输出 Token 除以累计生成耗时'):
    (estimate?'平均生成速度，含按流式输出时间估算的结果':'平均生成速度，仅统计有生成时长的请求');
  setAttr(speedRow,'aria-description',speedHint);
  for (const key of ['input','output','cache']) tokenValue($(key+'Sum'),total,key);
  const list=document.createDocumentFragment();
  function row(symbol,title,count) {
    const el=node('div','usageRow');
    el.classList.toggle('inactive',!count.calls);
    const label=node('span','usageName');
    label.append(lucide(symbol),document.createTextNode(title));
    const n=count.calls;
    const calls=node('span','',n<1e8 ? display(n).padStart(2,'0'):(n>=1e15 ? scientific:compactCalls).format(n));
    calls.setAttribute('aria-label',display(n)+' 次调用');
    const picturesUsed=count.images || 0;
    const amount=pictures || (picturesUsed && !count.reported) ? node('span','',(picturesUsed>=1e6?compactCalls.format(picturesUsed):display(picturesUsed))+quantity):
      tokenValue(node('span',''),count);
    el.append(label,calls,amount);
    list.append(el);
    return el;
  }
  if (!pictures && total.reported<total.calls) {
    const missing=total.calls-total.reported;
    list.append(node('div','usageNotice','有 '+(missing>=1e15 ? scientific.format(missing):display(missing))+' 次调用未返回 Token 数'));
  }
  row('monitor','本机',local);
  row('globe','网络',lan);
  list.append(node('div','line'));
  if (state.selected) {
    const name=modelDisplay.displayTitle(state.selected);
    const entry=row(modelDisplay.modelIcon(state.selected),name,total);
    entry.firstChild.setAttribute('aria-label',name);
    entry.firstChild.setAttribute('aria-description',state.selected.modelName || state.selected.name);
  }
  else list.append(node('div','usageEmpty','未选择模型'));
  $('usageRows').firstElementChild.replaceChildren(list);
  fitPanelNames();
}
function invalidateUsage() {
  usageTicket++;
  usageData=null;
  usageWarning='';
  $('refreshUsage').disabled=false;
}
async function loadUsage(force=false) {
  const ticket=++usageTicket;
  if (force) $('refreshUsage').disabled=true;
  let data;
  try {data=await api.window('usage',force);}
  catch (error) {
    if (force && ticket===usageTicket && usageVisible()) failure(error);
  }
  if (ticket!==usageTicket) return;
  $('refreshUsage').disabled=false;
  if (data) {
    const warning=data.failed ? '用量记录读写失败，统计可能不完整。' : data.unavailable ? '暂时无法读取部分本机用量。' : '';
    if (usageVisible() && warning && warning!==usageWarning) showNotice(warning);
    if (!warning && usageWarning && noticeSource===usageWarning) dismissNotice();
    if (usageVisible() || !warning) usageWarning=warning;
    usageData=data;
  }
  if (usageVisible() && usagePainted!==usageKey()) renderUsage();
}
function watchUsage() {
  clearInterval(usageTimer);
  const visible=usageVisible();
  if (visible) loadUsage();
  usageTimer=setInterval(()=>{if (state.selected) loadUsage();},visible ? 3000:60000);
}
function openUsage() {
  setShortcuts(false);
  if (!$('contextPicker').hidden) closeContext();
  if (!$('picker').hidden) closePicker();
  if (!$('sharePanel').hidden) closeShare();
  $('main').inert=true;
  $('usagePanel').hidden=false;
  usagePeriod=0;
  showPageEntries($('usageRows'));
  renderUsage();
  $('usagePeriod').children[usagePeriod].focus({preventScroll:true});
  watchUsage();
}
function closeUsage() {
  finishPeriod(true);
  $('usagePanel').hidden=true;
  watchUsage();
  $('main').inert=false;
  returnHome();
}
const periodBar=$('usagePeriod');
let periodPress, periodTimer;
function positionPeriod(index) {
  const step=periodBar.clientWidth/3;
  if (!step) return;
  const x=(index+.5)*step;
  periodBar.style.setProperty('--center',x+'px');
  periodBar.style.setProperty('--lift',Math.min(step+4,2*x,2*(3*step-x))+'px');
  [...periodBar.children].forEach((button,i)=>button.classList.toggle('preview',!!periodPress && i===Math.ceil(index-.5)));
}
function choosePeriod(index) {
  usagePeriod=index;
  showPageEntries($('usageRows'));
  renderUsage();
}
function settlePeriod() {
  clearTimeout(periodTimer);
  periodBar.classList.remove('pressing','scrubbing');
  positionPeriod(usagePeriod);
}
function finishPeriod(cancelled=false) {
  const press=periodPress;
  periodPress=null;
  if (press) {
    if (periodBar.hasPointerCapture(press.id)) periodBar.releasePointerCapture(press.id);
    if (cancelled) return settlePeriod();
    choosePeriod(press.target);
    if (!press.drag && performance.now()-press.time<280) {
      periodBar.style.setProperty('--motion','100ms');
      periodBar.style.setProperty('--surface','100ms');
      periodTimer=setTimeout(()=>{
        periodBar.style.setProperty('--motion','160ms');
        settlePeriod();
      },140);
      return;
    }
  }
  settlePeriod();
}
periodBar.onpointerdown=e=>{
  if (!e.isPrimary || e.button!==0) return;
  clearTimeout(periodTimer);
  const rect=periodBar.getBoundingClientRect();
  const localX=(e.clientX-rect.left)*periodBar.offsetWidth/rect.width-periodBar.clientLeft;
  const anchor=Math.max(0,Math.min(2,Math.ceil(localX/(periodBar.clientWidth/3))-1));
  periodPress={anchor,target:anchor,id:e.pointerId,x:e.clientX,y:e.clientY,time:performance.now()};
  periodBar.setPointerCapture(e.pointerId);
  periodBar.style.removeProperty('--motion');
  periodBar.style.removeProperty('--surface');
  periodBar.classList.remove('scrubbing');
  periodBar.classList.add('pressing');
  positionPeriod(anchor);
};
function movePeriod(e) {
  const press=periodPress;
  if (!press || press.id!==e.pointerId) return;
  const dx=e.clientX-press.x;
  if (!press.drag && (Math.abs(dx)<6 || Math.abs(dx)<Math.abs(e.clientY-press.y))) return;
  press.drag=true;
  periodBar.classList.add('scrubbing');
  const scale=periodBar.getBoundingClientRect().width/periodBar.offsetWidth;
  const index=Math.min(2,Math.max(0,press.anchor+dx/scale*3/periodBar.clientWidth));
  press.target=Math.ceil(index-.5);
  positionPeriod(index);
}
periodBar.onpointermove=e=>{
  if (periodPress?.id===e.pointerId && e.pointerType==='mouse' && !(e.buttons&1)) finishPeriod(true);
  else movePeriod(e);
};
periodBar.onpointerup=e=>{
  if (periodPress?.id!==e.pointerId) return;
  movePeriod(e);
  finishPeriod();
};
periodBar.onlostpointercapture=periodBar.onpointercancel=e=>{
  if (periodPress?.id===e.pointerId) finishPeriod(true);
};
window.addEventListener('blur',()=>finishPeriod(true));
// Pointer capture handles the mouse. Keep keyboard and accessibility activation.
[...periodBar.children].forEach((button,i)=>button.onclick=e=>{
  if (!e.detail) choosePeriod(i);
});
$('refreshUsage').onclick=event=>{
  spinRefresh(event.currentTarget);
  loadUsage(true);
};
$('dismissUsage').onclick=closeUsage;
function openShare() {
  setShortcuts(false);
  if (!$('usagePanel').hidden) closeUsage();
  if (!$('contextPicker').hidden) closeContext();
  if (!$('picker').hidden) closePicker();
  $('main').inert = true;
  $('sharePanel').hidden = false;
  showPageEntries($('sharePanel'),$('sharePanel').lastElementChild);
  renderShare();
  refreshShareInfo();
  $('dismissShare').focus({preventScroll:true});
}
function closeShare() {
  finishSwitchDrag(false);
  clearFeedback();
  $('sharePanel').hidden = true;
  refreshShareInfo();
  $('main').inert = false;
  returnHome();
}
$('dismissShare').onclick = closeShare;
async function setShare(enabled) {
  if (shareToggle.disabled || shareIntent !== null || shareEnabled()===enabled) return;
  const one=Boolean(state.unifiedAccess);
  shareIntent={one,enabled};
  renderShare();
  try { await invoke(one ? 'oneShare' : 'share',enabled); }
  finally { shareIntent = null; renderShare(); }
}
function bindSwitch(button,commit,pending) {
  const track = button.querySelector('.switchTrack');
  const enabled = () => button.getAttribute('aria-checked') === 'true';
  button.onclick = e => {
    // A captured pointer still dispatches a click after a drag. Keyboard clicks have detail 0.
    if (!switchDrag && !pending() && (!e.detail || suppressClick !== button)) commit(!enabled());
  };
  button.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0 || switchDrag) return;
    suppressClick = null;
    if (e.target !== track || button.disabled || pending()) return;
    track.setPointerCapture(e.pointerId);
    const bounds = track.getBoundingClientRect();
    const start = Number(getComputedStyle(track).getPropertyValue('--share-progress'));
    switchDrag = {button,track,commit,id:e.pointerId,x:e.clientX,y:e.clientY,start,position:start,
      travel:bounds.width-bounds.height,enabled:enabled(),model:state.selected?.id};
  };
  track.onpointermove = moveSwitchDrag;
  track.onpointerup = e => {
    if (switchDrag?.id !== e.pointerId) return;
    moveSwitchDrag(e);
    finishSwitchDrag(true);
  };
  track.onpointercancel = track.onlostpointercapture = e => {
    if (switchDrag?.id === e.pointerId) finishSwitchDrag(false);
  };
}
bindSwitch(shareToggle,setShare,()=>shareIntent !== null);
for (const button of preferences) {
  const key=button.id;
  bindSwitch(button,value=>setPreference(key,value),()=>pendingSettings.has(key));
}
function moveSwitchDrag(e) {
  const drag = switchDrag;
  if (!drag || drag.id !== e.pointerId) return;
  const dx = e.clientX - drag.x;
  if (!drag.moved && Math.hypot(dx,e.clientY-drag.y) < 3) return;
  drag.moved = true;
  const raw = drag.start + dx / drag.travel;
  drag.position = Math.max(0, Math.min(1,raw));
  const excess = Math.abs(raw - drag.position);
  const stretch = excess / (excess + .8);
  drag.track.classList.add('dragging');
  drag.track.style.setProperty('--share-progress',drag.position);
  drag.track.style.transformOrigin = raw < 0 ? 'right center' : 'left center';
  drag.track.style.transform = 'scale('+(1 + .09*stretch)+','+(1 - .06*stretch)+')';
}
function finishSwitchDrag(commit) {
  const drag = switchDrag;
  if (!drag) return;
  switchDrag = null;
  suppressClick = !commit || drag.moved ? drag.button : null;
  if (drag.track.hasPointerCapture(drag.id)) drag.track.releasePointerCapture(drag.id);
  if (!drag.moved) return;
  // Start the return transition at the final tracked position, even on a fast flick.
  void drag.track.offsetWidth;
  drag.track.classList.remove('dragging');
  drag.track.style.removeProperty('--share-progress');
  drag.track.style.removeProperty('transform');
  if (commit && drag.position !== .5) drag.commit(drag.position > .5);
}
window.addEventListener('blur',()=>finishSwitchDrag(false));
$('shareReset').onclick = async ({currentTarget:button}) => {
  if (button.disabled) return;
  button.disabled = true;
  clearFeedback();
  try {
    // The main process returns no snapshot when the native confirmation is cancelled.
    const one=state.unifiedAccess;
    const result = await invoke(one ? 'resetOneShareKey' : 'resetShareKey');
    if (one!==state.unifiedAccess) return;
    const error=one ? result?.oneShareKeyError : result?.shareKeyError;
    if (error) showNotice(error);
    else if (result?.phase && !button.closest('[hidden]')) showFeedback(button);
  }
  finally { button.disabled = false; }
};
let sending = false, clearing = null;
async function submit() {
  if (state.phase !== 'ready' || state.generating || sending || clearing) return;
  if (readingImages) return showNotice('请等待参考图片读取完成');
  const field = $('message'), draft = field.value, text = draft.trim();
  if (!text) {
    if (imageModel()) showNotice(videoModel()?'请输入视频描述':'请输入图片描述');
    return;
  }
  const model = conversationId(state.selected);
  const sources=attachments.get(model),useImage=imageModel();
  if (useImage && state.selected.imageMode==='edit' && !sources) return showNotice('请先添加参考图片');
  if (sources && !canAddImages(sources.length)) return;
  if (useImage && [...text].length>4096) return showNotice('提示词请控制在 4096 字以内');
  // Take the prompt and its references together so a later draft starts empty.
  if (sources) attachments.delete(model);
  setInput(field,'');
  if (sources) showAttachment();
  sending = true;
  try {
    const payload={prompt:text};
    if (sources?.length===1) payload.image=sources[0];
    else if (sources) payload.images=sources;
    const result=await invoke('send',useImage ? payload : text);
    if (result && !result.chatStale && !result.chatRolledBack) return;
    const current=conversationId(state.selected)===model;
    if (!model || attachments.has(model) || (current ? field.value : drafts.has(model))) return;
    if (sources) attachments.set(model,sources);
    if (current) {
      setInput(field,draft);
      if (sources) showAttachment();
    } else {
      drafts.set(model,draft);
      syncDraft();
    }
  }
  finally { sending = false; }
}
$('model').onclick = openPicker;
$('dismiss').onclick = closePicker;
for (const field of [$('message'),$('search')]) field.addEventListener('input',()=>trackInput(field));
$('message').addEventListener('input',()=>{
  if (clearing && clearing.model===conversationId(state.selected)) clearing.edited=true;
});
function filterModels(event) {
  if (!event.isComposing && !$('picker').hidden && !folders && event.target.value!==pickerQuery) renderPicker();
}
$('search').addEventListener('input',filterModels);
$('search').addEventListener('compositionend',filterModels);
$('erase').onclick = () => { setInput($('search'),''); renderPicker(); $('search').focus(); };
$('manage').onclick = $('folderBack').onclick = () => {
  folders = !folders;
  renderPicker();
  $(folders ? 'folderBack' : 'manage').focus({preventScroll:true});
};
$('add').onclick = async () => {
  const path = await command('folder');
  if (!path) return;
  // Reset before the scan. Its reply may arrive while the user is typing a new query.
  if (!$('picker').hidden) {
    folders=false;
    setInput($('search'),'');
    renderPicker();
    $('search').focus({preventScroll:true});
  }
  await invoke('addFolder',path);
};
document.addEventListener('keydown',e => {
  if (e.isComposing || e.keyCode === 229) return;
  // A page change may focus a different control before the key is released.
  if (e.repeat && (e.key==='Escape' || (e.key==='Enter' && !(e.shiftKey && e.target===$('message'))))) {
    e.preventDefault();
    return;
  }
  if (updateDialog.open || resetDialog.open || clearDialog.open) return;
  if (chatWindow) {
    if (e.key==='Escape') { e.preventDefault(); previewID ? closePreview():command('chat',false); }
    return;
  }
  if (!$('usagePanel').hidden) {
    if (e.key==='Escape') {e.preventDefault();closeUsage();}
    return;
  }
  if (!$('settingsPanel').hidden || !$('sharePanel').hidden || !$('aboutPanel').hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (switchDrag) finishSwitchDrag(false);
      else if (!$('aboutPanel').hidden) closeAbout();
      else if (!$('settingsPanel').hidden) closeSettings();
      else closeShare();
    }
    return;
  }
  const sizes = !$('contextPicker').hidden, shortcuts = !$('shortcuts').hidden;
  if (!sizes && !shortcuts && $('picker').hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); shortcuts ? toggleShortcuts() : sizes ? closeContext() : closePicker(); return; }
  if (e.target.type==='range') return;
  if (modelWindow?.navigate(e)) {e.preventDefault();return;}
  const rows = [...document.querySelectorAll(shortcuts ? '#shortcuts button' : sizes ? (imageModel()?'#imageSizes button':'#sizes button:enabled') : '#list .entry')];
  if (e.key === 'Enter' && e.target === $('search') && rows.length===1) rows[0].click();
  const horizontal = sizes && ['ArrowLeft','ArrowRight'].includes(e.key);
  if (rows.length && (horizontal || ['ArrowUp','ArrowDown'].includes(e.key))) {
    e.preventDefault();
    const i = rows.indexOf(e.target), down = e.key === 'ArrowDown';
    if (sizes) {
      let next=i;
      if (i<0) next=rows.findIndex(el=>el.getAttribute('aria-pressed')==='true');
      else if (horizontal) {
        const start=i-i%3, columns=Math.min(3,rows.length-start);
        next=start+(i%3+(e.key==='ArrowRight' ? 1:-1)+columns)%columns;
      } else {
        const count=Math.ceil(rows.length/3);
        const line=(Math.floor(i/3)+(down ? 1:-1)+count)%count;
        next=Math.min(3*line+i%3,rows.length-1);
      }
      const target=rows[next] || rows[0];
      focusSize(target);
      return;
    }
    const next = i < 0 ? (down ? 0 : rows.length-1) : (i + (down ? 1 : -1) + rows.length) % rows.length;
    rows[next].focus();
  }
});
$('minimize').onclick = () => command('minimize');
$('close').onclick = () => command('close');
function closeContext() {
  cancelEffortDrag();
  $('sizes').onscroll=$('imageSizes').onscroll=null;
  $('contextPicker').hidden = true;
  $('main').inert = false;
  returnHome($('contextControl').hidden ? $('actual') : $('contextControl'));
}
$('dismissContext').onclick = closeContext;
$('contextControl').onclick = $('actual').onclick = openContext;
function aspectRatio(width,height) {
  let a=width,b=height;
  while (b) [a,b]=[b,a%b];
  return width/a+':'+height/a;
}
function openImageOptions() {
  const settings={...state.imageSettings,id:state.selected.id};
  $('main').inert=true;
  $('contextLimit').hidden=true;
  $('contextPicker').hidden=false;
  const check=icon('ok','check');
  const video=videoModel();
  $('imageOptions').classList.toggle('video',video);
  setAttr($('imageSizes'),'aria-label',video?'视频尺寸':'图片尺寸');
  const sizes=video ? state.selected.videoSizes ?? modelDisplay.videoSizes:imageSizeChoices;
  const list=$('imageSizes').firstElementChild;
  list.replaceChildren(...sizes.map(size=>{
    const button=node('button','glass');
    button.append(node('span','resolution',size.replace('x',' × ')));
    const [width,height]=size.split('x').map(Number);
    const scale=video ? Math.min(28/width,24/height):30/Math.max(width,height);
    const shape=document.createElement('i');
    shape.style.width=width*scale+'px';
    shape.style.height=height*scale+'px';
    if (video) {
      const ratio=node('span','ratio',aspectRatio(width,height));
      button.setAttribute('aria-label',ratio.textContent.replace(':',' 比 ')+'，'+button.textContent);
      ratio.prepend(shape);
      button.prepend(ratio);
    } else button.prepend(shape);
    button.setAttribute('aria-pressed',String(size===settings.size));
    if (size===settings.size) button.append(check);
    button.onclick=()=>{
      settings.size=size;
      button.append(check);
      for (const option of list.children) option.setAttribute('aria-pressed',String(option===button));
      invoke('imageSettings',settings);
    };
    return button;
  }));
  $('imageSteps').parentElement.hidden=video || !Number.isInteger(settings.steps);
  $('imageStrength').parentElement.hidden=state.selected.imageMode!=='strength';
  $('videoSeconds').parentElement.hidden=!video;
  $('imageOptions').classList.toggle('singleSlider',video || $('imageSteps').parentElement.hidden!==$('imageStrength').parentElement.hidden);
  for (const [id,key,factor] of [['imageSteps','steps',1],['imageStrength','strength',100],['videoSeconds','seconds',1]]) {
    const range=$(id);
    if (range.parentElement.hidden) continue;
    range.value=Math.round(settings[key]*factor);
    range.oninput=()=>{
      settings[key]=Number(range.value)/factor;
      range.nextElementSibling.value=key==='seconds' ? range.value+' 秒':key==='steps' ? range.value.padStart(2,'0'):range.value+'%';
    };
    range.oninput();
    range.onchange=()=>invoke('imageSettings',settings);
  }
  positionContextGrid($('imageSizes'));
}
const effortLabels={minimal:'极轻',low:'轻度',medium:'中等',high:'高等',xhigh:'极高',max:'极致'};
let effortDrag;
function cancelEffortDrag() {
  if (!effortDrag) return;
  effortDrag=null;
  const range=$('reasoningEffort');
  // Chromium keeps sending touch input to a thumb even after disabling and reenabling it.
  const replacement=range.cloneNode();
  const focused=document.activeElement===range;
  range.replaceWith(replacement);
  if (focused) replacement.focus({preventScroll:true});
}
function restoreEffort() {
  if (!effortDrag) return;
  cancelEffortDrag();
  renderEffort();
}
window.addEventListener('blur',restoreEffort);
function renderEffort() {
  const {id}=state.selected;
  const levels=state.reasoningLevels ?? [];
  const last=levels.length-1;
  const choice=()=>levels.indexOf(state.reasoningEffort);
  if (effortDrag) {
    if (effortDrag.id===id && choice()>=0 && JSON.stringify(effortDrag.levels)===JSON.stringify(levels)) return;
    cancelEffortDrag();
  }
  const range=$('reasoningEffort'),output=$('effortValue');
  range.disabled=last<1 || choice()<0;
  range.max=Math.max(1,last);
  range.step='1';
  const paint=(index,position=index)=>{
    const label=range.disabled ? '默认' : effortLabels[levels[index]];
    range.value=Math.max(0,position);
    setAttr(range,'aria-valuetext',label);
    setText(output,label);
    output.disabled=range.disabled;
    setAttr(output,'aria-label',output.disabled ? label : label+'，恢复默认思考强度');
  };
  const commit=async value=>{
    if (range.disabled || $('contextPicker').hidden || state.selected?.id!==id) return;
    await invoke('reasoningEffort',{id,value});
    if (range.oninput===input && !effortDrag) paint(choice());
  };
  const choose=()=>{
    const index=Math.round(range.valueAsNumber);
    paint(index);
    commit(levels[index]);
  };
  // Only pointer gestures travel between levels. Native keyboard commands
  // always move by a whole step.
  range.onpointerdown=e=>{
    if (range.disabled || !e.isPrimary || e.button) return;
    effortDrag={id,levels,pointer:e.pointerId};
    range.step='any';
  };
  const input=()=>{
    if (!effortDrag) return choose();
    const position=range.valueAsNumber,index=Math.round(position);
    const near=Math.abs(position-index)<=Math.min(.2,8*last/range.clientWidth);
    paint(index,near ? index:position);
  };
  range.oninput=input;
  range.onpointerup=e=>{
    if (e.pointerId!==effortDrag?.pointer) return;
    effortDrag=null;
    range.step='1';
    // Native change can be omitted when returning to the initial stop.
    choose();
  };
  range.onpointercancel=range.onlostpointercapture=e=>{
    if (e.pointerId===effortDrag?.pointer) restoreEffort();
  };
  output.onclick=()=>{
    range.focus({preventScroll:true});
    commit('auto');
  };
  paint(choice());
}
function openContext() {
  if (($('contextControl').disabled && $('actual').disabled) || !state.selected) return;
  $('imageOptions').hidden=!imageModel();
  $('sizes').hidden=$('effortRow').hidden=imageModel();
  if (imageModel()) {
    cancelEffortDrag();
    return openImageOptions();
  }
  renderEffort();
  const managed=$('contextControl').hidden;
  const locked=state.phase!=='off' || managed;
  const active=state.actualContext ? state.actualContext/1024 : managed ? null : state.context;
  const limit=state.selected.maxContext;
  const sizes=state.contextOptions;
  const options=!active && !limit ? [null] :
    locked && active && !sizes.includes(active) ? [...sizes,active].sort((a,b)=>a-b) : sizes;
  const captions = ['最小档位','轻量档位','标准档位','扩展档位','加长档位','超长档位','超大档位'];
  $('contextLimit').hidden=!limit;
  setContextValue($('contextLimitValue'),limit ? contextLabel(limit/1024) : '');
  $('contextGrid').replaceChildren(...options.map((size,position) => {
    const index=sizes.indexOf(size);
    const depth=size===null ? 3 : Math.min(position+1,8);
    const current=active!==null && active===size;
    const label=size===null ? '当前上下文' : locked && current ? '当前档位' :
      limit && index===sizes.length-1 ? '最大档位' : captions[Math.min(index,captions.length-1)];
    const value=size===null ? '引擎管理' : contextLabel(size);
    const row = node('button','glass');
    row.disabled=locked;
    if (size!==null) row.setAttribute('aria-pressed',String(current));
    row.setAttribute('aria-label',value+' '+label);
    const stack = node('span','contextStack');
    stack.setAttribute('aria-hidden','true');
    stack.style.gridAutoRows=Math.min(6,17/Math.max(1,depth-1))+'px';
    for (let i=0; i<depth; i++) {
      const sheet=document.createElement('i');
      sheet.style.zIndex=depth-i;
      stack.append(sheet);
    }
    const caption = node('span','contextCaption');
    const digits=node('span','sizeValue');
    setContextValue(digits,value);
    caption.append(digits,node('span','',label));
    row.append(stack,caption);
    if (current) row.append(icon('ok','check'));
    if (!locked) row.onclick = () => {
      closeContext();
      if (!current && state.phase === 'off') invoke('context',size);
    };
    return row;
  }));
  $('main').inert = true;
  $('contextPicker').hidden = false;
  positionContextGrid($('sizes'));
  if (locked) ($('reasoningEffort').disabled ? $('dismissContext') : $('reasoningEffort')).focus({preventScroll:true});
}
function focusSize(target) {
  // Keep keyboard focus on the grid cell regardless of its content animation.
  const grid=target.offsetParent;
  target.focus({preventScroll:true});
  const top=target.offsetTop;
  grid.scrollTop=Math.min(top,Math.max(grid.scrollTop,top+target.offsetHeight-grid.clientHeight));
}
function positionContextGrid(grid) {
  grid.scrollTop=0;
  const current=grid.querySelector('[aria-pressed="true"]');
  if (current) focusSize(current);
  trackScrollEntries(grid);
}
function showPageEntries(grid,list=grid.firstElementChild,top=0) {
  grid.scrollTop=top;
  trackScrollEntries(grid,list);
}
function trackScrollEntries(grid,list=grid.firstElementChild,prepare) {
  // Chromium can retain finished view timelines across a hidden panel.
  if (list.classList.contains('scrollEntries')) {
    list.classList.remove('scrollEntries');
    for (const row of list.children) {
      row.style.removeProperty('--entryTop');
      row.style.removeProperty('--entryBottom');
    }
    for (const animation of list.getAnimations({subtree:true}))
      if (animation.timeline instanceof ViewTimeline) animation.cancel();
  }
  // Ignore the scroll event queued by a saved selection or automatic chat follow.
  const initial=grid.scrollTop;
  grid.onscroll=()=>{
    if (!grid.clientHeight || grid.scrollTop===initial) return;
    // Partially visible rows start at full opacity. Limit only that edge's travel
    // so the first pixel of motion and the return to the original position are continuous.
    const viewport=grid.getBoundingClientRect(), delta=grid.scrollTop-initial;
    for (const row of list.children) {
      const rect=row.getBoundingClientRect(), top=rect.top+delta, bottom=rect.bottom+delta;
      const visible=Math.min(bottom,viewport.bottom)-Math.max(top,viewport.top);
      if (visible>0 && visible<Math.min(72,rect.height,viewport.height)-.01)
        row.style.setProperty(top<viewport.top ? '--entryTop':'--entryBottom',visible+'px');
    }
    prepare?.();
    list.classList.add('scrollEntries');
    grid.onscroll=prepare ?? null;
  };
}
function spinRefresh(button) {
  const icon=button.querySelector('svg');
  if (!icon.getAnimations().length) icon.animate([{transform:'rotate(0turn)'},{transform:'rotate(1turn)'}],{duration:480,easing:'ease-in-out'});
}
for (const button of document.querySelectorAll('.refresh')) {
  button.onclick = () => {
    if (state.scanning) return;
    if (state.selected) spinRefresh(button);
    invoke('scan');
  };
}
$('toggle').onclick = () => invoke(state.phase==='off' ? 'start' : 'stop');
function setChatOpen(visible) {
  chatOpen=visible;
  if (!chatWindow) {
    setAttr($('chatToggle'),'aria-expanded',String(visible));
    $('chatToggle').toggleAttribute('disabled',!visible && !canChat());
    setText($('chatToggle').querySelector('span'),visible ? '收起' : '对话');
    return;
  }
  if (!visible) closePreview();
  $('chat').hidden=!visible || !!previewID;
  if (visible) {
    renderChat();
    for (const thumb of $('messages').querySelectorAll('.imageResult img:not([src])')) thumbnails.observe(thumb);
    focusMessage();
    showPageEntries($('turns'),$('messages'),$('turns').scrollHeight);
    transcript.refresh();
  } else {
    cancelChatClear();
    transcript.suspend();
    for (const thumb of $('messages').querySelectorAll('.imageResult img')) releaseThumbnail(thumb);
  }
}
$('chatToggle').onclick = () => command('chat',!chatOpen);
$('dismissChat').onclick = () => command('chat',false);
$('composer').onclick = e => {
  if (e.target === $('composer')) focusMessage();
};
$('clear').onclick = () => {
  if (sending || clearing || clearDialog.open || !chatOpen || $('clear').disabled) return;
  if (!imageModel()) return clearConversation();
  dismissNotice();
  setText($('clearHeading'),state.selected.imageMode==='video' ? '清空此模型的对话和视频？' : '清空此模型的对话和图片？');
  clearDialog.showModal();
};
$('confirmClear').onclick = e => {
  if (!e.isTrusted || !clearDialog.open || !chatOpen || $('clear').disabled || !imageModel() || sending || clearing) return;
  cancelChatClear();
  return clearConversation(true);
};
async function clearConversation(confirmed) {
  focusMessage();
  const model=conversationId(state.selected), sources=attachments.get(model);
  clearing={model,edited:false};
  try {
    const result=await invoke('clear',confirmed);
    if (!result?.chatCleared) {
      if (!result?.chatStale && result?.error) showNotice(result.error);
      return;
    }
    // A delayed reply must not erase input added since the click, even after switching models.
    if (!clearing.edited) drafts.delete(model);
    if (sources && attachments.get(model)===sources) attachments.delete(model);
    if (conversationId(state.selected)!==model) return syncDraft();
    closePreview();
    transcript.clear();
    if (!clearing.edited) setInput($('message'),'');
    showAttachment();
    focusMessage();
  } finally { clearing=null; }
}
$('send').onclick = e => {
  focusMessage();
  if (e.detail > 1) return;
  if (state.generating) invoke('cancel');
  else submit();
};
$('message').onkeydown = e => {
  // Some Chinese IMEs send the commit key after compositionend with keyCode 229.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (!e.repeat) submit();
};
function refitNames() {
  fitBadges();
  fitPanelNames();
  if (!$('picker').hidden) fitHardware();
  if (!$('sharePanel').hidden) refreshShareInfo();
}
function receive(event,data) {
  if (event === 'displayScale') requestAnimationFrame(applyCornerMasks);
  if (event === 'chat') setChatOpen(data);
  if (event === 'chatFailed') showNotice('对话窗口未能打开 请重试');
  if (event === 'update') renderUpdate(data);
  if (event === 'state') { revision++; update(data); }
  if (!chatWindow && event === 'memoryPressure') {
    revision++;
    state.memoryPressure=data;
    checkMemoryWarning();
  }
  if (!chatWindow && event === 'apiGenerating') {
    revision++;
    state.apiGenerating=data;
    renderActivity();
  }
  if (event === (state.unifiedAccess ? 'oneShareDevices' : 'shareDevices')) {
    revision++;
    state[event]=data;
    if (!$('sharePanel').hidden) renderShare();
  }
  if (chatWindow && event === 'reply' && state.generating && data.replyId === state.replyId) {
    const turn = state.turns.at(-1);
    if (turn?.role !== 'assistant') return;
    // An intervening state snapshot can already contain part of the pending text.
    const from=turn.content.length, seen=from-data.offset;
    if (seen < 0 || seen >= data.text.length) return;
    turn.content += data.text.slice(seen);
    revision++;
    if (chatOpen) transcript.append(state.turns,from);
  }
  const panel=event==='browse' ? openPicker : event==='sharePanel' ? openShare : event==='usagePanel' ? openUsage : null;
  if (panel) {
    if (updateDialog.open) deferredPanel=panel;
    else panel();
  }
  if (event === 'usageChanged' && usageVisible()) loadUsage();
}
let modelDisplay;
if (chatWindow) {
  document.title='Glimmer · 本地对话';
  // Minimizing or hiding the parent does not collapse the chat window.
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden && previewID) $('previewVideo').pause();
  });
  $('titlebar').hidden=$('homeViewport').hidden=true;
  const viewport=$('turns');
  let oldHeight=0;
  new ResizeObserver(()=>{
    if (chatOpen && oldHeight && viewport.scrollTop+oldHeight>=viewport.scrollHeight-1) {
      viewport.scrollTop=viewport.scrollHeight;
      trackScrollEntries(viewport);
    }
    oldHeight=viewport.clientHeight;
    if (chatOpen) transcript.refresh();
  }).observe(viewport);
  document.fonts.ready.then(()=>{if (chatOpen) transcript.refresh();});
  setChatOpen(true);
  api.on(receive);
  invoke('state');
} else {
  trackScrollEntries($('homeViewport'));
  // Covered panels stay mounted. Resume from the original start, not the previous tick.
  const homeObserver=new MutationObserver(syncHomeActivity);
  homeObserver.observe($('main'),{attributeFilter:['inert']});
  homeObserver.observe($('shortcuts'),{attributeFilter:['hidden']});
  document.addEventListener('visibilitychange',syncHomeActivity);
  syncHomeActivity();
  new ResizeObserver(refitNames).observe($('badges'));
  document.fonts.ready.then(refitNames);
  document.addEventListener('visibilitychange',refreshShareInfo);
  document.addEventListener('visibilitychange',watchUsage);
  document.addEventListener('visibilitychange',checkMemoryWarning);
  updateDialog.addEventListener('close',checkMemoryWarning);
  const rulesReady=api.window('modelRules').then(rules=>{
    modelDisplay=createModelDisplay(rules);
  });
  api.on((event,data)=>{
    if (modelDisplay) receive(event,data);
    else rulesReady.then(()=>receive(event,data)).catch(failure);
  });
  command('chat').then(open=>{ if (typeof open==='boolean') setChatOpen(open); });
  rulesReady.then(()=>{
    watchUsage();
    return invoke('initialize');
  }).catch(failure);
}
