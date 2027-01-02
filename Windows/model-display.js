'use strict';

// The picker and the main process must use the same resolution presets.
const imageSizeChoices=['512x512','1024x1024','1536x1536','768x1024','1024x768','1344x768','768x1344','1024x1536','1536x1024'];

function quantizationPattern(rules) {
  // Avoid treating a model version such as Q4.1 as the Q4 quantization.
  return '(?<![a-z0-9])(?:'+rules.quantization.join('|')+')(?![a-z0-9]|[.][0-9])';
}

// Never extract keywords from free text such as "[trial NVFP4]". A list must be entirely technical.
function groupMarkers(group,known) {
  // Keep "3.5 bit" together before splitting a list. A comma still separates two distinct words.
  const value=group.slice(1,-1).trim().replace(/([0-9])\s+bits?(?=$|[\s,，、·+|])/gi,'$1bit');
  if (known(value)) return [value];
  const parts=value.split(/[\s,，、·+|]+/).filter(Boolean);
  return parts.length>1 && parts.every(known) ? parts:[];
}
const markerGroups=/[-_.: ]?(\([^()]*\)|\[[^\[\]]*\]|（[^（）]*）|【[^【】]*】)/g;
function variantParts(name,quantization) {
  const at=name.lastIndexOf('@');
  if (at<=0) return [name,''];
  const suffix=name.slice(at+1);
  const base=name.slice(0,at);
  if (suffix.match(quantization)?.[0]===suffix) return [base+':'+suffix,''];
  // Custom aliases are opaque. Format a structured model prefix only.
  return /[-_: ]/.test(base) ? [base,name.slice(at)]:['',name];
}
function markerWords(leaf,known) {
  const words=new Set();
  const plain=leaf.toLowerCase().replace(markerGroups,(_,group)=>{
    for (const word of groupMarkers(group,known)) words.add(word);
    return ' ';
  });
  const normalized=plain.replace(/(?<![a-z0-9])(?:dflash[-_]2|eagle[-_]3)(?![a-z0-9]|\.\d)/g,word=>word.replace(/[-_]/,''));
  for (const word of normalized.split(/[-_: +]+|\.(?![0-9])/)) words.add(word);
  return words;
}

// Display and search are derived locally. Engine IDs and persisted catalog entries stay raw.
function createModelDisplay(rules) {
  const spellings=new Map(rules.spellings.map(word=>[word.toLowerCase(),word]));
  const prefixes=rules.prefixes.map(([pattern,value])=>[new RegExp(pattern,'i'),value]);
  const variants=new Map((rules.variantBadges || []).map(([label,...words])=>[label.toUpperCase(),words]));
  const ablation=new RegExp('^'+rules.ablationPattern+'$','i');
  const aliases=new Map();
  for (const [word,label] of Object.entries(rules.precisionAliases || {})) {
      aliases.set(label,[...(aliases.get(label) || []),word]);
  }
  const capabilityOrder=rules.capabilityOrder;
  const capabilityAliases=new Map(rules.capabilities.map(([key,label])=>[key.toUpperCase(),label]));
  capabilityAliases.set('图像','视觉');
  function capabilityLabel(value) {
    const key=value.toUpperCase();
    return capabilityAliases.get(key.replaceAll('-','_')) || key;
  }
  const searchKey=value=>value.toLowerCase().replace(/[-_: ]/g,'');
  const chatCapabilities=new Set([...capabilityOrder,'补全']);
  const chatOwners=new Set(['polystrata','projectmaya','inferssd','basaltada','mistralrs','splash']);
  function modelIcon(m) {
    if (!m) return 'box';
    if (m.imageMode) return m.imageMode==='video' ? 'video':'image';
    // Older catalogs may only have capability labels. Vision/video inputs do not imply generation.
    const caps=m.capabilities || [];
    if (caps.includes('文生视频') || caps.includes('图生视频')) return 'video';
    if (caps.includes('文生图') || caps.includes('图生图') || caps.includes('图像编辑') ||
        m.backend==='Diffusers' || m.backend==='SD.cpp') return 'image';
    // Backend and apiEngine are checked against the catalog allowlists before rendering.
    if ((m.backend && m.backend!=='本机 API') || m.apiEngine ||
        (typeof m.owner==='string' && chatOwners.has(searchKey(m.owner).replaceAll('.',''))) ||
        caps.some(value=>chatCapabilities.has(capabilityLabel(value)))) return 'square-text';
    return 'box';
  }
  const weightWidth=rules.weightWidth && new RegExp(rules.weightWidth,'i');
  // Do not treat activation precision, IQ/TQ format names or BPW as a weight-width alias.
  function precisionAliases(label) {
    const bits=weightWidth?.exec(label)?.[1];
    if (!bits || !quantization.test(label)) return [];
    const width=bits+'BIT';
    return label==='W4A16_NVFP4' || label==='W4A16_MXFP4' ? [width,label.slice(6)]:[width];
  }
  // Bound the cache even when engines report arbitrary sets of badges.
  const patternCache=new Map();
  function titlePatterns(labels) {
      if (!labels.length) return;
      const key=JSON.stringify(labels);
      if (patternCache.has(key)) return patternCache.get(key);
      const words=labels.flatMap(label=>{
          const fp=label.match(/^FP?(16|32)$/);
          if (fp) return ['F'+fp[1],'FP'+fp[1],'FLOAT'+fp[1]];
          if (/^[1-8]\.\d+bit$/i.test(label)) return [label,label+'s'];
          const alias=aliases.get(label.toUpperCase());
          if (alias) return [label,...alias];
          if (/^W[248]A(?:16|8|4)$/i.test(label)) return ['quantized.'+label,label];
          const pair=label.match(/^(AWQ|GPTQ|BNB|HQQ|EXL2)_(.+)$/i);
          if (pair) {
              const width=pair[2].match(/^(?:INT([2-8])|([2-8])BIT)$/);
              const bits=width && (width[1] || width[2]);
              return [label,pair[2]+'_'+pair[1],pair[1],pair[2],...(bits ? ['INT'+bits,bits+'BIT']:[])];
          }
          const short=compactBadge(label);
          return short!==label && short.endsWith('BIT') ? [label,short]:variants.get(label.toUpperCase()) || [label];
      });
      const tokens=words.concat(labels.flatMap(precisionAliases)).map(label=>label.replace(/^(poly|project|infer)(strata|maya|ssd)$/i,'$1-$2').replace(/(\d)(bits?)(?=$|_)/i,'$1-$2')
          .split(/[-_ ]+/).filter(Boolean).map(RegExp.escape).join('[-_ ]?')).filter(Boolean);
      if (words.includes('abliterated') && rules.ablationPattern) tokens.unshift(rules.ablationPattern);
      const tags=tokens.join('|');
      if (!tags) return;
      // A dot between digits is part of the value, even when metadata reports a different width.
      const patterns={plain:new RegExp('(?:^|[-_: +]|(?<![0-9])[.]|[.](?![0-9]))(?:'+tags+')(?=$|[-_: +]|[.](?![0-9]))','gi'),
          full:new RegExp('^(?:'+tags+')$','i')};
      if (patternCache.size>=128) patternCache.delete(patternCache.keys().next().value);
      patternCache.set(key,patterns);
      return patterns;
  }
  function displayTitle({name,modelName,badges=[],backend,format},labels=badges) {
      const fileName=name;
      name=modelName || name;
      const start=name.lastIndexOf('/')+1;
      let [raw,suffix]=variantParts(name.slice(start).replace(/:latest$/i,''),quantization);
      const container=raw.match(/\.(gguf|safetensors)$/i)?.[1].toUpperCase();
      if (container && labels.includes(container)) raw=raw.replace(/(?:-\d{5}-of-\d{5})?\.[^.]+$/i,'');
      let text=raw;
      const patterns=titlePatterns(labels);
      if (patterns) {
          const {plain,full}=patterns;
          let start=0;
          text='';
          for (const match of raw.matchAll(markerGroups)) {
              text+=raw.slice(start,match.index).replace(plain,'');
              if (!groupMarkers(match[1],value=>full.test(value)).length) text+=match[0];
              start=match.index+match[0].length;
          }
          text=(text+raw.slice(start).replace(plain,'')).replace(/^[-_.: +]+|[-_.: ]+$/g,'');
      }
      if (!text || (suffix && text===raw)) return name;
      if (modelName && (backend==='GGUF' || format==='GGUF')) {
          const active=fileName.match(/^(.+\d[bmt])[-_: ]+(a\d+(?:\.\d+)?b)(?=$|[-_.: ])/i);
          if (active && searchKey(active[1])===searchKey(text)) text+='-'+active[2];
      }
      for (const [pattern,value] of prefixes) text=text.replace(pattern,value);
      // Format unfamiliar model slugs, leaving free-form aliases and mixed-case brands alone.
      const structured=/[-_:\d]/.test(text) || (text.includes(' ') && text===text.toLowerCase());
      const groups=[...text.matchAll(markerGroups)];
      let groupIndex=0;
      return name.slice(0,start)+text.replace(/(^|[-_: ]+)([a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)(?=$|[-_: ])/g,(token,before,word,offset)=>{
          while (groupIndex<groups.length && groups[groupIndex].index+groups[groupIndex][0].length<=offset) groupIndex++;
          if (groups[groupIndex]?.index<=offset) return token;
          const sep=!before ? '' : before.startsWith(' ') ? ' ':'-';
          if (/^(?:\d+x)?\d+(?:\.\d+)?[bmt]$|^e\d+b$/i.test(word)) return (sep?' ':'')+word.toUpperCase().replace('X','x');
          if (/^[rvkm]?\d+(?:\.\d+)*$/i.test(word)) return sep+word.toUpperCase();
          if (/^a\d+(?:\.\d+)?b$/i.test(word)) return (sep?'-':'')+word.toUpperCase();
          const key=word.toLowerCase();
          if (spellings.has(key)) return sep+spellings.get(key);
          const family=key.match(/^([a-z]+)(\d+(?:\.\d+)*)$/);
          if (family && spellings.has(family[1])) return sep+spellings.get(family[1])+family[2];
          if (structured && /^(?:[a-z]{2,}|[A-Z]{5,})(?:\d+(?:\.\d+)*)?$/.test(word)) return sep+key[0].toUpperCase()+key.slice(1);
          return before+word;
      })+suffix;
  }
  function featureLabels(labels) {
    return [...new Set(labels.map(label=>label.trim().toUpperCase()).filter(label=>label && !/^\d+(?:[.,]\d+)?\s*[KMGT]I?B$/.test(label)))];
  }
  const quantization=new RegExp('^'+quantizationPattern(rules)+'$','i');
  function compactBadge(label) {
    if (!/^(?:UD[-_]|GSQ[-_]RCO[-_])?[IT]?Q[1-8]/.test(label) || !quantization.test(label)) return label;
    // Preserve IQ and TQ families. Only plain Q formats use a BIT caption.
    return label.replace(/([IT]?Q[1-8])(?:[-_].*)?$/,'$1').replaceAll('_','-').replace(/(^|-)Q([1-8])$/,'$1$2BIT');
  }
  function modelDetails(m) {
    const tech=[m.backend];
    if (m.backend==='本机 API' && m.badges[0]==='Splash') tech.unshift('Splash');
    if (m.servicePort && (m.backend==='本机 API' || m.scoped)) tech.push('127.0.0.1:'+m.servicePort);
    const supported=new Set((m.capabilities || []).filter(value=>!ablation.test(value)).map(capabilityLabel));
    for (const label of m.badges) {
      for (const word of variants.get(label.toUpperCase()) || []) supported.delete(word.toUpperCase());
    }
    const labels=capabilityOrder.filter(value=>supported.delete(value));
    return [featureLabels([...tech,...m.badges]).join(' · '),[...labels,...supported].join(' · ') || '能力未标明'];
  }
  // Electron copies objects on each state update. Compare only fields used by the picker.
  const fields=['id','name','modelName','path','backend','format','servicePort','scoped','imageMode','apiEngine','owner'];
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
    const tags=model.badges.map(searchKey);
    const keys=[...names,model.backend].map(searchKey).concat(tags);
    for (const full of model.badges) {
      keys.push(...precisionAliases(full).map(searchKey));
      const short=compactBadge(full);
      if (short!==full) keys.push(searchKey(short));
    }
    return {model,title,features,inputs,keys,tags,text};
  }
  let entries=[];
  function update(models) {
    let changed=models.length!==entries.length;
    let byID;
    const next=models.map((model,i)=>{
      if (entries[i] && same(entries[i].model,model)) return entries[i];
      changed=true;
      // An insertion or re-sort should not reformat every subsequent row.
      if (entries.length && model.id) {
        byID ??= new Map(entries.map(row=>[row.model.id,row]));
        const prior=byID.get(model.id);
        if (prior && same(prior.model,model)) return prior;
      }
      return prepare(model);
    });
    if (changed) entries=next;
    return changed;
  }
  function search(query,selectedID) {
    const q=query.normalize('NFKC').trim().toLowerCase().replace(/\b([1-8](?:\.\d+)?)\s*bits?\b/g,'$1bit');

    const terms=!q ? []:q.split(/[\s·]+/).filter(Boolean).map(word=>{
      const key=searchKey(word),alias=capabilityAliases.get(word.toUpperCase().replaceAll('-','_'));
      for (const [label,words] of variants) {
        if (words.includes(word)) {
          const tag=searchKey(label);
          return row=>row.keys.includes(tag);
        }
      }
      if (key==='dflash2' || key==='nvfp4') return row=>row.keys.includes(key);
      // Match families at the start of a label, so Q4 does not also select IQ4.
      if (/^[it]?q[1-8]/.test(key) && quantization.test(word)) {
        const prefixes=[key,'ud'+key,'gsqrco'+key];
        return row=>row.tags.some(value=>prefixes.some(prefix=>value.startsWith(prefix)));
      }
      if (/^[1-8](?:\.\d+)?bit$/.test(key)) return row=>row.keys.some(value=>value===key || value==='ud'+key || value==='gsqrco'+key);
      return row=>(key && row.keys.some(value=>value.includes(key))) ||
        row.text.includes(word) || (alias && row.inputs.includes(alias));
    });
    const matches=terms.length ? entries.filter(row=>terms.every(test=>test(row))):entries.slice();
    const selected=selectedID && matches.findIndex(row=>row.model.id===selectedID);
    if (selected>0) matches.unshift(matches.splice(selected,1)[0]);
    return matches;
  }
  return {update,search,displayTitle,featureLabels,compactBadge,capabilityLabel,modelIcon,videoSizes:rules.videoSizes};
}
if (typeof module!=='undefined') module.exports={createModelDisplay,markerWords,markerGroups,groupMarkers,variantParts,quantizationPattern,imageSizeChoices};
