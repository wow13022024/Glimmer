'use strict';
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
function setChatText(el,text) {
  // Append streaming text in place so incoming tokens don't clear a selection being copied.
  const old=el.textContent;
  if (old===text) return;
  let from=text.startsWith(old) ? old.length : 0;
  if (!from) el.replaceChildren();
  const append=chunk=>{
    if (!chunk) return;
    if (el.lastChild?.nodeType===Node.TEXT_NODE) el.lastChild.appendData(chunk);
    else el.append(chunk);
  };
  // Match from the incoming offset, including spaces continued from a previous token.
  const spaces=/(?:^|(?<= )) +/gm;
  spaces.lastIndex=from;
  let match;
  while ((match=spaces.exec(text))) {
    append(text.slice(from,match.index));
    if (el.lastChild?.classList?.contains('indent')) el.lastChild.firstChild.appendData(match[0]);
    else el.append(node('span','indent',match[0]));
    from=spaces.lastIndex;
  }
  append(text.slice(from));
}
// Only measure words that can be seen. A streaming response can span thousands of lines.
function visibleOffset(range,node,y) {
  // DOM ranges use character offsets in text and child indices in elements.
  let lo=0, hi=node.length ?? node.childNodes.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1;
    range.setStart(node,mid);
    range.setEnd(node,mid+1);
    if (range.getBoundingClientRect().bottom<y) lo=mid+1;
    else hi=mid;
  }
  return lo;
}
let wrapFrame;
function queueWrapCheck() {
  if (wrapFrame) return;
  wrapFrame=requestAnimationFrame(()=>{
    wrapFrame=null;
    const viewport=$('turns'), range=document.createRange(), wrapped=new Highlight();
    const top=viewport.scrollTop, bottom=top+viewport.clientHeight;
    for (const row of $('messages').children) {
      if (row.offsetTop>=bottom) break;
      if (row.offsetTop+row.offsetHeight<=top) continue;
      // Large code blocks have a separate node at every indentation.
      const el=row.lastElementChild, parts=el.childNodes;
      const first=parts.length>16 ? visibleOffset(range,el,0) : 0;
      const lastPart=parts.length>16 ? visibleOffset(range,el,innerHeight) : parts.length-1;
      for (let i=first;i<=lastPart && i<parts.length;i++) {
        const text=parts[i];
        if (text.nodeType!==Node.TEXT_NODE || text.length<2) continue;
        const start=text.length>1024 ? visibleOffset(range,text,0) : 0;
        const end=text.length>1024 ? visibleOffset(range,text,innerHeight) : text.length;
        const data=text.data, tokens=/[\p{Script=Latin}\p{N}_@#~./\\+-][\p{Script=Latin}\p{M}\p{N}_@#~./\\+?&%=:'-]*/gu;
        let match;
        while ((match=tokens.exec(data)) && match.index<=end) {
          if (tokens.lastIndex<=start || !/[\p{Script=Latin}\p{N}_]/u.test(match[0])) continue;
          // Trim terminal punctuation separately to avoid backtracking on long separators.
          let last=tokens.lastIndex;
          while (last>match.index && /[@#.+?&=:'-]/.test(data[last-1])) last--;
          if (last-match.index<2) continue;
          range.setStart(text,match.index);
          range.setEnd(text,last);
          const rects=range.getClientRects();
          if (rects.length>1 && rects[0].top!==rects[rects.length-1].top) wrapped.add(range.cloneRange());
        }
      }
    }
    // Native highlights leave text, selection, clipboard contents and wrapping untouched.
    CSS.highlights.set('wrapped',wrapped);
  });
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
let noticeTimer, noticeUntil, remaining, noticeSource;
function dismissNotice() {
  clearTimeout(noticeTimer);
  noticeSource = '';
  if (!notice.hidden) notice.hidden = true;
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
  button.onclick = async () => {
    const field = button.dataset.copy;
    const original = button.firstElementChild;
    if (!original || button.disabled) return;
    const local = field === 'localURL' || field === 'localAlias';
    const action = local ? 'localCopy' : button.closest('#unifiedFields') ? 'oneShareCopy' : 'shareCopy';
    const ok = await (field ? command(action,field) : command('copy',state.endpoint));
    if (button.disabled || button.firstElementChild !== original || button.closest('[hidden]')) return;
    if (!ok) {
      const keyError=field==='key' && (action==='oneShareCopy' ? state.oneShareKeyError : state.shareKeyError);
      showNotice(keyError || '复制失败 请重试');
      if (field) refreshShareInfo();
      return;
    }
    showFeedback(button);
  };
}
const drafts = new Map();
// A verified Ollama digest can identify the same conversation through a service or a disk scan.
const conversationId=selected=>selected?.conversationId ?? selected?.id;
let hasDraft = false;
function syncDraft() {
  const next = $('message').value.length>0 || drafts.size>0;
  if (next===hasDraft) return;
  hasDraft=next;
  command('chatDraft',next);
}
function updateChat(old) {
  const previous=conversationId(old.selected), current=conversationId(state.selected);
  if (previous!==current || old.selected?.id!==state.selected?.id || old.replyId!==state.replyId ||
      old.generating!==state.generating || old.phase!==state.phase) pointerAction=null;
  if (previous!==current) {
    const field=$('message');
    if (previous && field.value) drafts.set(previous,field.value);
    const draft=drafts.get(current) ?? '';
    drafts.delete(current);
    setInput(field,draft);
    $('messages').replaceChildren();
    dismissNotice();
  }
  renderChat();
  if (old.phase!=='ready' && state.phase==='ready') focusMessage();
  if (chatOpen && (old.generating || sending) && !state.generating && state.error && state.error!==old.error) showNotice(state.error);
}
function renderChat() {
  const log = $('messages'), viewport = $('turns');
  if (!chatOpen) return;
  const {turns} = state;
  const count = log.childElementCount;
  // Completed turns are immutable. Only the last reply can grow during streaming.
  if (count !== turns.length || (count && log.lastElementChild.textContent !== (turns.at(-1).content || '正在生成…'))) {
    const stick = count < turns.length || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 24;
    while (log.childElementCount > turns.length) log.lastElementChild.remove();
    for (let i = Math.max(0,count - 1); i < turns.length; i++) {
      const turn = turns[i];
      if (!log.children[i]) {
        const mine = turn.role==='user', row = node('div','turn');
        const avatar = new Image(32,32);
        avatar.src = mine ? 'UserAvatar.svg' : 'Icon.png';
        avatar.alt = mine ? '我' : 'Glimmer';
        avatar.draggable = false;
        row.append(avatar,node('div',mine ? 'bubble user' : 'bubble'));
        log.append(row);
      }
      setChatText(log.children[i].lastElementChild,turn.content || '正在生成…');
    }
    if (stick) {
      viewport.scrollTop = viewport.scrollHeight;
      trackScrollEntries(viewport);
    }
    queueWrapCheck();
  }
  $('message').toggleAttribute('disabled',state.phase !== 'ready');
  $('clear').toggleAttribute('disabled',state.generating || !turns.length);
  $('send').toggleAttribute('disabled',state.phase !== 'ready');
  setAttr($('send'),'aria-label',state.generating ? '停止生成' : '发送');
  use($('send'),state.generating ? 'stop' : 'send');
}
let runtimeTimer, runtimeStart;
function showRuntime(start) {
  if (start === runtimeStart) return;
  runtimeStart = start;
  clearTimeout(runtimeTimer);
  const el = $('runtime');
  el.hidden = !start;
  if (!start) return setText(el,'');
  function tick() {
    const elapsed = Math.max(0, Date.now() - start);
    const seconds = Math.floor(elapsed / 1000);
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    setText(el,parts.map(n => String(n).padStart(2,'0')).join(':'));
    runtimeTimer = setTimeout(tick,1000 - elapsed % 1000);
  }
  tick();
}
let stopTimer, retryTimer;
function renderPhase(retry = false) {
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
  showRuntime(phase === 'ready' && !state.borrowed && !rest ? state.readySince : null);
}
// Measure in the rendered font without changing the layout while trying candidates.
const titleMeasure=document.createElement('canvas').getContext('2d');
const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'});
function fitName(el,name) {
  if (!el.clientWidth || !name) return name;
  const style=getComputedStyle(el);
  titleMeasure.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily;
  titleMeasure.letterSpacing=style.letterSpacing;
  titleMeasure.wordSpacing=style.wordSpacing;
  const width=text=>titleMeasure.measureText(text).width;
  const icon=el.querySelector('img');
  const room=el.clientWidth-(icon ? icon.offsetWidth+parseFloat(getComputedStyle(icon).marginRight):0);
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
function fitPanelNames() {
  const labels=document.querySelectorAll('#items .details .title, #usageRows .usageRow[title] .usageName');
  const shown=Array.from(labels,el=>fitName(el,el.getAttribute('aria-label')));
  labels.forEach((el,i)=>{if (el.lastChild.data!==shown[i]) el.lastChild.data=shown[i];});
}
function fitBadges() {
  const row = $('badges');
  if (!row.dataset.content) return;
  const labels = modelDisplay.featureLabels(JSON.parse(row.dataset.content));
  const chips = labels.slice(0,3).map(value=>node('span','',value));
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
  const visible=chips.filter(chip=>chip.isConnected).map(chip=>chip.textContent);
  const name=state.selected ? modelDisplay.displayTitle(state.selected,visible):'选择本机模型';
  setAttr($('model'),'aria-label',name);
  setText($('model'),fitName($('model'),name));
}
function update(next) {
  const old = state;
  state = next;
  if (chatWindow) return updateChat(old);
  const listChanged=modelDisplay.update(state.models);
  setAttr($('close'),'aria-label',state.hideTrayIcon ? '关闭窗口并最小化到任务栏' : '关闭窗口');
  const {phase, selected, borrowed, actualContext, context, generating} = state;
  const off = phase === 'off';
  const ready = phase === 'ready';
  const changed = old.selected?.id !== selected?.id;
  renderPhase(!changed && old.phase === 'off' && !!old.error);
  $('model').toggleAttribute('disabled',!selectable());
  setAttr($('model'),'title',selected ? (selected.modelName || selected.name)+' · 选择模型' : '选择模型');
  const badges = selected?.badges || ['点击刷新查找本机模型'];
  if (changed || old.selected?.name !== selected?.name || old.selected?.modelName !== selected?.modelName ||
      old.selected?.backend !== selected?.backend || old.selected?.format !== selected?.format ||
      JSON.stringify(badges) !== $('badges').dataset.content) {
    $('badges').dataset.content = JSON.stringify(badges);
    fitBadges();
  }
  for (const button of document.querySelectorAll('.refresh')) {
    button.toggleAttribute('disabled',!off || generating || !!state.scanning);
    button.toggleAttribute('data-searching',!!state.scanning && !selected);
    setAttr(button,'aria-busy',String(!!state.scanning));
  }
  const engineContext=['本机 API','OpenVINO'].includes(selected?.backend);
  $('contextControl').toggleAttribute('hidden',Boolean(engineContext || borrowed || (actualContext && actualContext !== context*1024)));
  $('contextControl').toggleAttribute('disabled',!off || !selected);
  setAttr($('contextControl'),'aria-label','选择上下文，当前 '+contextLabel(context));
  if (!$('contextPicker').hidden) {
    if (!off || changed) closeContext();
    else if (old.selected?.maxContext !== selected?.maxContext || old.context !== context) openContext();
  }
  setContextValue($('contextText'),contextLabel(context));
  $('actual').toggleAttribute('hidden',!$('contextControl').hidden);
  setContextValue($('actual'),actualContext ? contextLabel(actualContext/1024) : engineContext ? '引擎管理' : '已有服务');
  copyLabel($('copy'),state.endpoint.replace(/^http:\/\//,''));
  if (state.unifiedAccess && state.oneShareError && state.oneShareError !== old.oneShareError) showNotice(state.oneShareError);
  else if (!state.unifiedAccess && state.shareError && state.shareError !== old.shareError) showNotice(state.shareError);
  else if (state.error && state.error !== old.error && !(chatOpen && old.generating)) showNotice(state.error);
  else if (changed && selected && state.memoryHint) showNotice(state.memoryHint);
  else if (changed || (ready && old.phase!==phase) ||
           (old.shareError && !state.shareError && noticeSource===old.shareError) ||
           (old.oneShareError && !state.oneShareError && noticeSource===old.oneShareError)) dismissNotice();
  $('chatToggle').toggleAttribute('disabled',!ready && !chatOpen);
  const usageChanged=changed || old.selected?.usageID!==selected?.usageID || old.selected?.modelName!==selected?.modelName;
  if (usageChanged) {
    usageTicket++;
    usageData=null;
    usageWarning='';
    $('refreshUsage').disabled=false;
  }
  if (usageVisible() && (usageChanged || old.scanning && !state.scanning)) {
    if (usageChanged) renderUsage();
    loadUsage();
  }
  if (!$('sharePanel').hidden) renderShare();
  if (!$('settingsPanel').hidden) renderSettings();
  if (changed || ['phase','endpoint','unifiedAccess','unifiedPort','shareURL','oneShareURL','shareModel','shareError','oneShareError']
      .some(key=>state[key]!==old[key])) refreshShareInfo();
  if (!$('picker').hidden) {
    if (!selectable()) closePicker();
    else if (changed || old.hardware!==state.hardware || old.memoryGB!==state.memoryGB || old.borrowed!==state.borrowed || listChanged || phase!==old.phase || JSON.stringify(state.folders)!==JSON.stringify(old.folders)) renderPicker();
    else if (old.scanning!==state.scanning) {
      const connect=$('items').querySelector('.connectLocal');
      if (connect) connect.disabled=state.scanning;
    }
  }
}
function renderPicker() {
  folders = folders && state.folders.length > 0;
  const off = state.phase === 'off';
  setText($('pickerTitle'),folders ? '模型目录' : '选择模型');
  $('count').hidden = folders;
  setText($('count').firstElementChild,String(state.models.length));
  $('foldersHelp').hidden = !folders;
  $('searchRow').hidden = folders;
  $('erase').hidden = !$('search').value;
  $('add').hidden = !off;
  $('manage').hidden = !off || !state.folders.length;
  setText($('manage'),folders ? '返回列表' : '管理目录');
  $('footer').querySelector('.refresh').hidden = !off;
  const hint = state.borrowed ? '切换时会断开连接，原模型继续运行' : '选择其他模型将停止当前模型并切换';
  const showHardware = off && !state.folders.length;
  setText($('infoText'), off ? (showHardware ? state.hardware || '' : '') : hint);
  setText($('infoMemory'), showHardware && state.memoryGB ? (state.hardware ? ' · ' : '') + state.memoryGB + ' GB' : '');
  $('info').title = $('info').textContent;
  if (folders) {
    $('items').replaceChildren(...state.folders.map(path => {
      const row = node('div','folder');
      const remove = node('button','','移除');
      row.title = path;
      remove.onclick = () => invoke('removeFolder',path);
      row.append(node('span','path',path),remove);
      return row;
    }));
  } else {
    const q = $('search').value.trim().toLowerCase();
    const port=Number(q.match(/^(?:http:\/\/)?(?:127\.0\.0\.1|localhost):(\d{1,5})(?:\/v1)?\/?$/)?.[1]);
    if (off && port>=1024 && port<=65535) {
      const row=node('button','entry connectLocal');
      const title=node('span','title','接入本机');
      row.append(icon('network'),title);
      row.disabled=state.scanning;
      row.onclick=async()=>{
        row.disabled=true;
        setText(title,'正在连接');
        const result=await invoke('addService',port);
        if ($('picker').hidden || folders || $('search').value.trim().toLowerCase()!==q) return;
        if (result?.addedService) {
          dismissNotice();
          setInput($('search'),'');
          renderPicker();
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
    const items = modelDisplay.search(q);
    const index = items.findIndex(row => row.model.id === state.selected?.id);
    if (index > 0) items.unshift(items.splice(index,1)[0]);
    const empty = state.models.length ? '没有匹配的模型' : '未发现可启动的本机模型';
    $('items').replaceChildren(...(items.length ? items.map(modelRow) : [node('div','empty',empty)]));
  }
  fitPanelNames();
  $('list').scrollTop = 0;
  trackScrollEntries($('list'));
}
function modelRow({model:m,title:name,features,inputs}) {
  const current = m.id === state.selected?.id;
  const row = node('button',current ? 'entry current' : 'entry');
  row.setAttribute('aria-pressed',String(current));
  row.title = m.path && m.backend!=='Strata' ? (m.modelName || m.name)+' · '+m.path:m.name;
  const box = node('span','cube');
  box.append(icon('cube'));
  const detail = node('span','details');
  const title=node('span','title',name);
  title.setAttribute('aria-label',title.textContent);
  detail.append(title,node('span','description features',features),node('span','description capabilities',inputs));
  row.setAttribute('aria-label',Array.from(detail.children,el=>el.textContent).join('，'));
  row.append(box,detail);
  if (current) row.append(icon('ok','check'));
  row.onclick = () => {
    if (!selectable()) return;
    closePicker();
    if (!current || state.autoConnect) invoke('select',m.id);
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
  $('list').onscroll=null;
  $('picker').hidden = true;
  $('main').inert = false;
  $('model').focus({preventScroll:true});
}
function focusMessage() {
  if (chatOpen && !$('message').disabled) $('message').focus({preventScroll:true});
}
function returnHome() {
  $('appIcon').focus({preventScroll:true});
}
function setShortcuts(open) {
  if (!open && !$('settingsPanel').hidden) closeSettings(false);
  if (!open && !$('aboutPanel').hidden) closeAbout(false);
  if ($('shortcuts').hidden===!open) return;
  $('status').hidden=open;
  $('shortcuts').hidden=$('dismissShortcuts').hidden=$('showSettings').hidden=$('showAbout').hidden=!open;
  $('appIcon').setAttribute('aria-expanded',String(open));
  $('appIcon').setAttribute('aria-label',open ? '返回主界面':'选择界面');
  $('appIcon').title=open ? '返回主界面':'功能';
  if (open) showPageEntries($('shortcuts'));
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
  const info=await command('about');
  if (!info || $('shortcuts').hidden) return;
  setText($('aboutVersion'),info.version ? '版本 '+info.version:'开发版');
  setText($('projectAddress').querySelector('span'),info.project.replace(/^https:\/\//,''));
  $('projectAddress').title=$('openProject').title=info.project;
  $('openFeedback').title=info.feedback;
  setShortcuts(false);
  $('main').inert=true;
  $('aboutPanel').hidden=false;
  $('dismissAbout').focus({preventScroll:true});
};
function showTea(open) {
  $('aboutContent').hidden=open;
  $('teaContent').hidden=!open;
  setText($('aboutTitle'),open ? '请我喝茶':'关于软件');
  setAttr($('dismissAbout'),'aria-label',open ? '返回关于软件':'返回功能');
  $('aboutPanel').scrollTop=0;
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
mailButton.onkeydown=e=>{
  if (e.key==='Enter' && e.repeat) e.preventDefault();
};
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
  finishSwitchDrag(false);
  clearFeedback();
  settingsTop=$('settingRows').scrollTop;
  $('settingRows').hidden=$('checkUpdates').hidden=true;
  idleOptions.hidden=false;
  setText($('settingsTitle'),$('idleTitle').textContent);
  setAttr($('dismissSettings'),'aria-label','返回设置');
  renderSettings();
  const target=idleOptions.querySelector('[aria-pressed="true"]') || $('dismissSettings');
  target.focus({preventScroll:true});
  target.scrollIntoView({block:'nearest'});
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
  finishSwitchDrag(false);
  clearFeedback();
  if (!idleOptions.hidden) {
    idleOptions.hidden=true;
    $('settingRows').hidden=$('checkUpdates').hidden=false;
    setText($('settingsTitle'),'设置');
    setAttr($('dismissSettings'),'aria-label','返回功能');
    if (back) {
      showPageEntries($('settingRows'),$('settingRows'),settingsTop);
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
let deferredUpdate;
function renderUpdate(data) {
  const {phase,version,progress,message}=data;
  deferredUpdate=null;
  $('checkUpdates').disabled=phase==='checking';
  setAttr($('checkUpdates'),'aria-busy',String(phase==='checking'));
  if (phase==='checking') return;
  if (!['available','downloading','installing'].includes(phase)) {
    updateDialog.close();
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
  if (!updateDialog.open) updateDialog.showModal();
}
document.addEventListener('focusout',()=>{
  if (deferredUpdate) requestAnimationFrame(()=>{if (deferredUpdate) renderUpdate(deferredUpdate);});
});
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
  if (state.phase !== 'ready') return '等待模型启动';
  if (!active) return (one ? state.oneShareError : state.shareError) ? '共享已暂停' : '正在开启共享';
  if (state.waking) return '正在唤醒模型';
  return state.sleeping ? '模型已休眠 请求时唤醒' : '等待设备接入';
}
// Keep connection details available without starting a listener or reading a secret.
copyLabel($('unifiedAlias'),$('unifiedTitle').textContent);
for (const key of document.querySelectorAll('[data-copy="key"]')) copyLabel(key,'••••••••••••');
let shareInfoTimer,shareInfoTicket=0;
async function refreshShareInfo() {
  clearTimeout(shareInfoTimer);
  const ticket=++shareInfoTicket;
  if (document.hidden || $('sharePanel').hidden) return;
  const one=state.unifiedAccess;
  const info=await command('shareInfo');
  if (ticket!==shareInfoTicket) return;
  shareInfoTimer=setTimeout(refreshShareInfo,5000);
  if (!info) return;
  const address=one ? $('unifiedShareURL') : $('shareURL');
  const url=one ? info.oneShareURL : info.shareURL;
  address.toggleAttribute('disabled',!url);
  copyLabel(address,url || '未连接局域网');
  setAttr(address,'title',url);
  if (one) {
    copyLabel($('unifiedURL'),info.localURL);
  } else {
    const model=$('shareModel');
    model.toggleAttribute('disabled',!info.shareModel);
    copyLabel(model,fitName(model,info.shareModel) || '未选择模型');
    setAttr(model,'aria-description',info.shareModel);
    setAttr(model,'title',info.shareModel);
  }
}
function renderShare() {
  const one=Boolean(state.unifiedAccess);
  if ($('shareFields').hidden!==one) {
    clearFeedback();
    if (switchDrag?.button===shareToggle) finishSwitchDrag(false);
    $('shareFields').hidden=one;
    $('unifiedFields').hidden=!one;
  }
  setAttr($('shareReset'),'aria-description',one ? '重置 Glimmer One 的访问密钥' : '重置网络共享的访问密钥');
  setAttr(shareToggle,'aria-description',one ? '关闭后仍可在本机使用 Glimmer One' : '仅共享选中的模型');
  const enabled = shareIntent?.one===one ? shareIntent.enabled : shareEnabled();
  const busy = one ? state.oneShareBusy : state.shareBusy;
  const active = enabled && state.phase === 'ready' && (one ? state.oneSharing : state.sharing) && !busy;
  shareToggle.toggleAttribute('disabled',(!one && !state.selected) || (busy && shareIntent === null));
  if (switchDrag?.button === shareToggle && (shareToggle.disabled || switchDrag.model !== state.selected?.id ||
      switchDrag.enabled !== shareEnabled())) finishSwitchDrag(false);
  setAttr(shareToggle,'aria-checked',String(enabled));
  shareToggle.classList.toggle('active',Boolean(active));
  setText($('shareStatus'),shareStatus(enabled,active));
}
let usagePeriod=0, usageData, usageTicket=0, usageTimer, usagePainted, usageWarning='';
const usageVisible=()=>!document.hidden && !$('usagePanel').hidden;
const usageKey=()=>JSON.stringify([state.selected?.id,state.selected?.modelName,state.selected?.badges,usagePeriod,
  usageData?.periods[usagePeriod],usageData?.failed,usageData?.unavailable]);
const number=new Intl.NumberFormat('zh-CN');
const precision={minimumFractionDigits:2,maximumFractionDigits:2};
const compactCalls=new Intl.NumberFormat('zh-CN',{...precision,notation:'compact'});
const scientific=new Intl.NumberFormat('zh-CN',{...precision,notation:'scientific'});
const quantity=new Intl.NumberFormat('zh-CN',precision);
const display=n=>number.format(n);
const sum=v=>v.input+v.output+v.cache;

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
  const unknown=count.calls && !count.reported;
  // Promote before rounding would show 1,000.00 M/B or six integer digits in T.
  const [unit,divisor]=n>=999_995_000_000 ? ['T',1e12] : n>=999_995_000 ? ['B',1e9] : ['M',1e6];
  const value=n/divisor;
  const text=(value>=99_999.995 ? scientific:quantity).format(value);
  const headline=el.id==='tokenSum';
  if (headline) setText($('tokenUnit'),unit+' Token');
  const exact=unknown ? '未返回 Token 数':display(n)+' Token';
  setAttr(el,'title',exact);
  setAttr(el,'aria-description',exact);
  if (headline || unknown) setText(el,unknown ? '—':text);
  else if (el.textContent!==text+' '+unit) el.replaceChildren(text,node('i','usageUnit',' '+unit));
  return el;
}
function renderUsageRing(total) {
  const tokens=sum(total);
  const perimeter=67*Math.PI, unit=100/perimeter, minimum=7+3;
  const parts=['input','output','cache'].map(key=>tokens ? perimeter*total[key]/tokens : 0);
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
  parts.forEach((length,i)=>{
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
  tokenValue($('tokenSum'),total);
  setAttr($('usageDial'),'aria-label','用量分布，'+display(total.calls)+' 次调用');
  renderUsageRing(total);
  const estimate=openCode.timedTokens>0 || usageData?.periods[usagePeriod]?.estimated===true;
  setText($('speedMark'),total.seconds ? (estimate?'≈':''):'—');
  const speed=total.seconds ? total.timedTokens/total.seconds:null;
  setText($('usageSpeed'),speed===null ? '' : speed>=1e10 ? scientific.format(speed):speed.toFixed(1));
  $('usageSpeed').parentElement.title=estimate ? '平均生成速度，含按流式输出时间估算的结果':'平均生成速度，仅统计有生成时长的请求';
  for (const key of ['input','output','cache']) tokenValue($(key+'Sum'),total,key);
  const list=document.createDocumentFragment();
  function row(symbol,title,count) {
    const el=node('div','usageRow');
    el.classList.toggle('inactive',!count.calls);
    const label=node('span','usageName');
    const image = node('img','');
    image.alt = '';
    image.src = 'Lucide/'+symbol+'.svg';
    label.append(image,document.createTextNode(title));
    const n=count.calls;
    const calls=node('span','',n<1e8 ? display(n).padStart(2,'0'):(n>=1e15 ? scientific:compactCalls).format(n));
    calls.title=display(n)+' 次调用';
    calls.setAttribute('aria-label',calls.title);
    el.append(label,calls,tokenValue(node('span',''),count));
    list.append(el);
    return el;
  }
  if (total.reported<total.calls) {
    const missing=total.calls-total.reported;
    list.append(node('div','usageNotice','有 '+(missing>=1e15 ? scientific.format(missing):display(missing))+' 次调用未返回 Token 数'));
  }
  row('monitor','本机',local);
  row('globe','网络',lan);
  list.append(node('div','line'));
  if (state.selected) {
    const name=modelDisplay.displayTitle(state.selected);
    const entry=row('box',name,total);
    entry.title=state.selected.modelName || state.selected.name;
    entry.firstChild.setAttribute('aria-label',name);
  }
  else list.append(node('div','usageEmpty','未选择模型'));
  $('usageRows').replaceChildren(list);
  fitPanelNames();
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
  $('usageRows').scrollTop=0;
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
  $('usageRows').scrollTop=0;
  renderUsage();
}
function settlePeriod() {
  clearTimeout(periodTimer);
  periodBar.classList.remove('pressing','scrubbing');
  positionPeriod(usagePeriod);
}
function finishPeriod(immediate=false) {
  const press=periodPress;
  periodPress=null;
  if (press) {
    if (periodBar.hasPointerCapture(press.id)) periodBar.releasePointerCapture(press.id);
    choosePeriod(press.target);
    if (!immediate && !press.drag && performance.now()-press.time<280) {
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
  if (periodPress?.id===e.pointerId && e.pointerType==='mouse' && !(e.buttons&1)) finishPeriod();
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
let sending = false;
async function submit() {
  if (state.phase !== 'ready' || state.generating || sending) return;
  const field = $('message'), draft = field.value, text = draft.trim();
  if (!text) return;
  const model = conversationId(state.selected), count = state.turns.length;
  setInput(field,'');
  sending = true;
  try {
    const result=await invoke('send',text);
    // A model switch can arrive before a rejected or cancelled send returns.
    if (conversationId(state.selected)===model) {
      if (!field.value && (state.turns.length===count || result?.chatStale || result?.chatRolledBack)) setInput(field,draft);
    } else if (model && !drafts.has(model) && (result?.chatStale || result?.chatRolledBack)) {
      drafts.set(model,draft);
      syncDraft();
    }
  }
  finally { sending = false; }
}
$('model').onclick = openPicker;
$('dismiss').onclick = closePicker;
for (const field of [$('message'),$('search')]) field.addEventListener('input',()=>trackInput(field));
$('search').oninput = renderPicker;
$('erase').onclick = () => { setInput($('search'),''); renderPicker(); $('search').focus(); };
$('manage').onclick = () => { folders = !folders; renderPicker(); };
$('add').onclick = async () => {
  const path = await command('folder');
  if (!path) return;
  setInput($('search'),'');
  await invoke('addFolder',path);
  if (!$('picker').hidden) renderPicker();
};
document.addEventListener('keydown',e => {
  if (e.isComposing || e.keyCode === 229 || updateDialog.open) return;
  if (chatWindow) {
    if (e.key==='Escape') { e.preventDefault(); command('chat',false); }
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
  const rows = [...document.querySelectorAll(shortcuts ? '#shortcuts button' : sizes ? '#sizes button' : '#list .entry')];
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
      target.focus({preventScroll:true});
      target.scrollIntoView({block:'nearest'});
      return;
    }
    const next = i < 0 ? (down ? 0 : rows.length-1) : (i + (down ? 1 : -1) + rows.length) % rows.length;
    rows[next].focus();
  }
});
$('minimize').onclick = () => command('minimize');
$('close').onclick = () => command('close');
function closeContext() {
  $('contextPicker').hidden = true;
  $('main').inert = false;
  $('contextControl').focus({preventScroll:true});
}
$('dismissContext').onclick = closeContext;
$('contextControl').onclick = openContext;
function openContext() {
  if (state.phase !== 'off' || !state.selected) return;
  const options = state.contextOptions;
  const captions = ['最小档位','轻量档位','标准档位','扩展档位','加长档位','超长档位','超大档位'];
  const limit=state.selected.maxContext;
  $('contextLimit').hidden=!limit;
  setContextValue($('contextLimitValue'),limit ? contextLabel(limit/1024) : '');
  $('contextGrid').replaceChildren(...options.map((size,index) => {
    const depth=Math.min(index+1,8);
    const label=limit && index===options.length-1 ? '最大档位' : captions[Math.min(index,captions.length-1)];
    const current = state.context === size;
    const row = node('button','glass');
    row.setAttribute('aria-pressed',String(current));
    row.setAttribute('aria-label',contextLabel(size)+' '+label);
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
    setContextValue(digits,contextLabel(size));
    caption.append(digits,node('span','',label));
    row.append(stack,caption);
    if (current) row.append(icon('ok','check'));
    row.onclick = () => {
      closeContext();
      if (!current && state.phase === 'off') invoke('context',size);
    };
    return row;
  }));
  $('main').inert = true;
  $('contextPicker').hidden = false;
  $('sizes').scrollTop=0;
  const current=$('sizes').querySelector('[aria-pressed="true"]');
  current?.focus({preventScroll:true});
  current?.scrollIntoView({block:'nearest'});
}
function showPageEntries(grid,list=grid,top=0) {
  // A rapid return can reuse rows still animating from the previous scroll.
  for (const motion of list.getAnimations({subtree:true})) {
    if (motion.id==='scroll-entry') motion.cancel();
  }
  grid.scrollTop=top;
  trackScrollEntries(grid,list);
}
function trackScrollEntries(grid,list=grid.firstElementChild) {
  // Sample only after the selected row has been positioned. Layout offsets ignore the animation itself.
  let y=grid.scrollTop, at=0, speed=0;
  grid.onscroll=()=>{
    const previous=y;
    y=grid.scrollTop;
    if (previous===y) return;
    const height=grid.clientHeight;
    if (!height) return;
    const distance=Math.abs(y-previous)/height;
    const now=performance.now(), elapsed=Math.max(1,now-at);
    // Smooth the number of viewports per second over 150 ms, resetting between gestures.
    speed=elapsed>120 ? distance/.15 : speed+(distance*1000/elapsed-speed)*-Math.expm1(-elapsed/150);
    at=now;
    const fast=speed>=2;
    for (const card of list.children) {
      const top=card.offsetTop, bottom=top+card.offsetHeight;
      if (bottom<=y || top>=y+height) {
        for (const motion of card.getAnimations()) motion.cancel();
      } else if (bottom<=previous || top>=previous+height) {
        const frames=fast ? [{opacity:.8},{opacity:1,offset:.35},{opacity:1}] :
          [{opacity:0,transform:y>previous ? 'translateY(16px)' : 'translateY(-16px)'},{opacity:1,transform:'none'}];
        card.animate(frames,{id:'scroll-entry',duration:fast ? 100:300,easing:'ease-out',fill:'backwards'});
      } else if (fast) {
        for (const motion of card.getAnimations()) {
          if (motion.effect.getTiming().duration>100) motion.updatePlaybackRate(10);
        }
      }
    }
  };
}
function spinRefresh(button) {
  button.querySelector('svg').animate([{transform:'rotate(0turn)'},{transform:'rotate(1turn)'}],{duration:480,easing:'ease-in-out'});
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
    $('chatToggle').toggleAttribute('disabled',!visible && state.phase !== 'ready');
    setText($('chatToggle').querySelector('span'),visible ? '收起' : '对话');
    return;
  }
  $('chat').hidden=!visible;
  if (visible) {
    renderChat();
    focusMessage();
    showPageEntries($('turns'),$('messages'),$('turns').scrollHeight);
    queueWrapCheck();
  } else $('turns').onscroll=null;
}
$('chatToggle').onclick = () => command('chat',!chatOpen);
$('dismissChat').onclick = () => command('chat',false);
$('composer').onclick = e => {
  if (e.target === $('composer')) focusMessage();
};
// Capture the intent before a response can change the button under a pressed pointer.
let pointerAction;
$('clear').onpointerdown = () => { pointerAction='clear'; };
$('clear').onclick = e => {
  if (e.detail && pointerAction!=='clear') return;
  focusMessage();
  invoke('clear');
};
$('send').onpointerdown = () => { pointerAction = state.generating ? 'cancel' : 'send'; };
$('send').onclick = e => {
  focusMessage();
  const action = state.generating ? 'cancel' : 'send';
  if (e.detail > 1 || (e.detail && action !== pointerAction)) return;
  if (action === 'cancel') invoke('cancel');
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
  if (!$('sharePanel').hidden) refreshShareInfo();
}
function receive(event,data) {
  if (event === 'chat') setChatOpen(data);
  if (event === 'chatNoSpace') showNotice('请上移主窗口以显示对话');
  if (event === 'chatFailed') showNotice('对话窗口未能打开 请重试');
  if (event === 'update') renderUpdate(data);
  if (event === 'state') { revision++; update(data); }
  if (event === (state.unifiedAccess ? 'oneShareDevices' : 'shareDevices')) {
    revision++;
    state[event]=data;
    if (!$('sharePanel').hidden) renderShare();
  }
  if (chatWindow && event === 'reply' && state.generating && data.replyId === state.replyId) {
    const turn = state.turns.at(-1);
    if (turn?.role !== 'assistant') return;
    // An intervening state snapshot can already contain part of the pending text.
    const seen = turn.content.length - data.offset;
    if (seen < 0 || seen >= data.text.length) return;
    turn.content += data.text.slice(seen);
    revision++;
    renderChat();
  }
  if (event === 'browse') openPicker();
  if (event === 'sharePanel') openShare();
  if (event === 'usagePanel') openUsage();
  if (event === 'usageChanged' && usageVisible()) loadUsage();
}
let modelDisplay;
if (chatWindow) {
  document.title='Glimmer · 本地对话';
  $('titlebar').hidden=$('homeViewport').hidden=true;
  const viewport=$('turns');
  let oldHeight=0;
  viewport.addEventListener('scroll',queueWrapCheck);
  new ResizeObserver(()=>{
    if (chatOpen && oldHeight && viewport.scrollTop+oldHeight>=viewport.scrollHeight-1) {
      viewport.scrollTop=viewport.scrollHeight;
      trackScrollEntries(viewport);
    }
    oldHeight=viewport.clientHeight;
    queueWrapCheck();
  }).observe(viewport);
  document.fonts.ready.then(queueWrapCheck);
  setChatOpen(true);
  api.on(receive);
  invoke('state');
} else {
  new ResizeObserver(refitNames).observe($('badges'));
  document.fonts.ready.then(refitNames);
  document.addEventListener('visibilitychange',refreshShareInfo);
  document.addEventListener('visibilitychange',watchUsage);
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
