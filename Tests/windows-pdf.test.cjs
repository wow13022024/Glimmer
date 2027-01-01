const test=require('node:test');
const assert=require('node:assert/strict');
const {contains,expand}=require('../Windows/pdf-input.cjs');

const chat='/v1/chat/completions',responses='/v1/responses';
const request=(parts,role='user')=>({messages:[{role,content:parts}]});
const file=data=>({type:'file',file:{filename:'test.pdf',file_data:data}});
const url=bytes=>'data:application/pdf;base64,'+Buffer.from(bytes).toString('base64');

// Self-contained PDF fixture with a Helvetica text layer and real xref offsets.
function sample(text='Glimmer sample',pages=1) {
    let pdf='%PDF-1.4\n';
    const stream=text?'BT /F1 12 Tf 20 220 Td ('+text+') Tj ET':'';
    const objects=[
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count '+pages+' /Kids ['+Array.from({length:pages},(_,i)=>(i+5)+' 0 R').join(' ')+'] >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream',
        ...Array(pages).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 250] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>')
    ];
    let offsets='0000000000 65535 f \n';
    objects.forEach((obj,i)=>{
        offsets+=String(pdf.length).padStart(10,'0')+' 00000 n \n';
        pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
    });
    const count=objects.length+1;
    return Buffer.from(pdf+'xref\n0 '+count+'\n'+offsets+'trailer\n<< /Size '+count+' /Root 1 0 R >>\nstartxref\n'+pdf.length+'\n%%EOF\n');
}
test('PDF 聊天保留图文顺序和原请求 多文件按页展开 不泄漏文件名',async()=>{
    const image={type:'image_url',image_url:{url:'data:image/png;base64,AA=='}};
    const query={type:'text',text:'请概括'};
    const body=request([query,file(url(sample('Glimmer sample',2))),image,file(sample('Another').toString('base64'))]);
    const original=JSON.stringify(body);
    assert.equal(contains(body,chat),true);
    assert.equal(contains(body,'/api/chat'),false);
    const result=await expand(body,chat);
    assert.equal(original,JSON.stringify(body));
    assert.equal(result.messages[0].content[0],query);
    assert.equal(result.messages[0].content[2],image);
    assert.deepEqual(result.messages[0].content[1],{type:'text',text:'[PDF 1 · 第 1 页]\nGlimmer sample\n[PDF 1 · 第 2 页]\nGlimmer sample\n'});
    assert.equal(result.messages[0].content[3].text,'[PDF 2 · 第 1 页]\nAnother\n');
    assert.doesNotMatch(JSON.stringify(result),/file_data|test\.pdf|base64,JVBER/);
});
test('PDF 跨字号换行保留独立的空文本换行标记',async()=>{
    const doc=sample('Alice) Tj /F1 16 Tf 0 -30 Td (Bob');
    const body=await expand(request([file(url(doc))]),chat);
    assert.equal(body.messages[0].content[0].text,'[PDF 1 · 第 1 页]\nAlice\nBob\n');
});
test('PDF Responses 直接输入和消息段转为 input_text',async()=>{
    const part={type:'input_file',file_data:url(sample())};
    const doc={input:[part,{role:'user',content:[part]}],stream:true};
    const clean=await expand(doc,responses);
    assert.equal(clean.input[0].role,'user');
    assert.equal(clean.input[0].content[0].type,'input_text');
    assert.match(clean.input[1].content[0].text,/Glimmer sample/);
    assert.equal(clean.stream,true);
    const other={input:[{type:'input_file',file_url:'data:video/mp4;base64,AQ=='}]};
    assert.equal(contains(other,responses),false);
    assert.equal(await expand(other,responses),other);
});
test('PDF Responses 工具输出和提示词变量可混用 同一请求共享数量限制',async()=>{
    const input={type:'input_file',file_url:'data:application/octet-stream;base64,'+sample().toString('base64')};
    const prompt={id:'p',variables:{doc:input}};
    const tool={type:'custom_tool_call_output',call_id:'a',output:[input]};
    assert(contains({prompt},responses));
    assert(contains({input:[tool]},responses));
    const clean=await expand({prompt,input:[tool]},responses);
    assert.match(clean.prompt.variables.doc.text,/PDF 1/);
    assert.match(clean.input[0].output[0].text,/PDF 2/);
    await assert.rejects(expand({prompt,input:Array(4).fill(tool)},responses),{code:'pdf_too_large'});
});
test('PDF 拒绝路径、链接、冲突来源、伪装、过量数据和非用户消息',async()=>{
    for (const item of [
        file('https://example.invalid/file.pdf'),file('file:///tmp/test.pdf'),file('bad%'),
        {type:'input_file',file_url:'https://example.invalid/f.pdf?secret=1'},
        {type:'input_file',file_url:'file:///tmp/data.pdf'},
        {...file(url(sample())),file_url:'file:///tmp/data.pdf'},
        {type:'input_file',file_data:url(sample()),file_id:'other'}
    ]) {
        assert.equal(contains(request([item]),chat),true);
        await assert.rejects(expand(request([item]),chat),{status:400,code:'invalid_pdf_input'});
    }
    await assert.rejects(expand(request([file(url(sample()))],'system'),chat),{status:400});
    await assert.rejects(expand(request(Array(5).fill(file(url(sample())))),chat),{status:413});
    await assert.rejects(expand(request([file('A'.repeat(12*1024*1024))]),chat),{status:413});
    await assert.rejects(expand(request([file(url('not a pdf'))]),chat),{status:422});
});
test('PDF 无文字、损坏或超过页数上限时不继续转发',async()=>{
    for (const [doc,code] of [[sample(''),'pdf_no_text'],[sample('x',101),'pdf_too_large'],['%PDF-1.5\n%%EOF','invalid_pdf']])
        await assert.rejects(expand(request([file(url(doc))]),chat),{code});
});
test('PDF 同时解析有上限 客户端取消后立即释放解析名额',async()=>{
    const body=request([file(url(sample()))]),controller=new AbortController();
    const pending=Array.from({length:2},()=>assert.rejects(expand(body,chat,controller.signal),{name:'AbortError'}));
    await assert.rejects(expand(body,chat),{status:429,code:'pdf_busy'});
    controller.abort();
    await Promise.all(pending);
    assert.match((await expand(body,chat)).messages[0].content[0].text,/Glimmer sample/);
});

test('PDF 经本机和鉴权共享网关向纯文字模型发送文本 无效附件不唤醒',async t=>{
    const http=require('node:http'),os=require('node:os');
    const {openLocal,LANShare,alias}=require('../Windows/lan.cjs');
    const item={backend:'GGUF',id:'t',name:'text',capabilities:['文本']};
    const snapshot=()=>({models:[item],selected:item,one:true,ready:false});
    const calls=[];
    let wakes=0;
    const engine=http.createServer(async (req,res)=>{
        let data='';
        for await (const part of req) data+=part;
        calls.push(JSON.parse(data));
        res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify(req.url===responses ? {status:'completed',output_text:'ok'}:{choices:[{message:{content:'ok'}}]}));
    });
    await new Promise(resolve=>engine.listen(0,'127.0.0.1',resolve));
    t.after(()=>engine.close());
    function activate() {
        wakes++;
        return {upstream:async()=>({port:engine.address().port,model:item.name}),activity(){},idle(){}};
    }
    const local=await openLocal({port:0,snapshot,activate,onUsage(){},onActivity(){}});
    t.after(local);
    const address='192.168.16.8';
    t.mock.method(os,'networkInterfaces',()=>({Ethernet:[{address,netmask:'255.255.255.0',internal:false}]}));
    const listen=http.Server.prototype.listen;
    t.mock.method(http.Server.prototype,'listen',function(options){
        assert.equal(options.host,address);
        this.prependListener('connection',socket=>Object.defineProperty(socket,'remoteAddress',{value:'192.168.16.9'}));
        return listen.call(this,0,'127.0.0.1');
    });
    const lan=new LANShare({item,model:alias,snapshot,activate,secret:'test-only'});
    t.after(()=>lan.close());
    await lan.open();
    const shared=lan.server.address().port;
    const post=(port,body,route=chat,key='test-only')=>fetch('http://127.0.0.1:'+port+route,{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({model:alias,...body})});
    const body=data=>request([file(data)]);
    assert.equal((await post(shared,body('bad'),chat,'bad')).status,401);
    for (const port of [local.port,shared]) {
        assert.equal((await post(port,body('https://example.invalid/file.pdf'))).status,400);
        const failure=await post(port,body(url(sample(''))));
        assert.equal(failure.status,422);
        assert.equal((await failure.json()).error.code,'pdf_no_text');
    }
    assert.equal(wakes,0);
    const data=url(sample('PDF sample',2));
    for (const port of [local.port,shared]) {
        const reply=await post(port,body(data));
        assert.equal(reply.status,200,await reply.text());
    }
    const response=await post(local.port,{input:[{role:'user',content:[{type:'input_file',file_data:data}]}]},responses);
    assert.equal(response.status,200,await response.text());
    assert.equal(calls.length,3);
    assert.equal(calls[2].input[0].content[0].type,'input_text');
    for (const call of calls) {
        assert.match(JSON.stringify(call),/第 2 页.*PDF sample/);
        assert.doesNotMatch(JSON.stringify(call),/file_data|test\.pdf|base64,JVBER/);
    }
});
