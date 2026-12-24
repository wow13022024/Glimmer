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
  off=len(buf)-size*4;buf[off+256:off+384]=P('f',2)*32
  buf[-256:-128]=P('f',0)*32
tensor('token_embd.weight',32,n)
tensor('output_norm.weight',32)
tensor('output.weight',32,n)
for key in ['attn_norm','ffn_norm']:tensor('blk.0.'+key+'.weight',32)
for key in ['attn_q','attn_k','attn_v','attn_output']:tensor('blk.0.'+key+'.weight',32,32)
for key in ['ffn_gate','ffn_up']:tensor('blk.0.'+key+'.weight',32,64)
tensor('blk.0.ffn_down.weight',64,32)
header=b'GGUF'+P('IQQ',3,len(tensors),len(fields))+b''.join(fields+tensors)
pathlib.Path(sys.argv[1]).write_bytes(header+bytes(-len(header)%32)+buf)
