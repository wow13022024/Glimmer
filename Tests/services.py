from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import json,sqlite3,subprocess,sys,tempfile,time
posts=[]
def pause(stage):
 (signals/stage).touch()
 for _ in range(500):
  if (signals/(stage+'-continue')).exists():return
  time.sleep(.01)
 raise TimeoutError(stage)
class Echo(BaseHTTPRequestHandler):
 def do_GET(self):
  data={'/api/tags':{'models':[{'name':'qwen4:fixture','size':2000}]},'/api/ps':{'models':[{'name':'qwen4:fixture','context_length':4096}]},'/api/v1/models':{'models':[{'key':'lm/fixture','type':'llm','max_context_length':4096,'loaded_instances':[]}]}}
  self.answer(json.dumps(data[self.path]))
 def do_POST(self):
  body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  posts.append((self.path,body))
  if self.path=='/api/show' and body['model']=='checking:fixture':
   pause('checking')
   try:self.answer('{}')
   except (BrokenPipeError,ConnectionResetError):pass
  elif self.path=='/api/show':
   self.answer('{"capabilities":["completion","tools","thinking","vision"],"model_info":{"general.architecture":"llama","llama.context_length":131072}}')
  elif self.path=='/api/v1/models/load' and not (signals/'loading').exists():
   pause('loading')
   self.answer('{"instance_id":"cancelled-instance"}')
  elif self.path=='/api/chat':
   assert body['think']=='high' and body['model']=='qwen4:fixture'
   prompt=body['messages'][-1]['content']
   if prompt=='empty':self.answer('{"message":{"thinking":"test"},"done":true}\n')
   elif prompt=='bad':self.answer('{"error":{"message":"服务繁忙"}}',503)
   elif prompt=='incomplete':self.answer('{"message":{"content":"partial"}}\n')
   else:
    assert prompt=='hello' and len(body['messages'])==1
    self.answer('{"message":{"thinking":"test","content":""}}\n'+'{"message":{"content":"答"}}\n'*255+'{"message":{"content":"答"},"done":true,"prompt_eval_count":100,"prompt_eval_cached_count":70,"eval_count":20,"eval_duration":500000000}\n')
  elif self.path=='/v1/chat/completions':
   assert 'think' not in body and body['stream_options']['include_usage']
   assert body['model']=='test-instance'
   if body['messages'][-1]['content']=='finish':
    self.answer('data: {"choices":[{"delta":{"content":"finished"},"finish_reason":"stop"}]}\n\n')
   else:self.answer(': heartbeat\nid: 1\nretry: 1000\nevent: message\ndata: {"choices":[{"delta":{"content":"test-ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
  else:self.answer('{"instance_id":"test-instance"}')
 def answer(self,msg,status=200):
  self.send_response(status);self.end_headers();self.wfile.write(msg.encode())
for port in [11434,1234]:
 server=ThreadingHTTPServer(('127.0.0.1',port),Echo)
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
 subprocess.run([d+'/Services',d,tmp],check=True,timeout=30)
assert not any(path=='/api/generate' for path,_ in posts)
assert [b['context_length'] for path,b in posts if path=='/api/v1/models/load']==[4096,4096]
assert [b['instance_id'] for path,b in posts if path=='/api/v1/models/unload']==['cancelled-instance','test-instance']
