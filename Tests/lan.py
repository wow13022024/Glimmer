"""Run the real macOS LAN gateway against a loopback-only, model-free fixture."""
import json
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATEWAY = json.loads((ROOT / 'Tests/reply-events.json').read_text())['gateway']


class Backend(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # Never log request headers or URLs.

    def reply(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == '/release':
            self.server.gate.set()
            self.reply({})
        elif self.path == '/v1/models':
            self.reply({'data': [{'id': 'fixture-a'}, {'id': 'other-model'}]})
        elif self.path in ('/local', '/remote', '/single'):
            self.server.pairs[self.path[1:]].set()
            self.reply({})
        else:
            self.reply({}, 404)

    def wait_for_disconnect(self):
        self.wfile.flush()
        self.connection.settimeout(5)
        try:
            self.connection.recv(1)
        except ConnectionResetError:
            pass
        except socket.timeout:
            self.server.failures.append('upstream generation not cancelled')

    def do_POST(self):
        if self.path in ('/v1/responses', '/api/generate'):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            responses = self.path == '/v1/responses'
            if responses and 'PDF sample' in str(body['input']):
                part = body['input'][0]['content'][0]
                if part.get('type') != 'input_text' or 'file_data' in str(body) or 'secret.pdf' in str(body):
                    self.server.failures.append('Responses received an unprocessed PDF')
                return self.reply({'status': 'completed', 'output_text': 'PDF received'})
            if body['model'] in ('state-a', 'state-b'):
                if not responses:
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/x-ndjson')
                    self.end_headers()
                    context = [12345]*50000 if body['prompt'] == 'long' else [1,2,3]
                    result = dict(done=True, context=context, response='ok', model=body['model'])
                    if body['prompt'] == 'bad':
                        result.update(context=[-12345]*50000)
                    if body['prompt'] == 'excess':
                        result.update(response='x'*300000)
                    self.wfile.write(json.dumps(result).encode()+b'\n')
                    return
                if not body.get('stream'):
                    name = body['input'] if isinstance(body['input'], str) else 'reused'
                    return self.reply({'id': name, 'done': True, 'output_text': 'ok',
                                       'output': [{'id': 'msg-'+name, 'type': 'message'}],
                                       'status': 'failed' if body['input'] == 'invalid' else 'completed'})
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(b'event: response.created\ndata: {"response":{"id":"first"}}\n\n'
                                 b'event: response.output_item.done\ndata: {"item":{"id":"msg-first"}}\n\n'
                                 b'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n')
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream' if responses else body['prompt'])
            self.end_headers()
            if responses and body['input'].startswith('event-'):
                self.wfile.write(b'event: response.' + body['input'][6:].encode() + b'\r\n')
                self.wfile.write(b'data: {"response":{"usage":{"input_tokens":7,"output_tokens":2}}}\r\n\r\n')
            else:
                self.wfile.write(b'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":2}}}\n\n'
                                 if responses else b'{"done":true,"prompt_eval_count":7,"eval_count":2,"response":"ok"}\n')
            self.wait_for_disconnect()
            return
        if self.path != '/v1/chat/completions':
            self.server.failures.append('unexpected upstream route')
            self.reply({}, 404)
            return
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if 'text_model' in data:
            self.server.failures.append('routing hint forwarded to backend')
        prompt = data['messages'][-1]['content']
        if isinstance(prompt, str) and prompt.startswith('budget-'):
            _, field, mode = prompt.split('-')
            target, budget = ('fixture-a', 4096) if field == 'thinking' else ('roomy', 16384)
            obj = data.get(field, {})
            if (data.get('model') != target or obj.get('budget_tokens') != budget
                    or (mode == 'shared' and 'ignored' in obj)):
                self.server.failures.append('incorrect routing or budget filtering for ' + prompt)
            return self.reply({'choices': [{'message': {'content': 'ok'}}]})
        if prompt in ('intent-worker', 'intent-roomy'):
            expected = prompt[7:]
            if (data.get('model') != expected or data.get('tool_choice') != 'required'
                    or data.get('thinking_budget') != (128 if expected == 'roomy' else None)
                    or 'budget_tokens' in data.get('reasoning', {})):
                self.server.failures.append('incorrect thinking intent for ' + prompt)
            return self.reply({'choices': [{'message': {'content': 'ok'}}]})
        if prompt == 'worker-request':
            if data.get('model') != 'worker' or data.get('tool_choice') != 'required' or 'reasoning_effort' in data:
                self.server.failures.append('One forwarded an unsupported effort or lost the required tool choice')
            return self.reply({'choices': [{'message': {'content': 'ok'}}]})
        if isinstance(prompt, str) and prompt.startswith('gateway-'):
            case = GATEWAY[int(prompt.split('-')[1])]
            if data.get('reasoning_effort') != 'low' or data.get('model') != 'fixture-a':
                self.server.failures.append('gateway effort or model mismatch')
            self.send_response(200)
            self.send_header('Content-Type', case.get('mime') or ('text/event-stream' if case.get('stream') else 'application/json'))
            self.end_headers()
            self.wfile.write(case['body'].encode().ljust(case.get('bytes', 0)))
            return
        if isinstance(prompt, list) and prompt[0].get('type') == 'input_audio':
            if (len(prompt) != 2 or set(prompt[0]['input_audio']) != {'format', 'data'} or
                    set(prompt[1]['video_url']) != {'url'} or data.get('reasoning_effort') != 'xhigh' or
                    data['model'] != 'fixture-a' or self.headers.get('Authorization')):
                self.server.failures.append('incorrect multimodal routing or reasoning')
            return self.reply({'choices': [{'message': {'role': 'assistant', 'content': 'accepted'}}]})
        if 'PDF sample' in str(prompt):
            if '第 2 页' not in str(prompt) or 'file_data' in str(data) or 'secret.pdf' in str(data):
                self.server.failures.append('chat received an unprocessed or incomplete PDF')
            return self.reply({'choices': [{'message': {'role': 'assistant', 'content': 'PDF received'}}]})
        if prompt == '你好' and data.get('response_format') != {'type':'json_object'}:
            self.server.failures.append('shared JSON mode lost or not sanitized')
        if prompt == 'partial' and data.get('max_tokens') == 128:
            schema = {'type':'object','description':'字' * 5000}
            if data.get('response_format') != {'type':'json_schema','json_schema':{'name':'reply','schema':schema}}:
                self.server.failures.append('structured response lost after retargeting')
        if prompt == 'pinned':
            schema = {'type':'object','properties':{'value':{'$ref':'#/$defs/item'}},'$defs':{'item':{'type':'string'}}}
            if data.get('response_format') != {'type':'json_schema','json_schema':{'name':'answer','strict':True,'schema':schema}}:
                self.server.failures.append('structured response contract changed')
        limited = prompt in ('limit', 'partial', 'tool')
        if data.get('model') != ('fixture-b' if limited else 'fixture-a'):
            self.server.failures.append('unexpected upstream model')
        if isinstance(prompt, list):
            image = prompt[0]['image_url']
            if set(image) != {'url'} or not image['url'].startswith('data:image/png;base64,') or self.headers.get('Authorization'):
                self.server.failures.append('vision input not sanitized')
            self.server.calls.append('vision')
            self.reply({'model': 'fixture-a', 'choices': [{'message': {'content': 'ok'}}]})
            return
        expected = 'Bearer fixture-upstream-only' if prompt in ('strata', 'auth-error') else None
        if self.headers.get('Authorization') != expected:
            self.server.failures.append('wrong upstream Authorization')
        if data.get('reasoning_effort') != ('off' if prompt == '你好' else None):
            self.server.failures.append('unexpected reasoning effort')
        if prompt in ('partial-json', 'partial-stream'):
            body = b'{"choices":[{"message":{"content":"private-partial"}}],"usage":{"completion_tokens":8}}'
            stream = prompt == 'partial-stream'
            if stream:
                body = b'data: ' + body + b'\n\n'
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream' if stream else 'application/json')
            self.send_header('Content-Length', str(len(body) + 20))
            self.end_headers()
            self.wfile.write(body)
            return
        if prompt == 'engine-error':
            error = {'error': {'message': 'private-path'}, 'choices': [], 'usage': {'completion_tokens': 8}}
            if not data.get('stream'):
                return self.reply(error)
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            self.wfile.write(b'data: ' + json.dumps(error).encode() + b'\n\n')
            self.wait_for_disconnect()
            return
        if prompt == 'blocked-reader':
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            row = b'data: {"choices":[{"delta":{"content":"' + b'x' * 32768 + b'"}}]}\n\n'
            self.wfile.write(row * 64)
            self.wait_for_disconnect()
            return
        if prompt == '你好' and data.get('tools') != [{'type': 'function', 'function': {'name': 'get_time'}}]:
            self.server.failures.append('tool description missing')
        if limited:
            message = {'limit': {'content': ' ', 'reasoning_content': 'hidden'},
                       'partial': {'content': 'answer'}, 'tool': {'tool_calls': [{'id': 'call'}]}}[prompt]
            usage = {'prompt_tokens': 3, 'completion_tokens': 8}
            if not data.get('stream'):
                self.reply({'choices': [{'message': message, 'finish_reason': 'length'}], 'usage': usage})
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for event in [{'choices': [{'delta': message}]}, {'choices': [{'delta': {}, 'finish_reason': 'length'}]},
                          {'choices': [], 'usage': usage}]:
                self.wfile.write(b'data: ' + json.dumps(event).encode() + b'\n\n')
            self.wfile.write(b'data: [DONE]\n\n')
            return
        if prompt.startswith('pair-'):
            _, source, index = prompt.split('-')
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            head = {'model': 'fixture-a', 'choices': [{'delta': {'content': prompt}}]}
            self.wfile.write(b'data: ' + json.dumps(head).encode() + b'\n\n')
            self.wfile.flush()
            if not self.server.pairs[source].wait(8):
                self.server.failures.append('same-model streams did not overlap')
            tail = {'choices': [], 'usage': {'prompt_tokens': 5, 'completion_tokens': int(index)}}
            self.wfile.write(b'data: ' + json.dumps(tail).encode() + b'\n\ndata: [DONE]\n\n')
            return
        if prompt != 'cancel-pair':
            self.server.calls.append(prompt)
        if prompt == 'auth-error':
            self.reply({'error': expected}, 401)
            return
        if data.get('stream'):
            if data.get('stream_options',{}).get('include_usage') is not True:
                self.server.failures.append('missing usage request')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json' if prompt=='strata' else 'text/event-stream')
            if expected:
                self.send_header('X-Backend-Auth', expected)
            self.end_headers()
            if prompt == 'strata':
                self.wfile.write(b'\xef')
                self.wfile.flush()
                time.sleep(.01)
                self.wfile.write(b'\xbb\xbf')
                self.wfile.write(b'event: message\r\nid: 12\r\ndata: {"model":"fixture-a",\r\n'
                                 b': heartbeat\r\ndata: "choices":[{"delta":{"content":"ok"}}]}\r\n\r\n'
                                 b'data: {"choices":[{"finish_reason":"stop"}],"timings":{"predicted_n":15,"predicted_ms":250}}\n\n'
                                 b'data: {"choices":[],\ndata: "usage":{"prompt_tokens":30,"completion_tokens":15,\ndata: '
                                 b'"prompt_tokens_details":{"cached_tokens":18}}}\n\ndata: [DONE]\n\n')
                return
            if prompt in ('cancel', 'cancel-pair', 'early-close'):
                self.wfile.write(b': waiting\n\n' if prompt != 'early-close' else
                    b'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n')
                self.wait_for_disconnect()
                return
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
            self.wfile.flush()
            # A buffering gateway cannot see the first chunk in time to start
            # its queue test and release this upstream request.
            if not self.server.gate.wait(12):
                self.server.failures.append('stream stalled before first frame')
            self.wfile.write(b'data: {"choices":[],"usa')
            self.wfile.write(b'ge":{"prompt_tokens":40,"completion_tokens":10}}\r\n\r\n')
            self.wfile.write(b'data: [DONE]\n\n')
        else:
            if prompt.startswith('queued-') and not self.server.gate.is_set():
                self.server.failures.append('more than one upstream request at once')
            self.reply({'choices': [{'message': {'role': 'assistant', 'content': '已收到'}}],
                        'usage': {'prompt_tokens': 10, 'completion_tokens': 2, 'prompt_tokens_details': {'cached_tokens': 3}}})


def main():
    with tempfile.TemporaryDirectory() as tmp:
        test = Path(tmp) / 'lan-test'
        subprocess.run(['swiftc', '-parse-as-library', '-DDEBUG', ROOT / 'macOS/Catalog.swift', ROOT / 'macOS/ModelDisplay.swift', ROOT / 'macOS/Strata.swift', ROOT / 'macOS/InferSSD.swift',
                        ROOT / 'macOS/Ports.swift', ROOT / 'macOS/ModelRouting.swift', ROOT / 'macOS/EngineScheduler.swift', ROOT / 'macOS/PDFInput.swift', ROOT / 'macOS/LAN.swift', ROOT / 'macOS/Usage.swift', ROOT / 'macOS/ImageModels.swift', ROOT / 'macOS/Images.swift',
                        ROOT / 'Tests/PDFSample.swift', ROOT / 'Tests/LANTests.swift', '-o', test], check=True)
        with ThreadingHTTPServer(('127.0.0.1', 0), Backend) as server:
            server.gate = threading.Event()
            server.pairs = {name: threading.Event() for name in ('local', 'remote', 'single')}
            server.failures = []
            server.calls = []
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with socket.socket() as previous:
                    # Reserve an unreachable old endpoint. Wake must use the fresh route.
                    previous.bind(('127.0.0.1', 0))
                    subprocess.run([test, str(server.server_port), str(previous.getsockname()[1])], timeout=40, check=True)
            finally:
                server.gate.set()
                server.shutdown()
            if server.failures:
                raise RuntimeError(', '.join(server.failures))
            if (server.calls[:3] != ['你好', 'cancel', 'stream'] or
                    server.calls[6:] != ['early-close'] + ['strata','auth-error']*2 + ['vision','pinned','pinned','vision','vision'] or len(set(server.calls[3:6])) != 3 or
                    not all(s.startswith('queued-') for s in server.calls[3:6])):
                raise RuntimeError('wrong number or order of forwarded requests')
    print('LAN loopback tests passed')


if __name__ == '__main__':
    main()
