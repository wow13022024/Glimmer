"""A tiny Strata Control stand-in, copied into the test's private serve package."""
import argparse
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


parser = argparse.ArgumentParser()
parser.add_argument('--engine', choices=['strata'], required=True)
parser.add_argument('--host', choices=['127.0.0.1'], required=True)
parser.add_argument('--port', type=int, required=True)
parser.add_argument('--config', type=Path, required=True)
parser.add_argument('--owner-fd', type=int)
parser.add_argument('--shutdown-timeout', type=int)
parser.add_argument('--offline', action='store_true')
args = parser.parse_args()
config = json.loads(args.config.read_text())
name = config['model_name']
managed = args.owner_fd is not None
mode = ''
if managed:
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
        expected = 'Bearer ' + key if managed else None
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
        self.respond({'data': [
            {'id': name, 'owned_by': 'strata', 'context_length': 8192 if managed else 16384,
             'status': {'value': status}},
            {'id': 'trunk40', 'alias_of': name},
        ]})

    def do_POST(self):
        if not self.authorized():
            return
        if self.path != '/v1/chat/completions':
            return self.send_error(404)
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if request['model'] != name:
            return self.send_error(400)
        if managed and not Path('loaded').exists():
            assert Path('ready').exists() and request['max_tokens'] == 1
            Path('loaded').touch()
        usage = {'prompt_tokens': 8, 'completion_tokens': 3, 'total_tokens': 11,
                 'prompt_tokens_details': {'cached_tokens': 2}}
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
