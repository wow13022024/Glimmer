'use strict';

const images=require('./images.cjs');
const {LM}=require('./model-metadata.cjs');
const maxJobs=4;
const videoIdleMs=31*60*1000; // Give the video worker time to report its own 30-minute limit.
const queueTimeoutMs=maxJobs*(videoIdleMs+10000); // Same absolute wait limit as the Mac relay.

class RequestError extends Error {
    constructor(statusCode,message) {super(message);this.statusCode=statusCode;}
}

const sameTarget=(job,item,one)=>job.item.id===item.id && job.one===one;
const activeLAN=running=>Array.from(running).filter(job=>job.remote).length;

// A chat can pass a queued video once. Never preempt an active engine or
// let a stream of short requests starve the first video in line.
function takeNext(waiting,running) {
    const head=waiting[0];
    const active=running.values().next().value;
    if (images.enabled(active?.item)) return;
    const allowed=({item,remote,one})=>{
        if (!active) return true;
        if (!sameTarget(active,item,one) || images.enabled(item)) return false;
        if (!remote) return true;
        const count=activeLAN(running);
        // Keep ordinary sharing and single-slot engines serial. An already
        // loaded multi-user server may accept one additional One LAN stream.
        if (!count) return true;
        if (count>=2 || !(item.backend===LM || ['vllm','sglang'].includes(item.apiEngine))) return false;
        const state=remote.snapshot?.();
        return state?.ready && state.selected===item;
    };
    if (head.one && !head.deferred && images.video(head.item)) {
        // A direct model ID can turn One off. Never pass that mode change.
        const chat=waiting.findIndex(job=>!job.one || !images.enabled(job.item));
        if (chat>0 && waiting[chat].one && waiting[chat].mayWake && allowed(waiting[chat])) {
            head.deferred=true;
            return waiting.splice(chat,1)[0];
        }
    }
    if (allowed(head)) return waiting.shift();
}

// Local and authorized LAN callers share one queue per launcher. Media workers accept a
// single generation, and changing engines requires all active streams to finish.
class OneQueue {
    running=new Set();
    waiting=[];
    preparing=0;
    // The last client can disconnect before its preflight, load or wake settles.
    // Keep only the transition alive, never the disconnected request or its body.
    untilReady(task) {
        this.preparing++;
        const done=()=>{this.preparing--;this.pump();};
        task.then(done,done);
    }
    pump() {
        if (this.preparing && !this.running.size) return;
        while (this.waiting.length) {
            const job=takeNext(this.waiting,this.running);
            if (!job) break;
            clearTimeout(job.timer);
            this.running.add(job);
            job.resolve();
        }
    }
    // An in-app message belongs to the visible conversation. Do not pin it
    // over an earlier request that is already changing models or API mode.
    acceptsChat(item,one) {
        return [...this.running,...this.waiting].every(job=>sameTarget(job,item,one));
    }
    // A later switch drops the engine's measured capacity. Only requests already
    // waiting for that model should carry the measurement into the next admission.
    rememberContext(item,limit) {
        for (const job of this.waiting) if (sameTarget(job,item,true)) job.context=limit;
    }
    queuedContext(signal) {
        for (const job of this.running) if (job.signal===signal) return job.context;
    }
    // Change an admitted target in place only while this request owns the engine alone.
    retarget(signal,item) {
        const job=this.running.values().next().value;
        if (this.running.size!==1 || job.signal!==signal) return false;
        job.item=item;
        job.context=undefined;
        return true;
    }
    async enter(item,signal,remote,one=true,mayWake=true) {
        signal.throwIfAborted();
        const active=this.running.values().next().value;
        // Keep the immediate busy response for conflicting direct text clients.
        // Media clients instead wait for the current stream or generation.
        if (active && !(one && active.one) && !sameTarget(active,item,one) &&
            !images.enabled(active.item) && !images.enabled(item))
            throw new RequestError(409,'模型正在使用 请稍后重试');
        // Parallel local streams don't consume LAN slots. Keep room for the
        // first switch even when only same-model LAN jobs are waiting. Once
        // a switch is queued, no new stream may bypass it.
        const lanBacklog=active && !images.enabled(active.item) &&
            this.waiting.every(job=>job.remote && sameTarget(job,active.item,active.one));
        const peer=lanBacklog && sameTarget(active,item,one);
        const firstSwitch=lanBacklog && !peer && this.waiting.length<maxJobs-1;
        const occupied=peer && remote ? activeLAN(this.running):this.running.size;
        if (!(peer && !remote) && !firstSwitch && this.waiting.length && occupied+this.waiting.length>=maxJobs)
            throw new RequestError(429,'等待请求过多 请稍后重试');
        const job={item,remote,one,mayWake,signal,...Promise.withResolvers()};
        const leave=()=>{
            signal.removeEventListener('abort',leave);
            if (!this.running.delete(job)) {
                const index=this.waiting.indexOf(job);
                if (index<0) return;
                this.waiting.splice(index,1);
                clearTimeout(job.timer);
                job.resolve();
            }
            this.pump();
        };
        signal.addEventListener('abort',leave,{once:true});
        if (peer && !remote) this.waiting.unshift(job);
        else this.waiting.push(job);
        this.pump();
        if (!this.running.has(job)) {
            job.timer=setTimeout(()=>{job.expired=true;leave();},queueTimeoutMs);
            job.timer.unref();
        }
        await job.promise;
        signal.throwIfAborted();
        if (job.expired) throw new RequestError(503,'排队超时 请稍后重试');
        return leave;
    }
}

module.exports={OneQueue,maxJobs,RequestError,videoIdleMs,queueTimeoutMs};
