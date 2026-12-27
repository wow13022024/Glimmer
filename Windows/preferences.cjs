'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {hash}=require('node:crypto');

function replace(file,contents) {
    const tmp=file+'.tmp';
    try {
        fs.writeFileSync(tmp,contents,{mode:0o600});
        fs.renameSync(tmp,file);
    } catch (error) {
        try {fs.unlinkSync(tmp);} catch {}
        throw error;
    }
}

// Preferences are the commit point. Leave the referenced catalog intact until
// the new list AND its selection/folders have both reached disk.
class Preferences {
    constructor(file) {this.file=file;}
    catalogFile(slot) {return path.join(path.dirname(this.file),'model-catalog-'+slot+'.json');}
    read() {
        let saved;
        try {saved=JSON.parse(fs.readFileSync(this.file,'utf8'));} catch {return;}
        // Legacy inline lists migrate on the next successful save.
        if (saved?.catalogSlot!==0 && saved?.catalogSlot!==1) return saved;
        this.slot=saved.catalogSlot;
        try {
            const source=fs.readFileSync(this.catalogFile(this.slot),'utf8');
            saved.catalog=JSON.parse(source);
            this.models=saved.catalog;
            this.digest=hash('sha256',source);
        } catch {
            // A missing catalog triggers discovery without losing preferences.
            delete saved.catalog;
        }
        return saved;
    }
    // Scans replace the list. Metadata probes can update a row in place.
    invalidate() {this.models=null;}
    write(prefs,models) {
        fs.mkdirSync(path.dirname(this.file),{recursive:true});
        let slot=this.slot,digest=this.digest;
        if (models && models!==this.models) {
            const source=JSON.stringify(models);
            digest=hash('sha256',source);
            if (digest!==this.digest) {
                slot=this.slot===0 ? 1:0;
                replace(this.catalogFile(slot),source);
            }
        }
        try {
            replace(this.file,JSON.stringify({...prefs,catalogSlot:models ? slot:undefined}));
        } catch (error) {
            if (slot!==this.slot) this.remove(slot);
            throw error;
        }
        if (slot!==this.slot || !models) this.remove(this.slot);
        this.slot=models ? slot:undefined;
        this.digest=models ? digest:undefined;
        this.models=models;
    }
    remove(slot) {
        if (slot!==undefined) try {fs.unlinkSync(this.catalogFile(slot));} catch {}
    }
}
module.exports={Preferences};
