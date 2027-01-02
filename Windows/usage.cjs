'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {Worker,workerData,parentPort,isMainThread}=require('node:worker_threads');

// Keep paths out of the usage log, even for files sharing a display name.
const modelKey=item=>createHash('sha256').update(item.usageID || item.id).digest('base64');
const empty=()=>({calls:0,reported:0,input:0,output:0,cache:0,timedTokens:0,seconds:0});
const valid=n=>Number.isInteger(n) && n>=0 && n<=0x7fffffff;
const positive=n=>Number.isFinite(n) && n>0;
const text=value=>typeof value==='string' && value.length>0;
const object=value=>value!=null && typeof value==='object' && !Array.isArray(value);
// Only visible text belongs in the transcript, never reasoning, tool arguments or media.
function partText(part) {
    if (typeof part==='string') return part;
    if (!part || ![undefined,'text','output_text','refusal'].includes(part.type)) return '';
    return text(part.text) ? part.text : text(part.refusal) ? part.refusal : '';
}
const hasDelta=delta=>delta && (text(delta.content) || text(delta.refusal) ||
    (Array.isArray(delta.content) && delta.content.some(partText)) || text(delta.reasoning_content) || text(delta.reasoning) ||
    text(delta.thinking) || text(delta.function_call?.arguments) ||
    (Array.isArray(delta.tool_calls) && delta.tool_calls.some(call=>text(call?.function?.arguments))));
function responseCounts(obj) {
    const meter=new ReplyUsage();
    meter.update(obj);
    return meter.result();
}

// A Responses wrapper and its payload describe one event. Resolve aliases before comparing it to prior progress.
function replyMetrics(outer,inner) {
    if (inner==null || outer==null) return inner ?? outer;
    const prompt=[outer.prompt_tokens,outer.input_tokens].find(valid);
    const output=[outer.completion_tokens,outer.output_tokens].find(valid);
    const input=[inner.prompt_tokens,inner.input_tokens,prompt].find(valid);
    const generated=[inner.completion_tokens,inner.output_tokens,output].find(valid);
    const sameInput=prompt==null || prompt===input,sameOutput=output==null || output===generated;
    const cached=[inner.prompt_tokens_details?.cached_tokens,inner.input_tokens_details?.cached_tokens];
    if (sameInput) cached.push(outer.prompt_tokens_details?.cached_tokens,outer.input_tokens_details?.cached_tokens);
    const hit=inner.prompt_cache_hit_tokens ?? (sameInput ? outer.prompt_cache_hit_tokens:undefined);
    return {
        input_tokens:input,output_tokens:generated,estimated:inner.estimated===true || outer.estimated===true,
        total_tokens:valid(inner.total_tokens) ? inner.total_tokens : sameInput && sameOutput ? outer.total_tokens:undefined,
        input_tokens_details:{cached_tokens:cached.find(valid) ?? cached.find(n=>n!==undefined)},
        prompt_cache_hit_tokens:hit,
        prompt_cache_miss_tokens:inner.prompt_cache_miss_tokens ?? (sameInput ? outer.prompt_cache_miss_tokens:undefined),
        total_completion_time_sec:inner.total_completion_time_sec ?? (sameOutput ? outer.total_completion_time_sec:undefined),
        avg_compl_tok_per_sec:inner.avg_compl_tok_per_sec ?? (sameOutput ? outer.avg_compl_tok_per_sec:undefined)
    };
}

// Media detail counts overlap the directional totals. Cache and reasoning are
// subsets, not extra input or output channels. Keep numeric fields only.
const mediaKeys=['text_tokens','image_tokens','audio_tokens','video_tokens'];
function mediaTokens(previous,...sources) {
    // Aliases in one event can be complementary. The inner response wins per channel.
    let changes;
    for (const details of sources) {
        if (!details || typeof details!=='object') continue;
        if (mediaKeys.some(k=>details[k]!=null && !valid(details[k]))) continue;
        for (const k of mediaKeys) {
            if (details[k]==null) continue;
            changes??={};
            changes[k]??=details[k];
        }
    }
    if (!changes) return;
    const counts={...previous,...changes};
    counts.total=mediaKeys.reduce((sum,k)=>sum+(counts[k] ?? 0),0);
    if (valid(counts.total)) return counts;
}

// Keep the most advanced other sample until an explicit count or total disambiguates the two.
function retainPrior(active,saved,incoming) {
    return active!=null && active!==incoming && (saved===incoming || active>=(saved ?? 0));
}

// Strata and llama.cpp can send timings and usage in separate events.
// Retain only numbers for one request. Never add snapshots of the same answer.
class ReplyUsage {
    static pairedInput(detail,hit,miss) {
        const cached=detail ?? hit;
        if (!valid(cached) || !valid(miss) || (valid(hit) && hit!==cached)) return;
        const input=cached+miss;
        if (valid(input)) return input;
    }
    static messageText(message) {
        const content=message?.content;
        const body=Array.isArray(content) ? content.map(partText).join('') : text(content) ? content : '';
        return text(message?.refusal) && !body.trim() ? message.refusal : body;
    }
    // Explicit details win. Validate a split hit/miss pair only once its input is known.
    cacheHits(prompt) {
        if (this.cacheDetail!=null && (prompt==null || this.cacheDetail<=prompt)) return this.cacheDetail;
        if (prompt!=null && this.cacheHit!=null && this.cacheMiss!=null && this.cacheHit+this.cacheMiss!==prompt) return;
        return this.cacheHit;
    }
    // Distinguish a reported zero from a missing cache breakdown.
    get explicitZeroCache() {return this.cacheHits(this.prompt)===0;}
    matchingBreakdown(prompt) {
        const matches=t=>t && (prompt==null || prompt===t.input+t.cache) &&
            (this.output==null || this.output===t.output) && (this.total==null || this.total===t.input+t.cache+t.output);
        const latest=matches(this.breakdown) ? this.breakdown:null;
        const saved=this.nextBreakdown;
        // A reported total can confirm a split only if that split is unambiguous.
        if (this.total!=null && matches(saved))
            return latest && latest.output!==saved.output ? null:latest ?? saved;
        // Without an explicit count, progress is cumulative only for the same prompt and cache.
        if (this.total==null && this.output==null && latest && saved && latest.input===saved.input &&
            latest.cache===saved.cache && saved.output>latest.output) return saved;
        return latest;
    }
    get engineCounts() {
        let prompt=this.prompt;
        // An explicit hit/miss pair takes priority over the timing snapshot.
        const paired=ReplyUsage.pairedInput(this.cacheDetail,this.cacheHit,this.cacheMiss);
        if (prompt==null && paired!=null && (this.total==null ||
            (this.output==null ? this.total>=paired:this.total===paired+this.output))) prompt=paired;
        const t=this.matchingBreakdown(prompt);
        if (prompt==null && t) prompt=t.input+t.cache;
        return {prompt,output:this.output ?? t?.output,cache:t?.cache ?? 0};
    }
    get counts() {
        let {prompt,output,cache}=this.engineCounts;
        // Apply these last, so even a late partial breakdown cannot replace a
        // native count. Conflicting breakdowns leave the total unassigned.
        if (this.mediaInput || this.mediaOutput) {
            const inputCount=prompt ?? this.mediaInput?.total,outputCount=output ?? this.mediaOutput?.total;
            if (this.total==null || (inputCount ?? 0)+(outputCount ?? 0)<=this.total) {
                prompt=inputCount;
                output=outputCount;
            }
        }
        if (prompt==null && output==null && this.total==null) return null;
        const cached=this.cacheHits(prompt);
        if (prompt!=null && cached<=prompt) cache=cached;
        const c={...empty(),calls:1,reported:1,input:(prompt ?? 0)-cache,cache,output:output ?? 0};
        if (prompt==null) c.missingInput=1;
        if (output==null) c.missingOutput=1;
        // A total is not evidence of how tokens were split.
        const known=c.input+c.output+c.cache;
        if (this.total>known) c.unassigned=this.total-known;
        return c;
    }
    static failureEvent(type) {
        return ['response.failed','response.cancelled','response.canceled','error'].includes(type);
    }
    // Inspect protocol envelopes only, never generated JSON, tool arguments or generic "code" fields.
    static errorEnvelope(obj) {
        const status=obj?.status_code;
        return obj?.object==='error' || (Number.isInteger(status) && status>=400 && status<600) ||
            (typeof status==='string' && /^[45][0-9]{2}$/.test(status));
    }
    static hasError(obj) {
        return ReplyUsage.errorEnvelope(obj) || (obj?.error!=null && obj.error!==false);
    }
    static failed(obj) {
        const errors=['failed','cancelled','canceled','error'];
        return ReplyUsage.hasError(obj) || ReplyUsage.hasError(obj.response) || errors.includes(obj.status) || errors.includes(obj.response?.status) ||
            errors.includes(obj.done_reason) || (Array.isArray(obj.choices) && obj.choices.some(c=>errors.includes(c?.finish_reason))) ||
            ReplyUsage.failureEvent(obj.type);
    }
    // The return value classifies the frame for delivery. Counters can stay unchanged on a timing-only event.
    update(obj,now=performance.now()) {
        if (text(obj?.response) || hasDelta(obj?.message) ||
            (Array.isArray(obj?.choices) && obj.choices.some(c=>text(c?.text) || hasDelta(c?.delta))) ||
            (text(obj?.delta) && /^response\.(?:output_text|refusal|reasoning_text|function_call_arguments)\.delta$/.test(obj.type))) {
            this.first??=now;
            this.last=now;
        }
        const outer=obj?.usage,inner=obj?.response?.usage;
        const usage=replyMetrics(outer,inner);
        const prompt=[usage?.prompt_tokens,usage?.input_tokens,obj?.prompt_eval_count].find(valid);
        const output=[usage?.completion_tokens,usage?.output_tokens,obj?.eval_count].find(valid);
        // Keep raw fields for stream filtering even when a count is invalid.
        const details=[usage?.prompt_tokens_details?.cached_tokens,usage?.input_tokens_details?.cached_tokens,obj?.prompt_eval_cached_count];
        const hit=usage?.prompt_cache_hit_tokens,miss=usage?.prompt_cache_miss_tokens;
        const detail=details.find(valid),pair=ReplyUsage.pairedInput(detail,hit,miss);
        const replacesPair=pair!=null && ReplyUsage.pairedInput(this.cacheDetail,this.cacheHit,this.cacheMiss)!=null;
        let media=false;
        if (usage || prompt!=null || output!=null) {
            const inputCount=mediaTokens(this.mediaInput,inner?.prompt_tokens_details,inner?.input_tokens_details,
                outer?.prompt_tokens_details,outer?.input_tokens_details);
            const outputCount=mediaTokens(this.mediaOutput,inner?.completion_tokens_details,inner?.output_tokens_details,
                outer?.completion_tokens_details,outer?.output_tokens_details);
            // Only retire a fully accounted subtotal. An explicit input outranks a cache pair.
            if (this.total!=null && !valid(usage?.total_tokens) &&
                (this.mediaInput || this.mediaOutput || replacesPair)) {
                const engine=this.engineCounts;
                const oldInput=engine.prompt ?? this.mediaInput?.total ?? 0;
                const oldOutput=engine.output ?? this.mediaOutput?.total ?? 0;
                if (oldInput+oldOutput===this.total) {
                    const newInput=prompt ?? this.prompt ?? pair ?? engine.prompt ?? inputCount?.total ?? oldInput;
                    const newOutput=output ?? engine.output ?? outputCount?.total ?? oldOutput;
                    if (newInput!==oldInput || newOutput!==oldOutput) this.total=undefined;
                }
            }
            if (inputCount) {this.mediaInput=inputCount;media=true;}
            if (outputCount) {this.mediaOutput=outputCount;media=true;}
        }
        if (usage?.estimated===true) this.estimated=true;
        const unconfirmed=this.output==null;
        const explicit=media || prompt!=null || output!=null || valid(usage?.total_tokens) || valid(miss) || hit!==undefined || details.some(n=>n!==undefined);
        if (explicit) {
            // A cache-only frame can precede the first prompt, but not carry across a revision.
            if (this.prompt!=null && prompt!=null && this.prompt!==prompt) {
                this.cacheDetail=this.cacheHit=this.cacheMiss=this.total=undefined;
            }
            if (this.output!=null && output!=null && this.output!==output) this.total=undefined;
            this.prompt=prompt ?? this.prompt;
            this.output=output ?? this.output;
            if (valid(usage?.total_tokens)) this.total=usage.total_tokens;
            // Invalidate stale peers before writing either half of the new snapshot.
            if (this.prompt==null && this.cacheMiss!=null) {
                if (valid(miss) && (this.cacheMiss!==miss || replacesPair)) this.cacheDetail=this.cacheHit=undefined;
                const previous=this.cacheDetail ?? this.cacheHit,current=detail ?? hit;
                if (previous!=null && valid(current) && previous!==current) this.cacheMiss=undefined;
            }
            if (detail!=null && (this.prompt==null || detail<=this.prompt)) this.cacheDetail=detail;
            if (valid(hit) && (this.prompt==null || hit<=this.prompt)) this.cacheHit=hit;
            if (valid(miss)) this.cacheMiss=miss;
        }
        // llama.cpp prompt_n excludes reused tokens, unlike usage.prompt_tokens.
        const {prompt_n:fresh,predicted_n:predicted,cache_n:cache=0}=obj?.timings ?? {};
        const breakdown=valid(fresh) && valid(predicted) && valid(cache);
        // Keep the highest unconfirmed cumulative count, even if earlier progress arrives late.
        if (output!=null && this.nextBreakdown?.output===output) {
            const prior=this.breakdown;
            this.breakdown=this.nextBreakdown;
            this.nextBreakdown=unconfirmed && prior?.output!==output ? prior:undefined;
        }
        if (breakdown) {
            const counts={...empty(),calls:1,reported:1,input:fresh,output:predicted,cache};
            if (this.output==null || predicted===this.output) {
                const prior=this.breakdown;
                if (unconfirmed && retainPrior(prior?.output,this.nextBreakdown?.output,predicted))
                    this.nextBreakdown=prior;
                this.breakdown=counts;
            } else if (predicted>=(this.nextBreakdown?.output ?? 0)) this.nextBreakdown=counts;
        }
        const tokens=predicted ?? output;
        const current=this.output ?? (this.mediaOutput ? this.counts?.output:this.breakdown?.output);
        if (current!=null && this.nextTiming?.tokens===current) {
            const prior=this.timing;
            this.timing=this.nextTiming;
            this.nextTiming=unconfirmed && prior?.tokens!==current ? prior:undefined;
        }
        // Bind an unnumbered duration once. A later output revision needs a new duration.
        if (current && this.timing && this.timing.tokens==null) this.timing.tokens=current;
        const statsRate=obj?.stats?.tokens_per_second;
        const hasMetrics=explicit || breakdown || object(usage) || object(obj?.timings) || obj?.eval_duration!=null || statsRate!=null;
        if (current && this.timing?.tokens===current && tokens==null) return hasMetrics;
        if (tokens==null || valid(tokens)) {
            const duration=obj?.eval_duration,ms=obj?.timings?.predicted_ms;
            const rate=obj?.timings?.predicted_per_second ?? statsRate ?? usage?.avg_compl_tok_per_sec;
            const seconds=positive(duration) ? duration/1e9 : positive(ms) ? ms/1000 :
                positive(usage?.total_completion_time_sec) ? usage.total_completion_time_sec:0;
            if (seconds<86400 && (seconds || positive(rate))) {
                const timing={tokens:tokens ?? current,seconds,rate:!positive(duration) && Number.isFinite(rate) ? rate:undefined};
                if (current==null || timing.tokens===current) {
                    if (unconfirmed && retainPrior(this.timing?.tokens,this.nextTiming?.tokens,timing.tokens))
                        this.nextTiming=this.timing;
                    this.timing=timing;
                } else if (timing.tokens>=(this.nextTiming?.tokens ?? 0)) this.nextTiming=timing;
            }
        }
        return hasMetrics;
    }
    result() {
        const c=this.counts;
        if (!c) return c;
        const timing=this.timing?.tokens===c.output ? this.timing:this.nextTiming;
        if (c.output && timing?.tokens===c.output) {
            // llama.cpp can return a placeholder duration and a zero rate for a single end token.
            if (c.output===1 && timing.rate===0) return c;
            const seconds=timing.seconds || (positive(timing.rate) ? c.output/timing.rate:0);
            if (seconds>0 && seconds<86400) {
                if (this.estimated) c.estimated=true;
                return {...c,timedTokens:c.output,seconds};
            }
        }
        // Exclude time to first token. Reject buffered bursts and trailing usage-only events.
        const seconds=(this.last-this.first)/1000;
        if (c.output>1 && seconds>=0.02 && seconds<86400)
            return {...c,timedTokens:c.output-1,seconds,estimated:true};
        return c;
    }
}
const tokenFields=Object.keys(empty());
const partialFields=['missingInput','missingOutput','unassigned'];
function add(target,values) {
    for (const key of tokenFields) target[key]+=values[key];
    for (const key of partialFields) if (values[key]) target[key]=(target[key] ?? 0)+values[key];
    if (values.images) {
        target.images=(target.images || 0)+values.images;
        target.imageSeconds=(target.imageSeconds || 0)+values.imageSeconds;
        if (values.imageEstimate) target.imageEstimate=true;
    }
}
function dateKey(date) {
    return [date.getFullYear(),date.getMonth()+1,date.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
}

function report(rows,period,now=new Date()) {
    const prefix=dateKey(now).slice(0,[10,7,0][period]);
    const total=empty(),local=empty(),lan=empty(),openCode=empty();
    let estimated=false;
    for (const {day,source,values,estimated:sample} of rows) {
        if (!day.startsWith(prefix)) continue;
        if (sample===true && values.timedTokens>0) estimated=true;
        add(total,values);
        add(source==='lan'?lan:local,values);
        if (source==='opencode') add(openCode,values);
    }
    return {total,local,lan,openCode,estimated};
}

function stamp(file) {
    const stat=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
    return stat && [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}

// Read only local Ollama counts. Never persist external data in Glimmer's counters.
function openCodeRows({file,model,cancelled,before=Number.MAX_SAFE_INTEGER}) {
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(file,{readOnly:true});
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=250');
        // Worker termination alone cannot interrupt a synchronous native SQLite scan.
        db.function('check_active',()=>{
            if (Atomics.load(cancelled,0)) throw Error('cancelled');
            return 1;
        });
        const rows=db.prepare(`
            WITH samples AS (
                SELECT date(time_created/1000,'unixepoch','localtime') day,json_extract(data,'$.model.id') model,
                    json_extract(data,'$.tokens.input') prompt,json_extract(data,'$.tokens.output') generated,
                    coalesce(json_extract(data,'$.tokens.cache.read'),0) cached,
                    CASE WHEN json_type(data,'$.time.firstToken') IN ('integer','real')
                        AND json_type(data,'$.time.streamed') IN ('integer','real')
                        AND json_extract(data,'$.time.firstToken')>=0
                        THEN json_extract(data,'$.time.streamed')-json_extract(data,'$.time.firstToken') END ms
                FROM session_message
                WHERE type IN ('assistant','compaction') AND time_created<? AND check_active() AND json_valid(data)
                  AND json_extract(data,'$.model.providerID')='ollama' AND json_extract(data,'$.model.id')=?
                  AND json_type(data,'$.tokens.input')='integer' AND json_type(data,'$.tokens.output')='integer'
                  AND coalesce(json_type(data,'$.tokens.cache.read'),'null') IN ('integer','null')
            )
            SELECT day,model,count(*) calls,sum(prompt) input,sum(generated) output,sum(cached) cache,
                sum(CASE WHEN generated>1 AND ms>=1 AND ms<86400000 THEN generated-1 ELSE 0 END) timedTokens,
                sum(CASE WHEN generated>1 AND ms>=1 AND ms<86400000 THEN ms ELSE 0 END) elapsed
            FROM samples
            WHERE prompt BETWEEN 0 AND 2147483647 AND generated BETWEEN 0 AND 2147483647
              AND cached BETWEEN 0 AND 2147483647 AND prompt+generated+cached>0
            GROUP BY day,model`).all(before,model);
        return rows.filter(r=>r.day && r.elapsed>=0 && r.elapsed<1e12 && [r.calls,r.input,r.output,r.cache,r.timedTokens]
            .every(n=>Number.isSafeInteger(n) && n>=0 && n<1e12))
            .map(({day,model,calls,input,output,cache,timedTokens,elapsed})=>({day,model,source:'opencode',
                values:{calls,reported:calls,input,output,cache,timedTokens,seconds:elapsed/1000}}));
    } finally {db.close();}
}

if (!isMainThread && workerData?.usageQuery) parentPort.postMessage(openCodeRows(workerData));

function storeID(file) {
    const info=fs.lstatSync(file,{bigint:true});
    if (!info.isFile() || info.nlink!==1n) throw Error('Invalid usage database');
    return info.dev+':'+info.ino;
}

function saveRows(store,rows) {
    const statements={};
    store.exec('BEGIN IMMEDIATE');
    try {
        for (const [recovery,speeds,...values] of rows) {
            const table=recovery ? 'daily_recovery':'daily';
            const stmt=statements[table] ??=store.prepare('INSERT OR REPLACE INTO '+table+
                '(day,modelID,source,totals) VALUES(?,?,?,?)');
            stmt.run(...values);
            for (const performance of speeds) {
                statements.speed ??=store.prepare('INSERT OR REPLACE INTO routing_speed(id,samples) VALUES(?,?)');
                statements.speed.run(...performance);
            }
        }
        store.exec('COMMIT');
    } catch (error) {
        if (store.isTransaction) store.exec('ROLLBACK');
        throw error;
    }
}

// The app holds the single-instance lock. This connection writes only hashed,
// absolute bucket totals, so a lost acknowledgement can safely be retried.
if (!isMainThread && workerData?.usageWriter) {
    const {file,id}=workerData;
    if (storeID(file)!==id) throw Error('Usage database changed');
    const {DatabaseSync}=require('node:sqlite');
    const store=new DatabaseSync(file);
    store.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=250');
    parentPort.on('message',rows=>{
        if (!rows) {store.close();parentPort.close();return;}
        try {saveRows(store,rows);parentPort.postMessage(true);}
        catch {parentPort.postMessage(false);}
    });
}

const validTotals=values=>Number.isFinite(values?.seconds) &&
    (values.images===undefined || (Number.isSafeInteger(values.images) && values.images>=0 && values.images<=values.calls &&
        Number.isFinite(values.imageSeconds) && values.imageSeconds>=0)) && values.seconds>=0 &&
    ['calls','reported','input','output','cache','timedTokens'].every(k=>Number.isSafeInteger(values[k]) && values[k]>=0) &&
    partialFields.every(k=>values[k]===undefined || (Number.isSafeInteger(values[k]) && values[k]>=0 &&
        (k==='unassigned' || values[k]<=values.reported))) &&
    values.calls>=values.reported && values.output>=values.timedTokens;
const validDay=value=>typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value);
const bucket=(day,modelID,source)=>day+':'+modelID+':'+source;
const performanceKind=item=>item.imageMode==='video' ? 'video':
    item.backend==='Diffusers' || item.backend==='SD.cpp' ? 'image':'text';
// Usage follows a stable model ID. Routing must also follow the weights behind it.
function routingKey(item) {
    const digest=item.digest || item.manifest?.digest;
    // A refresh can add labels to the same weights. Only use precision as a fallback.
    let quant=item.quant || item.ggufQuant || '';
    if (!digest && !quant && item.detectedTags?.length)
        quant=item.detectedTags.map(require('./model-metadata.cjs').exactQuant).filter(Boolean).sort().join(',');
    const revision=digest || [quant,item.layerPrecisions ?? []];
    const fields=[item.usageID || item.id,item.size || 0,item.imagePipeline,revision];
    return 'v2.'+performanceKind(item)+'.'+createHash('sha256').update(JSON.stringify(fields)).digest('base64');
}
function currentSample(sample) {
    if (!Array.isArray(sample) || sample.length!==2 || !Number.isSafeInteger(sample[0])) return false;
    const [date,rate]=sample,age=Date.now()-date;
    return age>=0 && age<=30*86400000 && positive(rate) && rate<=100000;
}

class UsageBook {
    constructor(dataDir,home,env,notify,{background=false}={}) {
        this.file=path.join(dataDir,'usage.sqlite');
        this.legacyFile=path.join(dataDir,'usage.json');
        this.db=env.OPENCODE_DB || path.join(env.XDG_DATA_HOME || path.join(home,'.local/share'),'opencode/opencode.db');
        this.notify=notify;
        this.background=background;
        this.queries=new Set();
        this.rows=[];
        this.daily=new Map();
        this.recentSpeeds=new Map();
        this.pending=new Map();
        // Check the reset marker before importing anything, including on a locked database retry.
        if (fs.existsSync(this.file)) this.flush();
        else this.readLegacy();
    }
    readLegacy() {
        this.includeLegacy=true;
        try {
            if (!fs.lstatSync(this.legacyFile).isFile()) throw Error();
            const signature=stamp(this.legacyFile);
            const rows=JSON.parse(fs.readFileSync(this.legacyFile,'utf8'));
            if (!Array.isArray(rows)) throw Error();
            const valid=rows.filter(r=>validDay(r?.day) && typeof r.model==='string' &&
                (r.modelID===undefined || typeof r.modelID==='string') && ['chat','lan'].includes(r.source) && validTotals(r.values));
            if (valid.length!==rows.length) this.corrupt=true;
            else {
                const keys=['day','model','modelID','source','values','estimated'],totals=empty();
                if (valid.length && valid.every(row=>
                    (row.estimated===undefined || typeof row.estimated==='boolean') &&
                    Object.keys(row).every(k=>keys.includes(k)) &&
                    Object.keys(row.values).every(k=>Object.hasOwn(totals,k)))) this.legacySignature=signature;
            }
            this.rows=valid.concat(this.rows);
        } catch(e) {if (e.code!=='ENOENT') this.corrupt=true;}
    }
    accumulate(day,modelID,source,count) {
        const key=bucket(day,modelID,source);
        let row=this.daily.get(key);
        if (!row) {
            row={day,modelID,source,values:empty()};
            this.daily.set(key,row);
            this.rows.push(row);
        }
        if (count) add(row.values,count);
        else row.values.calls++;
        if (count?.estimated) row.estimated=true;
        return row;
    }
    openStore() {
        const {DatabaseSync}=require('node:sqlite');
        fs.mkdirSync(path.dirname(this.file),{recursive:true});
        if (!fs.existsSync(this.file)) fs.closeSync(fs.openSync(this.file,'wx',0o600));
        this.storeID=storeID(this.file);
        const store=new DatabaseSync(this.file);
        try {
            store.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
            store.exec('CREATE TABLE IF NOT EXISTS usage_flags(name TEXT PRIMARY KEY) WITHOUT ROWID');
            const reset=store.prepare("SELECT 1 FROM usage_flags WHERE name='reset'").get();
            const recovery=new Set(),blocked=new Set(),rows=[];
            const read=(table,backup)=>{
                store.exec('CREATE TABLE IF NOT EXISTS '+table+'(day TEXT,modelID TEXT,source TEXT,totals TEXT NOT NULL,'+
                    'PRIMARY KEY(day,modelID,source)) WITHOUT ROWID');
                for (const {day,modelID,source,totals} of store.prepare('SELECT day,modelID,source,totals FROM '+table).all()) {
                    if (!validDay(day) || typeof modelID!=='string' || !['chat','lan'].includes(source)) {
                        this.corrupt=true;
                        continue;
                    }
                    const key=bucket(day,modelID,source);
                    if (backup) recovery.add(key);
                    let values;
                    try {values=JSON.parse(totals);} catch {}
                    if (!validTotals(values)) {
                        this.corrupt=true;
                        (backup ? blocked:recovery).add(key);
                        continue;
                    }
                    rows.push({day,modelID,source,values,estimated:values.estimated,backup});
                }
            };
            read('daily',false);
            // Preserve malformed primary records, even when the same model generates more tokens today.
            const repair=recovery.size || store.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_recovery'").get();
            if (repair) read('daily_recovery',true);
            store.exec('CREATE TABLE IF NOT EXISTS routing_speed(id TEXT PRIMARY KEY,samples TEXT NOT NULL) WITHOUT ROWID');
            const history=store.prepare("SELECT id,samples FROM routing_speed WHERE id GLOB 'v2.*' AND length(samples)<=2048").all();
            const serialize=([row,keys])=>{
                const {day,modelID,source}=row,key=bucket(day,modelID,source);
                if (blocked.has(key)) return;
                const speeds=Array.from(keys,id=>[id,JSON.stringify(this.recentSpeeds.get(id))]);
                return [recovery.has(key),speeds,day,modelID,source,JSON.stringify({...row.values,estimated:row.estimated})];
            };
            // Merge only after both reads succeed, so retrying a locked database cannot double count.
            if (reset) this.includeLegacy=false;
            else if (!this.includeLegacy) this.readLegacy();
            for (const r of rows) {
                if (!r.backup && recovery.has(bucket(r.day,r.modelID,r.source))) this.rows.push(r);
                else this.accumulate(r.day,r.modelID,r.source,r.values);
            }
            for (const {id,samples} of history) {
                let old;
                try {old=JSON.parse(samples);} catch {continue;}
                if (!Array.isArray(old) || old.length>9) continue;
                // Live samples can predate a successful open if the database was locked.
                const valid=old.filter(currentSample);
                if (valid.length) this.recentSpeeds.set(id,valid.concat(this.recentSpeeds.get(id) || []).slice(-9));
            }
            this.store=store;
            this.serialize=serialize;
            this.clearStore=()=>{
                store.exec('BEGIN IMMEDIATE');
                try {
                    store.exec('DELETE FROM daily');
                    store.exec('DELETE FROM routing_speed');
                    if (repair) store.exec('DELETE FROM daily_recovery');
                    store.exec("INSERT OR IGNORE INTO usage_flags(name) VALUES('reset'); COMMIT");
                } catch(e) {
                    if (store.isTransaction) store.exec('ROLLBACK');
                    throw e;
                }
                recovery.clear();
                blocked.clear();
            };
        } catch (e) {store.close();throw e;}
    }
    flush() {
        try {
            if (!this.store) this.openStore();
            // A failed write keeps its bucket dirty. Retrying the same total is idempotent.
            if (this.pending.size) saveRows(this.store,[...this.pending].map(this.serialize).filter(Boolean));
            this.pending.clear();
            this.failed=false;
        } catch {this.failed=true;}
    }
    close() {
        if (this.resetting) return this.resetting.then(()=>this.close(),()=>this.close());
        if (this.writing) return this.writing.then(()=>this.close());
        clearTimeout(this.idleTimer);
        const writer=this.writer;
        this.writer=null;
        if (this.pending.size) this.flush();
        if (this.store?.isOpen) this.store.close();
        if (writer) return new Promise(resolve=>{
            writer.ref();
            writer.once('exit',resolve);
            writer.postMessage(null);
        });
    }
    speed(item) {
        if (!this.recentSpeeds.size) return;
        const window=this.recentSpeeds.get(routingKey(item));
        if (!window || window.length<3) return;
        const rates=window.filter(currentSample).map(s=>s[1]).sort((a,b)=>a-b);
        if (rates.length>=3) return (rates[(rates.length-1)>>1]+rates[rates.length>>1])/2;
    }
    record(item,source,count,now=new Date()) {
        const day=dateKey(now),id=modelKey(item),kind=performanceKind(item);
        const append=()=>{
            // Restore previous totals before exposing the first in-memory snapshot.
            if (!this.store && !this.writing && !this.pending.size) this.flush();
            const row=this.accumulate(day,id,source,count);
            // One daily total may have multiple weight revisions in the same write batch.
            const keys=this.pending.get(row) ?? new Set();
            this.pending.set(row,keys);
            // Media workers may report tokens as well. Compare only completed outputs per second.
            if (count?.calls===1 && validTotals(count) && (kind!=='text' ?
                count.images===1 && count.imageSeconds>=0.02 :
                !count.images && !count.estimated && count.reported===1 && count.timedTokens===count.output &&
                count.timedTokens>=8 && count.seconds>=0.02)) {
                const sample=[now.getTime(),kind!=='text' ? 1/count.imageSeconds:count.timedTokens/count.seconds];
                if (currentSample(sample)) {
                    const key=routingKey(item);
                    keys.add(key);
                    const window=this.recentSpeeds.get(key) || [];
                    this.recentSpeeds.set(key,[...window.slice(-8),sample]);
                }
            }
            this.cache=null;
            if (!this.background) {this.flush();this.notify('usageChanged');return;}
            // One in-flight transaction and at most one follow-up, even during a burst.
            if (!this.queued) {
                const job=(this.writing ?? Promise.resolve()).then(()=>this.writePending()).finally(()=>{
                    if (this.writing===job) this.writing=null;
                });
                this.writing=this.queued=job;
            }
            return this.queued;
        };
        return this.resetting ? this.resetting.then(append,append):append();
    }
    async writePending() {
        this.queued=null;
        const batch=this.pending;
        this.pending=new Map();
        try {
            if (!this.store) this.openStore();
            clearTimeout(this.idleTimer);
            if (!this.writer) {
                const worker=new Worker(__filename,{workerData:{usageWriter:true,file:this.file,id:this.storeID}});
                worker.on('message',ok=>this.ack?.(ok));
                const unavailable=()=>{
                    if (this.writer===worker) {this.writer=null;this.ack?.(false);}
                };
                worker.once('error',unavailable);
                worker.once('exit',unavailable);
                this.writer=worker;
            }
            const ok=await new Promise(resolve=>{
                this.ack=resolve;
                this.writer.ref();
                this.writer.postMessage([...batch].map(this.serialize).filter(Boolean));
            });
            if (!ok) throw Error('Usage write failed');
            this.failed=false;
        } catch {
            for (const [row,keys] of batch) {
                for (const key of this.pending.get(row) ?? []) keys.add(key);
                this.pending.set(row,keys);
            }
            this.failed=true;
        } finally {
            this.ack=null;
            if (this.writer) {
                this.writer.unref();
                this.idleTimer=setTimeout(()=>{
                    this.writer?.postMessage(null);
                    this.writer=null;
                },15000).unref();
            }
        }
        this.cache=null;
        this.notify('usageChanged');
    }
    reset() {
        if (this.resetting) return this.resetting;
        if (!this.writing) return this.resetStore();
        // Counts arriving after confirmation belong to the next period, even
        // when a previous transaction is still waiting for the disk.
        this.resetting=this.writing.then(()=>this.resetStore()).finally(()=>{this.resetting=null;});
        return this.resetting;
    }
    resetStore() {
        // Only discard pending writes and cached reads after the durable reset commits.
        if (!this.store) this.openStore();
        this.clearStore();
        this.includeLegacy=false;
        // Delete only an unchanged Glimmer v1 file. The marker also protects locked or restored files.
        if (this.legacySignature) {
            try {
                const info=fs.lstatSync(this.legacyFile);
                if (info.isFile() && info.nlink===1 && stamp(this.legacyFile)===this.legacySignature)
                    fs.unlinkSync(this.legacyFile);
            } catch {}
            this.legacySignature=null;
        }
        this.cancelQueries(true);
        this.external=this.cache=null;
        this.rows=[];
        this.daily.clear();
        this.recentSpeeds.clear();
        this.pending.clear();
        this.failed=this.corrupt=false;
        this.notify('usageChanged');
    }
    cancelQueries(all=false) {
        for (const query of this.queries) if (all || query.auto) {
            if (this.external===query) this.external=null;
            query.cancel();
        }
    }
    readExternal(model,refresh) {
        if (!this.includeLegacy) return;
        const last=this.external?.model===model ? this.external:null;
        if (!refresh || this.queries.has(last)) return last?.data;
        if (!path.isAbsolute(this.db) || /^[\\/]{2}/.test(this.db)) return;
        let signature;
        try {
            const db=stamp(this.db);
            if (!db) {this.external=null;return;}
            // SQLite groups by local calendar day. A time zone change can move
            // old rows across day/month boundaries without changing either file.
            signature=db+'|'+(stamp(this.db+'-wal') || '')+'|'+Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch {signature='unreadable';}
        const auto=refresh==='auto';
        if (auto && last?.signature===signature && (!last.retry || Date.now()<last.retry)) return last.data;
        const request=this.external={model,signature,auto,rows:last?.rows};
        let timer;
        request.data=new Promise((resolve,reject)=>{
            const cancelled=new Int32Array(new SharedArrayBuffer(4));
            const worker=new Worker(__filename,{workerData:{usageQuery:true,file:this.db,model,cancelled,before:this.legacyBefore}});
            request.cancel=()=>{
                Atomics.store(cancelled,0,1);
                reject(Error('cancelled'));
                void worker.terminate();
            };
            this.queries.add(request);
            timer=setTimeout(request.cancel,15000);
            worker.once('message',resolve);
            worker.once('error',reject);
            worker.once('exit',()=>reject(Error()));
        }).then(rows=>{
            request.rows=rows;
            return {rows};
        },()=>{
            request.retry=Date.now()+60000;
            return {rows:request.rows,unavailable:true};
        }).finally(()=>{
            clearTimeout(timer);
            this.queries.delete(request);
            delete request.cancel;
        });
        return request.data;
    }
    snapshot(item,unique,external) {
        if (!this.includeLegacy) external=null; // A pre-reset query may have just resolved.
        const now=new Date(),day=dateKey(now),cached=this.cache;
        const identity=item && (item.usageID || item.id),name=item?.name;
        if (cached && cached.identity===identity && cached.name===name && cached.unique===unique && cached.external===external && cached.day===day)
            return cached.data;
        const id=item && modelKey(item);
        // Legacy entries only identify a model by name. Never guess between duplicates.
        const rows=item ? this.rows.filter(r=>r.modelID===undefined ? unique && r.model===item.name : r.modelID===id):[];
        if (external?.rows) rows.push(...external.rows);
        const data={periods:[0,1,2].map(i=>report(rows,i,now)),failed:!!(this.failed||this.corrupt),unavailable:!!external?.unavailable};
        this.cache={identity,name,unique,external,day,data};
        return data;
    }
}
module.exports={UsageBook,responseCounts,ReplyUsage,report,routingKey};
