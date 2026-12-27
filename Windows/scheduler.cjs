'use strict';

const images=require('./images.cjs');
const maxJobs=4; // one generation and three waiting requests per listener

class RequestError extends Error {
    constructor(statusCode,message) {super(message);this.statusCode=statusCode;}
}

// A chat can pass a queued video once. Never preempt an active engine or
// let a stream of short requests starve the first video in line.
function takeNext(waiting) {
    const head=waiting[0];
    if (!head.deferred && images.video(head.item)) {
        const chat=waiting.findIndex(job=>!images.enabled(job.item));
        if (chat>0) {
            head.deferred=true;
            return waiting.splice(chat,1)[0];
        }
    }
    return waiting.shift();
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
            const active=this.running.values().next().value;
            const next=this.waiting[0].item;
            if (active && (active.item.id!==next.id || images.enabled(next))) break;
            const job=active ? this.waiting.shift():takeNext(this.waiting);
            this.running.add(job);
            job.resolve();
        }
    }
    async enter(item,signal) {
        signal.throwIfAborted();
        const running=this.running.values().next().value;
        const mustWait=this.waiting.length || (running ? running.item.id!==item.id || images.enabled(item):this.preparing);
        if (mustWait && this.running.size+this.waiting.length>=maxJobs)
            throw new RequestError(429,'等待请求过多 请稍后重试');
        const job={item,...Promise.withResolvers()};
        const leave=()=>{
            signal.removeEventListener('abort',leave);
            if (!this.running.delete(job)) {
                const index=this.waiting.indexOf(job);
                if (index<0) return;
                this.waiting.splice(index,1);
                job.resolve();
            }
            this.pump();
        };
        signal.addEventListener('abort',leave,{once:true});
        this.waiting.push(job);
        this.pump();
        await job.promise;
        signal.throwIfAborted();
        return leave;
    }
}

module.exports={OneQueue,takeNext,maxJobs,RequestError};
