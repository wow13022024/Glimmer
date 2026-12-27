"""Run the real macOS LAN gateway against a loopback-only, model-free fixture."""
import json
import socket
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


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
        else:
            self.reply({}, 404)

    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.server.failures.append('unexpected upstream route')
            self.reply({}, 404)
            return
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if data.get('model') != 'fixture-a':
            self.server.failures.append('unexpected upstream model')
        prompt = data['messages'][-1]['content']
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
        if prompt == '你好' and data.get('tools') != [{'type': 'function', 'function': {'name': 'get_time'}}]:
            self.server.failures.append('tool description missing')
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
                self.wfile.write(b'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
                                 b'data: {"choices":[{"finish_reason":"stop"}],"timings":{"predicted_n":15,"predicted_ms":250}}\n\n'
                                 b'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":15,'
                                 b'"prompt_tokens_details":{"cached_tokens":18}}}\n\ndata: [DONE]\n\n')
                return
            if prompt in ('cancel','early-close'):
                self.wfile.write(b': waiting\n\n' if prompt == 'cancel' else
                    b'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n')
                self.wfile.flush()
                self.connection.settimeout(5)
                try:
                    self.connection.recv(1)
                except ConnectionResetError:
                    pass
                except socket.timeout:
                    self.server.failures.append('upstream generation not cancelled')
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
        subprocess.run(['swiftc', '-parse-as-library', '-DDEBUG', ROOT / 'macOS/Catalog.swift', ROOT / 'macOS/Strata.swift', ROOT / 'macOS/InferSSD.swift',
                        ROOT / 'macOS/ModelRouting.swift', ROOT / 'macOS/EngineScheduler.swift', ROOT / 'macOS/LAN.swift', ROOT / 'macOS/Usage.swift', ROOT / 'macOS/ImageModels.swift', ROOT / 'macOS/Images.swift',
                        ROOT / 'Tests/LANTests.swift', '-o', test], check=True)
        with ThreadingHTTPServer(('127.0.0.1', 0), Backend) as server:
            server.gate = threading.Event()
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
                    server.calls[6:] != ['early-close'] + ['strata','auth-error']*2 + ['vision'] or len(set(server.calls[3:6])) != 3 or
                    not all(s.startswith('queued-') for s in server.calls[3:6])):
                raise RuntimeError('wrong number or order of forwarded requests')
    print('LAN loopback tests passed')


if __name__ == '__main__':
    main()
