"""A tiny Strata Control stand-in, copied into the test's private serve package."""
import argparse
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


parser = argparse.ArgumentParser()
parser.add_argument('--engine', choices=['strata','maya'])
parser.add_argument('--host', choices=['127.0.0.1'], required=True)
parser.add_argument('--port', type=int, required=True)
parser.add_argument('--config', type=Path)
parser.add_argument('--idle-unload', type=int)
parser.add_argument('--parent-pipe', action='store_true')
parser.add_argument('action', nargs='?', choices=['serve'])
parser.add_argument('-m', type=Path)
parser.add_argument('--draft-model')
parser.add_argument('--context', type=int)
parser.add_argument('--owner-fd', type=int)
parser.add_argument('--shutdown-timeout', type=int)
parser.add_argument('--offline', action='store_true')
args = parser.parse_args()
managed = args.owner_fd is not None or args.parent_pipe
external_test = not managed and 'GLIMMER_TEST_AUTHORIZATION' in os.environ
external_state = Path('external-state')
mode = ''
if args.action:
    assert args.context == 8192 and args.draft_model == 'off' and args.m.exists()
    name = args.m.name
    key = os.environ['LLAMA_API_KEY']
else:
    config = json.loads(args.config.read_text())
    name = config['model_name']
if managed and args.idle_unload is not None:
    maya = args.engine == 'maya'
    assert args.idle_unload == 0 and (args.parent_pipe if maya else args.owner_fd == 0 and args.offline)
    key = os.environ['MAYA_API_KEY' if maya else 'STRATA_API_KEY']
    if not maya:
        owner = os.environ["STRATA_OWNER_ATTEST_KEY"]
        assert owner == owner.lower() and len(bytes.fromhex(owner)) == 32
    assert len(key) >= 32 and not {'api_key','log','host'}.intersection(config)
    flags = config['args']
    assert flags[flags.index('--max-context') + 1] == '8192'
    assert Path(flags[-1]).parent == args.config.parent
    Path('started').write_text(str(args.config))
elif managed:
    assert args.owner_fd == 0 and args.offline and args.shutdown_timeout == 3
    assert 'log' not in config and Path(config['cwd']).samefile(Path.cwd())
    assert config['port'] == args.port and args.config.stat().st_mode & 0o777 == 0o600
    assert Path(os.environ['STRATA_CONTROL_DIR']).samefile(Path.cwd())
    assert Path(os.environ['STRATA_COMPONENTS_DIR']).samefile(Path.cwd().parents[1])
    assert os.environ['STRATA_NO_ACQUIRE'] == '1'
    key = os.environ['STRATA_API_KEY']
    assert len(key) >= 32 and key not in args.config.read_text()
    owner_key = os.environ['STRATA_OWNER_ATTEST_KEY']
    assert len(bytes.fromhex(owner_key)) == 32 and owner_key not in args.config.read_text()
    flags = config['args']
    assert flags[flags.index('--max-context') + 1] == '8192'
    assert 0 < int(flags[flags.index('--kv-resident') + 1]) <= 8192
    if Path('test-mode').exists():
        mode = Path('test-mode').read_text()
    Path('started').write_text(str(args.config))


class Control(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, obj, stream=False):
        data = obj.encode() if stream else json.dumps(obj).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream' if stream else 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        expected = 'Bearer ' + key if managed or args.action else os.environ.get('GLIMMER_TEST_AUTHORIZATION')
        if mode == 'unauthorized' and self.command == 'GET':
            Path('denied').touch()
            self.send_error(401)
            return False
        if self.headers.get('Authorization') == expected:
            return True
        self.send_error(401)
        return False

    def do_GET(self):
        if not self.authorized():
            return
        if self.path != '/v1/models':
            return self.send_error(404)
        status = 'loaded'
        if managed and not Path('loaded').exists():
            status = 'unloaded' if mode != 'cancel' and Path('loading').exists() else 'loading'
            Path('loading').touch()
            if status == 'unloaded':
                Path('ready').touch()
        multiple = conflict = False
        if external_test and external_state.exists():
            status = external_state.read_text()
            if status == 'multiple':
                multiple, status = True, 'loaded'
            if status == 'conflict':
                conflict, status = True, 'loaded'
        models = [
            {'id': name, 'owned_by': 'strata', 'context_length': 8192 if managed else 16384,
             'status': {'value': status}},
            {'id': 'trunk40', 'alias_of': name},
        ]
        if external_test:
            if status == 'nested-idle':
                models[0].pop('status')
                models[0]['state'] = {'value': 'unloaded'}
            elif status == 'loaded':
                models[0]['alias_of'] = None
                models[0]['state'] = models[0].pop('status')
        if multiple:
            models.append({'id': 'second-model', 'status': 'loaded'})
        if conflict:
            models.append({'id': name, 'status': 'unloaded', 'owned_by': 'strata'})
        self.respond({'data': models, 'error': False})

    def do_POST(self):
        if not self.authorized():
            return
        if external_test and self.path == '/models/unload':
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if request.get('model') != name:
                return self.send_error(400)
            if Path('busy').exists():
                return self.send_error(409)
            if Path('still-running').exists():
                return self.respond({'status': 'unloaded', 'error': False})
            external_state.write_text('unloaded')
            return self.respond({'status': 'unloaded', 'error': False})
        if self.path == '/v1/responses':
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if (request.get('model') != name or request.get('max_output_tokens') != 128
                    or request.get('reasoning') != {'effort': 'none'} or 'reasoning_effort' in request):
                return self.send_error(400)
            return self.respond({'status': 'completed', 'output_text': 'ok', 'usage': {'input_tokens': 5, 'output_tokens': 2}})
        if self.path != '/v1/chat/completions':
            return self.send_error(404)
        if external_test:
            Path('external-post').touch()
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if request['model'] != name:
            return self.send_error(400)
        if managed and not Path('loaded').exists():
            assert Path('ready').exists() and request['max_tokens'] == 1
            Path('loaded').touch()
        usage = {'prompt_tokens': 8, 'completion_tokens': 3, 'total_tokens': 11,
                 'prompt_tokens_details': {'cached_tokens': 2}}
        if request.get('messages') and request['messages'][-1].get('content') == 'budget':
            caps = {k: request[k] for k in ('max_tokens', 'max_completion_tokens') if k in request}
            effort = request.get('reasoning_effort', 'default')
            # Simulate Qwen4 exhausting a short output budget before its first visible token.
            exhausted = min(caps.values(), default=256) <= 128 and effort == 'default'
            message = {'content': '' if exhausted else 'ok'}
            stream = request.get('stream', False)
            choice = {'delta' if stream else 'message': message, 'finish_reason': 'length' if exhausted else 'stop'}
            result = {'choices': [choice], 'usage': usage, 'caps': caps, 'effort': effort}
            if stream:
                return self.respond('data: ' + json.dumps(result) + '\n\ndata: [DONE]\n\n', True)
            return self.respond(result)
        if request.get('stream'):
            self.respond('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],'
                         '"timings":{"predicted_n":3,"predicted_ms":125}}\n\n'
                         'data: ' + json.dumps({'choices': [], 'usage': usage}) + '\n\ndata: [DONE]\n\n', True)
        else:
            self.respond({'choices': [{'message': {'role': 'assistant', 'content': 'ok'}}], 'usage': usage})


with ThreadingHTTPServer((args.host, args.port), Control) as server:
    if managed:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        sys.stdin.buffer.read()
        Path('closed').touch()
    else:
        server.serve_forever()
