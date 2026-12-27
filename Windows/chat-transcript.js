'use strict';

function createChatTranscript({viewport,log,node,imageBubble,thumbnails,trackScrollEntries}) {
  // Append in place to preserve text selections and indentation across token boundaries.
  function setChatText(el,text,from) {
    if (!from) el.replaceChildren();
    const append=chunk=>{
      if (!chunk) return;
      if (el.lastChild?.nodeType===Node.TEXT_NODE) el.lastChild.appendData(chunk);
      else el.append(chunk);
    };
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

  function sameTurn(old,next) {
    return old.role===next.role && old.content===next.content && old.imageID===next.imageID &&
      old.imageIDs?.join()===next.imageIDs?.join();
  }

  // Even a small upward scroll is a request to stay put during generation.
  const atEnd=()=>viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop<=1;
  let frame,followAt,measuredTop;
  function refresh() {
    if (frame) return;
    frame=requestAnimationFrame(()=>{
      frame=null;
      const top=followAt;
      followAt=undefined;
      if (!viewport.clientHeight) return;
      // Keep the reader's position if they scrolled between tokens and the next paint.
      if (top!=null && viewport.scrollTop===top) {
        viewport.scrollTop=viewport.scrollHeight;
        trackScrollEntries(viewport);
      }
      measureWraps();
    });
  }
  viewport.addEventListener('scroll',()=>{
    if (viewport.scrollTop!==measuredTop && viewport.clientHeight) refresh();
  });
  function measureWraps() {
    const range=document.createRange(), wrapped=new Highlight();
    const top=measuredTop=viewport.scrollTop, bottom=top+viewport.clientHeight;
    for (const row of log.children) {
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
        // Start at a safe boundary before the visible part, keeping wrapped URLs intact.
        if (start) tokens.lastIndex=Math.max(data.lastIndexOf(' ',start-1),data.lastIndexOf('\n',start-1))+1;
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
  }
  function suspend() {
    if (frame) cancelAnimationFrame(frame);
    frame=followAt=measuredTop=undefined;
    viewport.onscroll=null;
    thumbnails.disconnect();
    CSS.highlights.delete('wrapped');
  }
  function clear() {
    suspend();
    log.replaceChildren();
  }
  function remove(row) {
    for (const img of row.querySelectorAll('img[data-id]')) thumbnails.unobserve(img);
    row.remove();
  }
  function append(turns,from) {
    const row=log.lastElementChild, turn=turns.at(-1);
    if (!row || row.turn.role!=='assistant' || row.turn.imageID || row.turn.content.length!==from)
      return render(turns);
    // Multiple chunks in one frame need only one scroll decision and one layout.
    if (followAt===undefined) followAt=atEnd() ? viewport.scrollTop:null;
    setChatText(row.lastElementChild,turn.content,from);
    row.turn.content=turn.content;
    refresh();
  }
  function render(turns) {
    let count=log.childElementCount, start=0;
    while (start<Math.min(count,turns.length) && sameTurn(log.children[start].turn,turns[start])) start++;
    if (start===count && start===turns.length) return;
    const stick=!count || (followAt!=null && viewport.scrollTop===followAt) || atEnd();
    // At the history limit a new turn displaces up to three rows (images, prompt, reply).
    if (!start && count===turns.length && count>3) {
      for (let drop=1;drop<=3;drop++) {
        let i=0;
        while (i<count-drop && sameTurn(log.children[i+drop].turn,turns[i])) i++;
        if (i!==count-drop) continue;
        for (let n=0;n<drop;n++) remove(log.firstElementChild);
        start=count=i;
        break;
      }
    }
    followAt=undefined;
    const last=turns[start];
    const stream=start===count-1 && last?.role==='assistant' && !last.imageID &&
      log.lastElementChild.turn.role==='assistant' && !log.lastElementChild.turn.imageID;
    while (log.childElementCount>start+Number(stream)) remove(log.lastElementChild);
    for (let i=start; i<turns.length; i++) {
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
      const row=log.children[i],bubble=row.lastElementChild;
      if (turn.imageID || turn.imageIDs) imageBubble(bubble,turn);
      else {
        const old=row.turn?.content, text=turn.content || '正在生成…';
        setChatText(bubble,text,old && text.startsWith(old) ? old.length : 0);
      }
      row.turn={...turn};
    }
    if (stick || last?.role==='user') {
      viewport.scrollTop = viewport.scrollHeight;
      trackScrollEntries(viewport);
    }
    refresh();
  }
  return {append,render,refresh,suspend,clear};
}
