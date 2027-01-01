from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import hashlib,json,os,sqlite3,subprocess,sys,tempfile,time
posts=[]
chat_replies=json.loads(Path(__file__).with_name('reply-events.json').read_text(encoding='utf-8'))['chatReplies']
compat_probes=[]
def pause(stage):
 (signals/stage).touch()
 for _ in range(500):
  if (signals/(stage+'-continue')).exists():return
  time.sleep(.01)
 raise TimeoutError(stage)
class Echo(BaseHTTPRequestHandler):
 def do_GET(self):
  if (signals/'folder-only').exists():(signals/'reprobed').touch()
  mode=self.server.studio_mode
  if mode and self.path in ('/api/v1/models','/api/tags'):
   if mode=='error':return self.answer('{"error":"forbidden"}')
   if mode=='empty':return self.answer('{"models":[]}')
   if mode=='malformed':return self.answer('{"wrong":[]}')
   return self.answer('{"error":"not available"}',mode)
  if mode and self.path=='/v1/models':compat_probes.append(mode)
  if self.path=='/test/stop' and str(self.server.server_port)==ports[2]:
   self.server.shutdown()
   self.server.server_close()
   return self.answer('{}')
  data={'/api/tags':{'models':[{'model':'qwen4:fixture','size':2000,'remote_model':None,'capabilities':['COMPLETION']},
                               {'name':'checking:fixture','size':100,'max_context_length':8192,'capabilities':['completion']},
                               None,{'model':'remote','size':100,'remote_host':'example.invalid'},
                               {'model':'other:cloud','size':100},{'model':'vectors','size':100,'capabilities':['embedding']}]},
        '/api/ps':{'models':[{'model':'qwen4:fixture','context_length':4096}]},
        '/api/v1/models':{'models':[{'key':'lm/fixture','type':'llm','max_context_length':4096,'loaded_instances':[]}]}}
  if self.path=='/api/tags':
   if (signals/'ollama-versioned').exists():
    data['/api/tags']['models'][0]['digest']='sha256:'+('b' if (signals/'ollama-replaced').exists() else 'a')*64
   manifest=signals/'manifests/registry.ollama.ai/library/local/a'
   digest=hashlib.sha256(manifest.read_bytes()).hexdigest()
   data['/api/tags']['models'].append({'name':'local:a','size':1409,'digest':'sha256:'+digest})
  if (signals/'ollama-versioned').exists():
   data['/api/ps']['models'][0].update(digest=('b' if (signals/'ollama-resident').exists() else 'a')*64,
                                      context_length=2048 if (signals/'ollama-resident').exists() else 4096)
  data['/api/ps']['models'].append({'name':'local:a','context_length':2048})
  if self.path=='/api/v1/models' and (signals/'studio-instance').exists():
   replaced=(signals/'studio-replaced').exists()
   name='other' if (signals/'studio-other').exists() else 'running'
   data[self.path]['models'][0].update(size_bytes=2700 if replaced else 1500,
     loaded_instances=[dict(id=name,config=dict(context_length=2048 if replaced else 4096))])
  api={'id':'other-model','object':'model'}
  if (signals/'api-replaced').exists():api.update(digest='b'*64,size_bytes=1000000,context_length=16384,capabilities=['completion','tools'])
  elif (signals/'api-limits').exists():api.update(context_length=4096,capabilities=['completion'])
  elif not (signals/'api-sparse').exists():api.update(max_model_len=8192,capabilities=['completion','vision','tools'])
  if not (signals/'api-sparse').exists() and 'digest' not in api:
   api.update(size_bytes=1000000)
   if (signals/'api-verified').exists():api.update(digest='a'*64)
  data['/v1/models']={'error':False,'data':[None,{'id':'other-model','object':'group'},api]}
  self.answer(json.dumps(data[self.path]))
 def do_POST(self):
  body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  posts.append((self.path,body))
  if self.path=='/api/show' and body['model']=='checking:fixture':
   pause('checking')
   try:self.answer('{}')
   except (BrokenPipeError,ConnectionResetError):pass
  elif self.path=='/api/show':
   if body['model']=='qwen4:fixture' and (signals/'ollama-replaced').exists():
    return self.answer('{"capabilities":["completion"],"model_info":{"context_length":8192},"details":{"quantization_level":"Q4_K_M"}}')
   if body['model']=='qwen4:fixture' and (signals/'refresh-requested').exists():
    pause('refresh')
   try:self.answer('{"remote_host":null,"capabilities":["COMPLETION","tools","thinking","vision"],"thinking":{"values":["low","high"],"default":"high"},"model_info":{"general.architecture":"llama","llama.context_length":131072}}')
   except (BrokenPipeError,ConnectionResetError):pass
  elif self.path=='/api/v1/models/load' and not (signals/'loading').exists():
   pause('loading')
   self.answer('{"instance_id":"cancelled-instance"}')
  elif self.path=='/api/chat':
   assert body['think']=='high' and body['model']=='qwen4:fixture'
   prompt=body['messages'][-1]['content']
   if prompt=='revision':
    self.answer('{"message":{"content":"old"}}\n')
    pause('revision')
    self.wfile.write(b'{"message":{"content":" answer"},"done":true}\n')
   elif prompt=='empty':self.answer('{"message":{"thinking":"test"},"done":true}\n')
   elif prompt=='blank':self.answer(json.dumps({'message':{'content':' \n\t'},'done':True,'eval_count':1})+'\n')
   elif prompt=='bad':self.answer('{"error":{"message":"服务繁忙"}}',503)
   elif prompt=='truncated-json':
    self.answer('{"message":{"content":"partial"},"done":false}\n',mime='application/json')
   elif prompt=='early-done':
    self.answer('{"message":{"content":"part"},"done":false}\n{"message":{"content":"end"},"done":true,"prompt_eval_count":100,"prompt_eval_cached_count":70,"eval_count":20,"eval_duration":500000000}\n',mime='application/json')
    pause('metered')
   elif prompt=='incomplete':self.answer('{"message":{"content":"partial"}}\n')
   elif prompt=='pause-reply':
    self.answer('{"message":{"content":"initial"}}\n')
    pause('reply')
    try:self.wfile.write(b'{"message":{"content":"late"},"done":true}\n')
    except (BrokenPipeError,ConnectionResetError):pass
   else:
    assert prompt=='hello' and len(body['messages'])==1
    if body.get('stream'):pause('chat')
    self.answer('{"message":{"thinking":"test","content":""}}\n'+'{"message":{"content":"答"}}\n'*255+'{"message":{"content":"答"},"done":true,"prompt_eval_count":100,"prompt_eval_cached_count":70,"eval_count":20,"eval_duration":500000000}\n')
  elif self.path=='/v1/chat/completions' and body['model']=='other-model':
   self.answer('{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":12,"completion_tokens":2}}')
  elif self.path=='/v1/chat/completions':
   assert 'think' not in body and body['stream_options']['include_usage']
   assert body['model']=='test-instance'
   if body['messages'][-1]['content']=='finish':
    self.answer('data: {"choices":[{"delta":{"content":"finished"},"finish_reason":"stop"}]}\n\n')
   elif body['messages'][-1]['content']=='ndjson':
    self.answer('{"choices":[{"delta":{"content":"one"}}]}\n{"choices":[{"delta":{"content":"two"},"finish_reason":"stop"}]}\n{"usage":{"prompt_tokens":7,"completion_tokens":2}}\n',mime='application/json')
   elif body['messages'][-1]['content']=='pretty':
    self.answer('{\n  "choices":[{"message":{"content":"ok"}}],\n  "usage":{"prompt_tokens":1,"completion_tokens":1}\n}\n',mime='application/json')
   elif body['messages'][-1]['content'].startswith('reply-'):
    frames=chat_replies[int(body['messages'][-1]['content'][6:])]['frames']
    usage={'prompt_tokens':5,'completion_tokens':2}
    if len(frames)==1 and 'message' in frames[0]:self.answer(json.dumps({'choices':frames,'usage':usage}),mime='application/json')
    else:
     events=[{'choices':[choice]} for choice in frames]+[{'choices':[],'usage':usage}]
     self.answer(''.join('data: '+json.dumps(event)+'\n\n' for event in events)+'data: [DONE]\n\n')
   else:self.answer(': heartbeat\nid: 1\nretry: 1000\nevent: message\ndata: {"choices":[\ndata: {"delta":{"content":"test-ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],\ndata: "usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
  else:self.answer('{"instance_id":"test-instance"}')
 def answer(self,msg,status=200,mime=None):
  self.send_response(status)
  if mime:self.send_header("Content-Type",mime)
  elif self.path=='/api/chat':self.send_header("Content-Type","application/x-ndjson")
  if msg.startswith((":","data:")):self.send_header("Content-Type","text/event-stream")
  self.end_headers();self.wfile.write(msg.encode())
ports=[]
for mode in [None,None,None,404,405,501,401,403,500,'malformed','error','empty']:
 server=ThreadingHTTPServer(('127.0.0.1',0),Echo)
 server.studio_mode=mode
 ports.append(str(server.server_port))
 Thread(target=server.serve_forever,daemon=True).start()
d=sys.argv[1]
with tempfile.TemporaryDirectory() as tmp:
 signals=Path(tmp)
 db=sqlite3.connect(signals/'test.db')
 db.execute('CREATE TABLE session_message(type TEXT,time_created INTEGER,data TEXT)')
 for kind,provider,model in [('assistant','ollama','local'),('compaction','ollama','local'),('assistant','other','local'),('assistant','ollama','elsewhere')]:
  data={'model':{'id':model,'providerID':provider},'tokens':{'input':30,'output':5,'cache':{'read':10}}}
  if kind=='assistant':data['time']={'firstToken':100,'streamed':300}
  db.execute('INSERT INTO session_message VALUES (?,?,?)',(kind,1767441600000,json.dumps(data)))
 db.commit()
 db.close()
 # Exercise first-run discovery with a clean user directory and the actual local engines.
 test_home=signals/'.test-home'
 library=test_home/'Models/本机 测试'
 library.mkdir(parents=True)
 subprocess.run([sys.executable,Path(__file__).with_name('tiny.py'),library/'Tiny.gguf',test_home/'.ollama/models'],check=True)
 subprocess.run([d+'/Services',d,tmp,*ports],check=True,timeout=90,env={**os.environ,'HOME':str(test_home)})
assert set(compat_probes)=={404,405,501},compat_probes
assert not any(path=='/api/generate' for path,_ in posts)
assert [b['context_length'] for path,b in posts if path=='/api/v1/models/load']==[4096,4096,4096]
assert [b['instance_id'] for path,b in posts if path=='/api/v1/models/unload']==['cancelled-instance','test-instance','test-instance']
