'use strict';

// The picker and the main process must use the same resolution presets.
const imageSizeChoices=['512x512','1024x1024','1536x1536','768x1024','1024x768','1344x768','768x1344','1024x1536','1536x1024'];

// Display and search are derived locally. Engine IDs and persisted catalog entries stay raw.
function createModelDisplay(rules) {
  const spellings=new Map(rules.spellings.map(word=>[word.toLowerCase(),word]));
  const prefixes=rules.prefixes.map(([pattern,value])=>[new RegExp(pattern,'i'),value]);
  const capabilityOrder=rules.capabilityOrder;
  const capabilityAliases=new Map(rules.capabilities.map(([key,label])=>[key.toUpperCase(),label]));
  capabilityAliases.set('图像','视觉');
  const searchKey=value=>value.toLowerCase().replace(/[-_: ]/g,'');
  function displayTitle({name,modelName,badges=[],backend,format},labels=badges) {
      const fileName=name;
      name=modelName || name;
      const start=name.lastIndexOf('/')+1;
      const raw=name.slice(start).replace(/:latest$/i,'');
      const tags=labels.map(label=>label.replace(/^(poly|project|infer)(strata|maya|ssd)$/i,'$1-$2').replace(/^([2-8])bit$/i,'$1-bit')
          .split(/[-_ ]+/).filter(Boolean).map(RegExp.escape).join('[-_ ]?')).filter(Boolean).join('|');
      let text=raw;
      if (tags) text=text.replace(new RegExp('(?:^|[-_.: ])(?:'+tags+')(?=$|[-_.: ])','gi'),'').replace(/^[-_.: ]+|[-_.: ]+$/g,'');
      if (!text) return name;
      if (modelName && (backend==='GGUF' || format==='GGUF')) {
          const active=fileName.match(/^(.+\d[bmt])[-_: ]+(a\d+(?:\.\d+)?b)(?=$|[-_.: ])/i);
          if (active && searchKey(active[1])===searchKey(text)) text+='-'+active[2];
      }
      for (const [pattern,value] of prefixes) text=text.replace(pattern,value);
      // Format unfamiliar model slugs, leaving free-form aliases and mixed-case brands alone.
      const structured=/[-_:\d]/.test(text) || (text.includes(' ') && text===text.toLowerCase());
      return name.slice(0,start)+text.replace(/(^|[-_: ]+)([a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)(?=$|[-_: ])/g,(_,before,word)=>{
          const sep=!before ? '' : before.startsWith(' ') ? ' ':'-';
          if (/^(?:\d+x)?\d+(?:\.\d+)?[bmt]$/i.test(word)) return (sep?' ':'')+word.toUpperCase().replace('X','x');
          if (/^[rvkm]?\d+(?:\.\d+)*$/i.test(word)) return sep+word.toUpperCase();
          if (/^a\d+(?:\.\d+)?b$/i.test(word)) return (sep?'-':'')+word.toUpperCase();
          const key=word.toLowerCase();
          if (spellings.has(key)) return sep+spellings.get(key);
          const family=key.match(/^([a-z]+)(\d+(?:\.\d+)*)$/);
          if (family && spellings.has(family[1])) return sep+spellings.get(family[1])+family[2];
          if (structured && /^(?:[a-z]{2,}|[A-Z]{5,})(?:\d+(?:\.\d+)*)?$/.test(word)) return sep+key[0].toUpperCase()+key.slice(1);
          return before+word;
      });
  }
  function featureLabels(labels) {
    return [...new Set(labels.map(label=>label.trim().toUpperCase()).filter(label=>label && !/^\d+(?:[.,]\d+)?\s*[KMGT]I?B$/.test(label)))];
  }
  function modelDetails(m) {
    const tech=[m.backend];
    if (m.servicePort && (m.backend==='本机 API' || m.scoped)) tech.push('127.0.0.1:'+m.servicePort);
    const supported=new Set((m.capabilities || []).map(value=>capabilityAliases.get(value.toUpperCase()) || value.toUpperCase()));
    const labels=capabilityOrder.filter(value=>supported.delete(value));
    return [featureLabels([...tech,...m.badges]).join(' · '),[...labels,...supported].join(' · ') || '能力未标明'];
  }
  // Electron copies objects on each state update. Compare only fields used by the picker.
  const fields=['id','name','modelName','path','backend','format','servicePort','scoped'];
  const equalArray=(a,b)=>a===b || (Array.isArray(a) && a.length===b?.length && a.every((v,i)=>v===b[i]));
  function same(a,b) {
    return a===b || (fields.every(f=>a[f]===b[f]) &&
      equalArray(a.badges,b.badges) && equalArray(a.capabilities,b.capabilities));
  }
  function prepare(model) {
    const title=displayTitle(model);
    const [features,inputs]=modelDetails(model);
    const names=[title,model.name,model.modelName || ''];
    const text=[...names,features,inputs,...(model.capabilities || []),model.servicePort].join(' ').toLowerCase();
    return {model,title,features,inputs,keys:[...names,model.backend,...model.badges].map(searchKey),text};
  }
  let entries=[];
  function update(models) {
    let changed=models.length!==entries.length;
    const next=models.map((model,i)=>{
      if (entries[i] && same(entries[i].model,model)) return entries[i];
      changed=true;
      return prepare(model);
    });
    if (changed) entries=next;
    return changed;
  }
  function search(query) {
    const q=query.trim().toLowerCase(),key=searchKey(q);
    if (!q) return entries.slice();
    return entries.filter(row=>(key && row.keys.some(name=>name.includes(key))) || row.text.includes(q));
  }
  return {update,search,displayTitle,featureLabels,videoSizes:rules.videoSizes};
}
if (typeof module!=='undefined') module.exports={createModelDisplay,imageSizeChoices};
