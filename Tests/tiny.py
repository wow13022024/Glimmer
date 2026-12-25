import struct as st,sys,pathlib
P=lambda fmt,*a: st.pack('<'+fmt,*a)
S=lambda s:P('Q',len(s.encode()))+s.encode()
fields=[]
def kv(k,t,b):fields.append(S(k)+P('I',t)+b)
def text(k,s):kv(k,8,S(s))
text('general.architecture','llama')
text('general.name','Glimmer fixture')
for k,n in [('block_count',1),('context_length',8192),('embedding_length',32),('attention.head_count',1),('attention.head_count_kv',1),('feed_forward_length',64),('rope.dimension_count',32)]:
 kv('llama.'+k,4,P('I',n))
kv('llama.attention.layer_norm_rms_epsilon',6,P('f',1e-5))
text('tokenizer.ggml.model','llama')
tokens=['<unk>','<s>','</s>']+['<0x%02X>'%i for i in range(256)]+['▁','OK']
n=len(tokens)
kv('tokenizer.ggml.tokens',9,P('IQ',8,n)+b''.join(map(S,tokens)))
kv('tokenizer.ggml.scores',9,P('IQ',6,n)+bytes(n*4))
kv('tokenizer.ggml.token_type',9,P('IQ',5,n)+P('i'*n,*([2,3,3]+[6]*256+[1,1])))
text('tokenizer.chat_template',"{% for message in messages %}{{ message['content'] }}{% endfor %}")
tensors=[];buf=bytearray()
def tensor(name,*dims):
 tensors.append(S(name)+P('I',len(dims))+P('Q'*len(dims),*dims)+P('IQ',0,len(buf)))
 size=1
 for v in dims:size*=v
 buf.extend(P('f',1.0 if name!='output.weight' else 0)*size)
 if name=='output.weight':
  # Streaming tests cap the output explicitly. Other tests need an immediate EOS.
  off=len(buf)-(32*4) if '--repeat' in sys.argv[3:] else len(buf)-size*4+256
  buf[off:off+128]=P('f',2)*32
  buf[-256:-128]=P('f',0)*32
tensor('token_embd.weight',32,n)
tensor('output_norm.weight',32)
tensor('output.weight',32,n)
for key in ['attn_norm','ffn_norm']:tensor('blk.0.'+key+'.weight',32)
for key in ['attn_q','attn_k','attn_v','attn_output']:tensor('blk.0.'+key+'.weight',32,32)
for key in ['ffn_gate','ffn_up']:tensor('blk.0.'+key+'.weight',32,64)
tensor('blk.0.ffn_down.weight',64,32)
header=b'GGUF'+P('IQQ',3,len(tensors),len(fields))+b''.join(fields+tensors)
model=header+bytes(-len(header)%32)+buf
pathlib.Path(sys.argv[1]).write_bytes(model)

# Optional isolated Ollama repository using exactly the same weights, with no pull or import.
if len(sys.argv)>2:
 import hashlib,json
 repo=pathlib.Path(sys.argv[2])
 def blob(data,mime):
  digest=hashlib.sha256(data).hexdigest()
  target=repo/'blobs'/('sha256-'+digest)
  target.parent.mkdir(parents=True,exist_ok=True)
  target.write_bytes(data)
  return dict(mediaType=mime,size=len(data),digest='sha256:'+digest)
 layers=[blob(model,'application/vnd.ollama.image.model'),blob(b'{{ .Prompt }}','application/vnd.ollama.image.template')]
 info=dict(architecture='amd64',os='linux',model_format='gguf',model_family='llama',model_families=['llama'],
           model_type='tiny',file_type='F32',rootfs=dict(type='layers',diff_ids=[x['digest'] for x in layers]))
 cfg=blob(json.dumps(info).encode(),'application/vnd.docker.container.image.v1+json')
 manifest=repo/'manifests/registry.ollama.ai/library/test-tiny/latest'
 manifest.parent.mkdir(parents=True,exist_ok=True)
 manifest.write_text(json.dumps(dict(schemaVersion=2,mediaType='application/vnd.docker.distribution.manifest.v2+json',
                                     config=cfg,layers=layers)))
