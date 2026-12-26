'use strict';

// Share one preflight/load, not one uninterruptible wait. A disconnected client
// should release its request body even while other clients still need the engine.
class Activation {
    constructor(item,one) {
        this.item=item;
        this.one=one;
        this.clients=new Set();
    }
    wanted() {return this.clients.size>0;}
    join(signal) {
        signal.throwIfAborted();
        return new Promise((resolve,reject)=>{
            const abort=()=>{
                this.clients.delete(client);
                reject(signal.reason);
            };
            const client={signal,abort,resolve,reject};
            this.clients.add(client);
            signal.addEventListener('abort',abort,{once:true});
        });
    }
    async run(task,done) {
        try {
            await task();
            for (const client of this.clients) client.resolve();
        } catch (error) {
            for (const client of this.clients) client.reject(error);
        } finally {
            for (const {signal,abort} of this.clients) signal.removeEventListener('abort',abort);
            this.clients.clear();
            done();
        }
    }
}

// Both the graceful EOF and forced shutdown paths can finish well before
// their deadlines. Do not leave a timer behind for every quick model switch.
function waitForExit(closed,timeout) {
    return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>resolve(false),timeout);
        closed.then(()=>{clearTimeout(timer);resolve(true);},error=>{clearTimeout(timer);reject(error);});
    });
}
module.exports={Activation,waitForExit};
