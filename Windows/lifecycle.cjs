'use strict';

const {spawn,execFile}=require('node:child_process');
const path=require('node:path');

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

function launchChild(track,exe,args,options,onExit) {
    const child=spawn(exe,args,{...options,windowsHide:true,shell:false});
    child.stdin?.on('error',()=>{}); // The owner pipe can close before the worker exits.
    track.child=child;
    track.closed=new Promise(resolve=>{
        const ended=code=>{
            child.off('exit',ended);
            child.off('error',ended);
            resolve();
            if (track.child===child && !track.unloading && !track.signal.aborted) onExit(code);
        };
        child.once('exit',ended);
        child.once('error',ended);
    });
    return child;
}

async function stopChild(track,stopTree) {
    const running=()=>track.child?.pid && track.child.exitCode===null && track.child.signalCode===null;
    if (running() && track.child.stdin?.writable) {
        // Let the owner release its inference children and temporary files on EOF.
        track.child.stdin.end();
        await waitForExit(track.closed,8000);
    }
    // Basalt can delegate inference to Python. End only the tree we started.
    if (process.platform==='win32' && stopTree && running()) {
        const kill=path.join(process.env.SystemRoot || 'C:\\Windows','System32','taskkill.exe');
        await new Promise(resolve=>execFile(kill,['/PID',String(track.child.pid),'/T','/F'],
            {windowsHide:true,timeout:4000},()=>resolve()));
    }
    if (running()) {
        track.child.kill();
        if (!await waitForExit(track.closed,3000)) {
            track.child.kill('SIGKILL');
            await track.closed;
        }
    }
}

module.exports={Activation,waitForExit,launchChild,stopChild};
