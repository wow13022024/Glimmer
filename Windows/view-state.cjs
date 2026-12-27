'use strict';
const {isDeepStrictEqual}=require('node:util');

// One revision per catalog, shared by the initial handshake and subsequent
// notifications. Electron copies the payload only when the renderer needs it.
class ViewState {
    catalogRevision=0;
    stateRevision=0;

    invalidate() {this.source=undefined;}
    snapshot(state) {
        const {models,turns,...controls}=state;
        if (models!==this.source) {
            if (!isDeepStrictEqual(this.catalog,models)) {
                this.catalog=structuredClone(models);
                this.catalogRevision++;
            }
            this.source=models;
        }
        // Completed messages are immutable. Only the last assistant message
        // can receive more tokens before an asynchronous reply is delivered.
        let messages=turns;
        if (state.generating && turns.length && turns.at(-1).role==='assistant') {
            messages=turns.slice();
            messages[messages.length-1]={...messages.at(-1)};
        }
        return {...structuredClone(controls),models:this.catalog,turns:messages,
            stateRevision:++this.stateRevision,catalogRevision:this.catalogRevision};
    }
}
module.exports={ViewState};
