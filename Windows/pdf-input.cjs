'use strict';

const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const fs=require('node:fs');
const limits={bytes:8*1024*1024,text:256*1024,pages:100,files:4};
const errors={
    invalid_pdf_input:[400,'请内嵌完整的 PDF 数据'],
    pdf_too_large:[413,'PDF 超出处理上限 请拆分后重试'],
    invalid_pdf:[422,'PDF 已损坏或加密'],
    pdf_no_text:[422,'PDF 没有可读取的文字 请先进行文字识别'],
    pdf_busy:[429,'PDF 读取繁忙 请稍后重试'],
    pdf_unavailable:[503,'PDF 读取组件不可用'],
    pdf_timeout:[422,'PDF 读取超时 请拆分后重试']
};
class Failure extends Error {}
function failure(code) {
    const [status,message]=errors[code];
    return Object.assign(new Failure(message),{code,status});
}
function candidate(part) {
    if (part?.type!=='file' && part?.type!=='input_file') return false;
    for (const field of [part,part.file]) {
        if (!field || typeof field!=='object') continue;
        if (typeof field.filename==='string' && /\.pdf$/i.test(field.filename)) return true;
        if ([field.mime_type,field.media_type].some(v=>typeof v==='string' && v.toLowerCase()==='application/pdf')) return true;
        if ([field.file_data,field.file_url,field.url,field.path,field.file_id].some(v=>typeof v==='string' &&
            (v.startsWith('JVBERi0') || /^data:application\/(?:pdf|octet-stream;base64,JVBERi0)/i.test(v) ||
            (!v.startsWith('data:') && /\.pdf$/i.test(v.slice(0,4096).split(/[?#]/,1)[0]))))) return true;
    }
    return false;
}
const key=route=>route==='/v1/chat/completions'?'messages':route==='/v1/responses'?'input':null;
const partsKey=(item,responses)=>responses &&
    (item?.type==='function_call_output' || item?.type==='custom_tool_call_output')?'output':'content';
function contains(body,route) {
    const field=key(route),items=field && body?.[field],responses=field==='input';
    const variables=responses && body?.prompt?.variables;
    if (variables && typeof variables==='object' && !Array.isArray(variables) && Object.values(variables).some(candidate)) return true;
    return Array.isArray(items) && items.some(item=>{
        const parts=item?.[partsKey(item,responses)];
        return candidate(item) || (Array.isArray(parts) && parts.some(candidate));
    });
}
function decode(part,remaining) {
    const file=part.file ?? part;
    if (['url','path','file_id'].some(k=>Object.hasOwn(file,k) || Object.hasOwn(part,k)) ||
        (Object.hasOwn(part,'file') && (Object.hasOwn(part,'file_url') || Object.hasOwn(part,'file_data'))) ||
        (Object.hasOwn(file,'file_url') && Object.hasOwn(file,'file_data'))) throw failure('invalid_pdf_input');
    const data=file.file_data ?? file.file_url;
    if (typeof data!=='string') throw failure('invalid_pdf_input');
    if (data.length>Math.ceil(remaining/3)*4+64) throw failure('pdf_too_large');
    const prefix=/^data:application\/(?:pdf|octet-stream);base64,/i.exec(data);
    if (!prefix && !Object.hasOwn(file,'file_data')) throw failure('invalid_pdf_input');
    const encoded=prefix?data.slice(prefix[0].length):data;
    const bytes=Buffer.from(encoded,'base64');
    if (bytes.toString('base64')!==encoded) throw failure('invalid_pdf_input');
    if (bytes.length>remaining) throw failure('pdf_too_large');
    if (bytes.toString('latin1',0,5)!=='%PDF-' || !bytes.subarray(-1024).includes('%%EOF')) throw failure('invalid_pdf');
    return bytes;
}

// Isolate parsing from Electron's main thread and never pass it the rest of the conversation.
let active=0;
async function extract(files,signal) {
    signal?.throwIfAborted();
    if (active>=2) throw failure('pdf_busy');
    let worker,timer,abort;
    active++;
    try {
        worker=new Worker(__filename,{workerData:{glimmerPDF:files},execArgv:[],stdout:true,stderr:true,
            resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:16}});
        // Text-only PDF.js does not need the optional canvas renderer.
        worker.stdout.resume();
        worker.stderr.resume();
        return await new Promise((resolve,reject)=>{
            abort=()=>reject(signal.reason);
            signal?.addEventListener('abort',abort,{once:true});
            timer=setTimeout(()=>reject(failure('pdf_timeout')),15000);
            worker.once('message',msg=>msg.error?reject(failure(msg.error)):resolve(msg.text));
            worker.once('error',()=>reject(failure('invalid_pdf')));
            worker.once('exit',()=>reject(failure('invalid_pdf')));
        });
    } finally {
        if (abort) signal?.removeEventListener('abort',abort);
        clearTimeout(timer);
        try {await worker?.terminate();} finally {active--;}
    }
}
async function expand(body,route,signal) {
    const field=key(route),items=field && body?.[field];
    if (!field) return body;
    const files=[],replacements=[];
    let remaining=limits.bytes;
    const responses=field==='input';
    const replace=part=>{
        if (files.length>=limits.files) throw failure('pdf_too_large');
        const data=decode(part,remaining);
        remaining-=data.length;
        files.push(data);
        const result={type:responses?'input_text':'text'};
        replacements.push(result);
        return result;
    };
    const result={...body};
    const variables=responses && body?.prompt?.variables;
    if (variables && typeof variables==='object' && !Array.isArray(variables)) {
        result.prompt={...body.prompt,variables:{...variables}};
        for (const name of Object.keys(variables).sort()) {
            if (candidate(variables[name])) result.prompt.variables[name]=replace(variables[name]);
        }
    }
    if (Array.isArray(items)) result[field]=items.map(item=>{
        if (candidate(item)) {
            if (!responses || (Object.hasOwn(item,'role') && item.role!=='user')) throw failure('invalid_pdf_input');
            return {type:'message',role:'user',content:[replace(item)]};
        }
        const slot=partsKey(item,responses),parts=item?.[slot];
        if (!Array.isArray(parts) || !parts.some(candidate)) return item;
        if (slot!=='output' && item.role!=='user') throw failure('invalid_pdf_input');
        return {...item,[slot]:parts.map(part=>candidate(part)?replace(part):part)};
    });
    if (!files.length) return body;
    const text=await extract(files,signal);
    replacements.forEach((target,index)=>target.text=text[index]);
    return result;
}

async function readPDFs(files) {
    // PDF.js constructs one identity matrix on import. Text extraction does not call the canvas renderer.
    globalThis.DOMMatrix??=class {};
    let root=path.join(__dirname,'pdfjs');
    let build=path.join(root,'build');
    if (!process.versions.electron && !fs.existsSync(root)) {
        const version=require('../BuildTools/lock.json').versions.electron;
        const cache=process.env.BUILD_DEPENDENCY_DIR || process.env.WG_DEPENDENCY_DIR ||
            path.join(require('node:os').homedir(),'Library','Application Support','BuildDependencies');
        root=path.join(cache,'electron',version,'node_modules','pdfjs-dist');
        build=path.join(root,'legacy/build');
    }
    const local=name=>pathToFileURL(path.join(build,name)).href;
    const pdfjs=await import(local('pdf.min.mjs')).catch(()=>{throw failure('pdf_unavailable');});
    pdfjs.GlobalWorkerOptions.workerSrc=local('pdf.worker.min.mjs');
    class BundledFonts {
        async fetch({kind,filename}) {
            const dir=kind==='cMapUrl'?'cmaps':kind==='standardFontDataUrl'?'standard_fonts':null;
            if (!dir || !/^[\w-]+\.(?:bcmap|pfb|ttf)$/.test(filename)) throw failure('invalid_pdf');
            return new Uint8Array(await fs.promises.readFile(path.join(root,dir,filename)));
        }
    }
    let pages=limits.pages,remaining=limits.text;
    const documents=[];
    for (const data of files) {
        const task=pdfjs.getDocument({data,stopAtErrors:true,isEvalSupported:false,useWasm:false,disableFontFace:true,
            useSystemFonts:false,useWorkerFetch:false,BinaryDataFactory:BundledFonts,verbosity:0});
        try {
            const pdf=await task.promise;
            if (pdf.numPages<1 || await pdf.getPermissions()!==null) throw failure('invalid_pdf');
            if (pdf.numPages>pages) throw failure('pdf_too_large');
            pages-=pdf.numPages;
            let text='';
            for (let i=1;i<=pdf.numPages;i++) {
                const page=await pdf.getPage(i);
                let content='';
                for await (const chunk of page.streamTextContent()) {
                    for (const item of chunk.items) {
                        // PDF.js can emit a line break as a separate empty text item after a font change.
                        if (typeof item.str!=='string') continue;
                        const token=item.str+(item.hasEOL?'\n':'');
                        remaining-=Buffer.byteLength(token);
                        if (remaining<0) throw failure('pdf_too_large');
                        content+=token;
                    }
                }
                page.cleanup();
                if (!content.trim()) continue;
                const heading='[PDF '+(documents.length+1)+' · 第 '+i+' 页]\n';
                remaining-=Buffer.byteLength(heading)+1;
                if (remaining<0) throw failure('pdf_too_large');
                // Some CJK fonts map ordinary Han glyphs to Kangxi radicals.
                text+=heading+content.trim().replace(/[\u2f00-\u2fd5]/gu,c=>c.normalize('NFKC'))+'\n';
            }
            if (!text) throw failure('pdf_no_text');
            documents.push(text);
        } finally {await task.destroy();}
    }
    return documents;
}
if (!isMainThread && workerData?.glimmerPDF) {
    readPDFs(workerData.glimmerPDF).then(text=>parentPort.postMessage({text}),
        e=>parentPort.postMessage({error:Object.hasOwn(errors,e?.code)?e.code:'invalid_pdf'}));
}
module.exports={contains,expand,Failure};
