'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {locations,indexed}=require('../Windows/discovery.cjs');

function fixture(t) {
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'Glimmer 搜索 '));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    return home;
}

test('PowerShell 不可用时只读取本地挂载的盘符，不轮询盘符或展开挂载目录',async()=>{
    const calls=[];
    const drives=await indexed('C:\\Windows',async(file,args)=>{
        calls.push(path.win32.basename(file));
        if (calls.length===1) return '';
        assert.deepEqual(args,[]);
        return '    C:\\\r\n   D:\\\r\n   C:\\mounted\\\r\n   \\\\server\\share\r\nA:\\other\r\n';
    });
    assert.deepEqual(calls,['powershell.exe','mountvol.exe']);
    assert.deepEqual(drives,['C:\\','D:\\']);
    assert.deepEqual(await indexed('C:\\Windows',async()=>'\uFEFFC:\\\r\nC:\\下载\\x.gguf\r\n'),['C:\\','C:\\下载\\x.gguf']);
    assert.deepEqual(await indexed('\\\\server\\share',()=>assert.fail()),[]);
});

test('无索引时识别 Ollama 清单和常见自定义模型库，保留有限搜索范围',async t=>{
    const home=fixture(t);
    const dirs=['manifests','manifests-v2','OllamaModels','LM Studio Data','Downloads/.ollama/models','Documents/旧库/manifests'];
    for (const dir of [...dirs,'Downloads/普通目录','Desktop/OneDrive/models','Documents/其他/深层/Models'])
        fs.mkdirSync(path.join(home,dir),{recursive:true});
    const {roots}=await locations(home,{},()=>true,()=>[]);
    for (const dir of dirs) assert(roots.includes(path.join(home,dir)),dir);
    for (const dir of ['','Downloads/.ollama','Downloads/普通目录','Desktop/OneDrive/models','Documents/其他/深层/Models'])
        assert(!roots.includes(path.join(home,dir)),dir);
});

test('无需 Windows 索引即可找到 Strata 默认库和自定义数据目录',async t=>{
    const home=fixture(t);
    const root=path.join(home,'AppData/Local/Strata');
    fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,'app-settings.json'),'\uFEFF'+JSON.stringify({data_dir:'%USERPROFILE%/自定义数据'}));
    const {roots}=await locations(home,{},()=>true,()=>[]);
    assert(roots.includes(path.join(root,'Strata-data/models')));
    assert(roots.includes(path.join(home,'自定义数据/models')));
    assert(!roots.includes(root));
});

test('盘根目录内的仓库只返回清单目录，不把整盘和权重目录加入递归搜索',async t=>{
    const home=fixture(t),drive=path.parse(home).root;
    const io=require('node:fs/promises');
    const opened=[];
    t.mock.method(io,'opendir',async dir=>{
        opened.push(dir);
        if (dir!==drive) return [];
        return ['manifests','manifests-v2','blobs'].map(name=>({
            name,isSymbolicLink:()=>false,isDirectory:()=>true,isFile:()=>false
        }));
    });
    const {roots}=await locations(home,{OLLAMA_MODELS:drive},()=>true,()=>[drive]);
    assert(!roots.includes(drive));
    assert(!opened.includes(path.join(drive,'blobs')));
    for (const dir of ['manifests','manifests-v2']) assert(roots.includes(path.join(drive,dir)));
});

test('Windows 用户目录占位符、引号及带 BOM 的设置仍可发现模型，不接入云盘或网络路径',async t=>{
    const home=fixture(t);
    const info=path.join(home,'.lmstudio');
    fs.mkdirSync(info);
    fs.writeFileSync(path.join(info,'settings.json'),'\uFEFF'+JSON.stringify({downloadsFolder:'%userprofile%/离线库'}));
    const {roots,files}=await locations(home,{
        OLLAMA_MODELS:'  "%USERPROFILE%/自定义 仓库" ',LLAMA_ARG_MODEL:'"~/单文件/甲.gguf"',
        MODELSCOPE_CACHE:'%USERPROFILE%/OneDrive/库',HF_HOME:'\\\\server\\share'
    },()=>true,()=>[]);
    assert(roots.includes(path.join(home,'离线库')));
    assert(roots.includes(path.join(home,'自定义 仓库')));
    assert.deepEqual(files,[path.join(home,'单文件/甲.gguf')]);
    assert(!roots.some(dir=>dir.includes('OneDrive') || dir.includes('server')));
});
