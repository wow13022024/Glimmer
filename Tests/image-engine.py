"""Offline image adapter checks with simulated models and an optional M5 arithmetic check."""
import base64
from contextlib import nullcontext
import http.client
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"Resources"))
import ImageEngine as engine

MODEL = "Image Test"
PROMPT = "one red circle"
REQUEST = {"model": MODEL, "prompt": PROMPT, "size": "512x512", "steps": 4}
GEN, EDIT = "/v1/images/generations", "/v1/images/edits"
AUTH = {"Authorization": "Bearer local-test", "Content-Type": "application/json"}


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag+data))


def fixture(size=512):
    return (engine.PNG + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 1, 0, 0, 0, 0))
            + chunk(b"tEXt", b"path\0/private/temp/model")
            + chunk(b"IDAT", zlib.compress(bytes(65*512))) + chunk(b"IEND", b""))


def b64(data):
    return base64.b64encode(data).decode()


class Validation(unittest.TestCase):
    def test_token_usage(self):
        for reported, expected in [
            ({"total_tokens": 73, "prompt_tokens": True}, {"total_tokens": 73}),
            ({"input_tokens": 12, "input_tokens_details": {"cached_tokens": 4, "other": 8}},
             {"prompt_tokens": 12, "prompt_tokens_details": {"cached_tokens": 4}}),
            ({"input_tokens": 0}, {"prompt_tokens": 0}),
            ({"output_tokens": 17, "input_tokens": -1}, {"completion_tokens": 17}),
            ({"prompt_tokens": 8, "output_tokens": 34}, {"prompt_tokens": 8, "completion_tokens": 34, "total_tokens": 42}),
            ({"prompt_tokens": "7"}, {"prompt_tokens": 10, "completion_tokens": 1024, "total_tokens": 1034}),
        ]:
            self.assertEqual(engine.token_usage(reported, 10, 1024), dict(expected, estimated=False))
        self.assertEqual(engine.token_usage(None, 8, 0), {"prompt_tokens": 8, "estimated": False})

    def test_input(self):
        img = fixture()
        req, data = engine.parameters(json.dumps(dict(REQUEST, image=b64(img))), MODEL, True)
        self.assertEqual(data, [engine.public_png(img)])
        self.assertEqual(req["width"], 512)
        for add in [{"size":"512x511"}, {"size":"1600x512"}, {"steps":True}, {"steps":81},
                    {"strength":0}, {"strength":0.09}, {"n":2}, {"image": b64(img)}, {"image_url":"https://example.org"},
                    {"model":"other"}, {"prompt": " "}, {"prompt": "a"*4097}, {"prompt":"\0"},
                    {"response_format":"url"}, {"output":"/tmp/a.png"}, {"size":[512,512]}]:
            with self.subTest(add=add), self.assertRaises(ValueError):
                engine.parameters(json.dumps(dict(REQUEST, **add)), MODEL, False)
        for value in (None, "https://example.org", b64(b"/tmp/a.png"), b64(fixture(8192)),
                      b64(img[:-1]), b64(img[:33] + img[8:])):
            with self.assertRaises(ValueError):
                engine.parameters(json.dumps(dict(REQUEST, image=value)), MODEL, True)
        self.assertNotIn(b"/private", engine.public_png(img))
        with self.assertRaises(ValueError):
            engine.public_png(img[:-3])

    def test_reference_limits(self):
        first, second = fixture(), fixture(640)
        references = [b64(first), b64(second)]
        def parse(kind, edit=True, **fields):
            return engine.parameters(json.dumps({"model":MODEL, "prompt":PROMPT, **fields}), MODEL, edit, kind)[1]

        for kind, maximum in engine.MULTI_LIMITS.items():
            with self.subTest(kind=kind):
                data = parse(kind, images=references+[b64(first)]*(maximum-2))
                self.assertEqual(len(data), maximum)
                self.assertEqual(data[:2], [engine.public_png(first), engine.public_png(second)])
                with self.assertRaises(ValueError):
                    parse(kind, images=[b64(first)]*(maximum+1))
        for kind in ("sd", "z-image", "StableDiffusionXLPipeline", "FluxKontextPipeline", "QwenImageEditPipeline"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                parse(kind, images=references)
        for invalid in (None, [], references[:1], b64(first), [b64(first), None],
                        [b64(first), b64(fixture(8192))], [b64(first), "/tmp/a.png"]):
            with self.assertRaises(ValueError):
                parse("qwen21", images=invalid)
        with self.assertRaises(ValueError):
            parse("qwen21", image=b64(first), images=references)
        with self.assertRaises(ValueError):
            parse("qwen21", edit=False, images=references)
        with patch.object(engine, "MAX_SOURCE_BYTES", len(first)+len(second)-1), self.assertRaises(ValueError):
            parse("qwen21", images=references)

    def test_mflux_commands(self):
        req, _ = engine.parameters(json.dumps(REQUEST), MODEL, False)
        for kind, (suffix, base, _) in engine.MFLUX.items():
            with self.subTest(kind=kind):
                exe = ROOT/("mflux-generate-"+suffix)
                args = SimpleNamespace(model=ROOT/"local model", engine=exe, kind=kind)
                command = engine.command(args, req, [])
                self.assertEqual(command[0], str(exe))
                self.assertEqual(command[command.index("--base-model")+1], base)
                self.assertIn("--prompt="+PROMPT, command)
                if kind.startswith("z-image"):
                    with self.assertRaises(ValueError):
                        engine.command(args, req, ["source.png"])
                else:
                    command = engine.command(args, req, ["source.png", "source-2.png"])
                    self.assertEqual(command[0], str(exe)+"-edit")
                    self.assertEqual("--strength" in command, kind.startswith("qwen21"))
                    start = command.index("--image-paths") + 1
                    self.assertEqual(command[start:start+2], ["source.png", "source-2.png"])

    def test_diffusers_single_invocation(self):
        calls, loads, hooks = [], [], []
        def pipeline(prompt, num_inference_steps, image):
            calls.append(image)
            out = SimpleNamespace(save=lambda *args, **kwargs: None)
            return SimpleNamespace(images=[out])
        pipeline.to = lambda device: None
        def register(fn, **kwargs):
            hooks.append(fn)
            return SimpleNamespace(remove=lambda: hooks.remove(fn))
        pipeline.text_encoder = SimpleNamespace(register_forward_pre_hook=register)
        fake = SimpleNamespace(from_pretrained=lambda *args, **kw: loads.append(kw) or pipeline)
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False), float32="float",
                                backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
                                inference_mode=nullcontext)
        def open_image(name, formats):
            return nullcontext(SimpleNamespace(convert=lambda mode: Path(name).read_bytes()))
        modules = {"torch":torch, "PIL":SimpleNamespace(Image=SimpleNamespace(open=open_image)),
                   "diffusers":SimpleNamespace(QwenImageEditPlusPipeline=fake)}
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, modules):
            previous = os.getcwd()
            try:
                os.chdir(folder)
                args = SimpleNamespace(engine=None, model=Path.cwd())
                (args.model/"model_index.json").write_text(json.dumps({"_class_name":"QwenImageEditPlusPipeline"}))
                paths = ["source.png", "source-2.png"]
                for n, name in enumerate(paths):
                    Path(name).write_bytes(fixture(512+n))
                generate = engine.load_diffusion(args.model)
                for count in (1, 2):
                    generate(dict(REQUEST, references=count))
                    self.assertFalse(hooks)
                self.assertEqual(len(loads), 1)
                self.assertTrue(loads[0]["local_files_only"])
                self.assertFalse(loads[0]["trust_remote_code"])
                self.assertEqual(calls, [fixture(), [fixture(), fixture(513)]])
            finally:
                os.chdir(previous)

    @unittest.skipUnless(sys.platform=="darwin" and importlib.util.find_spec("mlx"), "optional MLX check")
    def test_qwen_projection(self):
        import mlx.core as mx
        from mlx import nn
        if not mx.device_info()["device_name"].startswith("Apple M5"):
            self.skipTest("requires M5")
        mx.random.seed(42)
        net = nn.Sequential(nn.Linear(256, 128, bias=False))
        nn.quantize(net, bits=8)
        net.apply(lambda x: x.astype(mx.bfloat16) if x.dtype == mx.float32 else x)
        original = net.layers[0]
        engine.accelerate_qwen(net)
        self.assertIsNot(net.layers[0], original)
        for rows in (11, 512, 639):
            x = mx.random.normal((1, rows, 256), dtype=mx.bfloat16)
            actual, expected = net(x), original(x)
            self.assertEqual(actual.shape, expected.shape)
            self.assertEqual(actual.dtype, expected.dtype)
            self.assertLess(mx.mean(mx.abs(actual - expected)).item(), 0.0001)
            self.assertLessEqual(mx.max(mx.abs(actual - expected)).item(), 0.016)

    def test_adaptive_memory(self):
        req, _ = engine.parameters(json.dumps(REQUEST), MODEL, False)
        args = SimpleNamespace(model=ROOT/"Qwen", engine=ROOT/"mflux-generate-qwen-2.1",
                               kind="qwen21-turbo", weight_bytes=17 * engine.GIB)
        self.assertIn("--low-ram", engine.command(args, req, [], 20 * engine.GIB))
        self.assertNotIn("--low-ram", engine.command(args, req, [], 40 * engine.GIB))
        args.kind = engine.H3
        self.assertIn("stream", engine.command(args, req, [], 20 * engine.GIB))
        self.assertNotIn("stream", engine.command(args, req, [], 40 * engine.GIB))

    def test_incompatible_preload(self):
        with tempfile.TemporaryDirectory() as folder, engine.Server(("127.0.0.1", 0), engine.Handler) as server:
            root = Path(folder)
            server.args = SimpleNamespace(kind="qwen21-turbo", engine=root/"cli", model=root)
            server.worker = subprocess.Popen([sys.executable, "-I", "-B", "-c", "raise SystemExit(78)"],
                                             stdin=subprocess.PIPE)
            server.worker.wait(timeout=4)
            server.prepare(40*engine.GIB)
            self.assertTrue(server.cli_only)
            self.assertIsNone(server.worker)

    def test_resident_worker(self):
        # Use real pipes and cancellation with a tiny substitute for the GPU library.
        with tempfile.TemporaryDirectory() as folder, engine.Server(("127.0.0.1", 0), engine.Handler) as server:
            root = Path(folder).resolve()
            script = root/"test worker.py"
            script.write_text(f"""
import sys, os, time
from pathlib import Path
sys.path.insert(0, {str(ROOT/"Resources")!r})
import ImageEngine as engine
def load(model):
    n = 0
    def generate(req):
        nonlocal n
        n += 1
        assert Path(os.environ['TMPDIR']) == Path.cwd()
        assert len(list(Path.cwd().glob('source*.png'))) == req['references']
        if req['prompt'] == 'wait':
            time.sleep(30)
        if req['prompt'] == 'fail':
            raise RuntimeError()
        return dict(job=n, references=req['references'], steps=req['steps'])
    return generate
engine.load_diffusion = load
engine.worker(Path(sys.argv[2]), sys.argv[3])
""", encoding="utf-8")
            server.args = SimpleNamespace(kind="diffusers", engine=None, model=root, weight_bytes=1)
            server.busy = threading.Lock()
            server.stopping = threading.Event()
            server.owner = os.getppid()
            def job(prompt, references, steps):
                work = root/prompt
                work.mkdir()
                for i in range(references):
                    (work/engine.source_name(i)).touch()
                server.run_worker(work, dict(prompt=prompt, steps=steps), references, sock, time.monotonic())
                return json.loads((work/"counts.json").read_text())

            sock, client = socket.socketpair()
            with sock, client, patch.object(engine, "__file__", str(script)):
                server.prepare(32*engine.GIB, preload=True)
                first = server.worker
                self.assertEqual(job("edit", 2, 4), dict(job=1, references=2, steps=4))
                server.prepare(12*engine.GIB)
                self.assertEqual(job("text", 0, 8), dict(job=2, references=0, steps=8))
                self.assertIs(server.worker, first)
                with patch.object(engine, "memory_pressure", return_value=True):
                    server.service_actions()
                self.assertIsNotNone(first.poll())
                self.assertIsNone(server.worker)
                server.prepare(32*engine.GIB)
                with self.assertRaises(RuntimeError):
                    job("fail", 0, 4)
                self.assertIsNone(server.worker)
                server.prepare(32*engine.GIB)
                self.assertEqual(job("retry", 0, 5)["job"], 1)
                client.close()
                with self.assertRaises(ConnectionAbortedError):
                    job("wait", 0, 8)
                self.assertIsNone(server.worker)
                server.prepare(32*engine.GIB)
                server.worker.stdin.close()
                self.assertEqual(server.worker.wait(timeout=4), 0)
                server.prepare(32*engine.GIB)
                last = server.worker
            self.assertIsNone(last.poll())
        self.assertIsNotNone(last.poll())


@unittest.skipIf(os.name == "nt", "Mock executables use POSIX shebangs")
class Adapter(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="image adapter ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root/"fixture.png"
        self.out.write_bytes(engine.public_png(fixture()))
        self.log = self.root/"args.json"
        self.marker = self.root/"running"
        self.sessions = self.root/"image work"/"model one"
        self.proc = None
        self.addCleanup(self.stop)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=3)

    def start(self, kind, managed=True):
        if kind == "sd":
            exe = self.root/"sd-cli"
            model = self.root/"complete SD.safetensors"
            model.write_bytes(b"mock-checkpoint")
        elif kind == "h3-image":
            exe = self.root/"h3-image-mlx"
            model = self.root/"local model"
            for name in ("diffusion_models", "text_encoders", "vae"):
                (model/name).mkdir(parents=True, exist_ok=True)
                (model/name/"model.safetensors").write_bytes(b"mock-checkpoint")
            (model/"tokenizer.json").write_text("{}")
            (model/"vae/config.json").write_text("{}")
        else:
            suffix, _, tokenizer = engine.MFLUX[kind]
            exe = self.root/("mflux-generate-"+suffix)
            model = self.root/"local model"
            for name in ["transformer","vae","text_encoder"]:
                (model/name).mkdir(parents=True, exist_ok=True)
                (model/name/"model.safetensors").write_bytes(b"mock-checkpoint")
            (model/tokenizer).mkdir(exist_ok=True)
            (model/tokenizer/"tokenizer.json").write_text("{}")
        exe.write_text("""#!/usr/bin/env python3
import json,os,sys,shutil,subprocess,time
from pathlib import Path
base=Path(__file__).parent
assert os.environ["HF_HUB_OFFLINE"]=="1" and "GLIMMER_IMAGE_KEY" not in os.environ
assert "GLIMMER_IMAGE_WORK_ROOT" not in os.environ
assert all(Path(os.environ[k]).resolve() == Path.cwd() for k in ("TMPDIR", "TMP", "TEMP"))
assert Path.cwd().name.startswith(f"glimmer-image-{os.getppid()}-")
Path("prompt-cache.tmp").write_text(str(sys.argv))
args=sys.argv
(base/"args.json").write_text(json.dumps(args))
if "generate" in args:
    assert Path(os.environ["TMPDIR"]).resolve() == Path.cwd()
    assert "H3_TEXT" not in os.environ
    if "--prompt=wait" in args:
        child = subprocess.Popen(["/bin/sleep", "40"])
        (base/"running").write_text(str(child.pid))
        child.wait()
if "wait" in args:
    (base/"running").write_text(str(os.getpid()))
    time.sleep(40)
if "fail" in args: sys.exit(1)
if "-i" in args or "--image-paths" in args or "--reference" in args:
    assert Path("source.png").read_bytes()==(base/"fixture.png").read_bytes()
    if "source-2.png" in args:
        assert Path("source-2.png").read_bytes()==(base/"second.png").read_bytes()
shutil.copy(base/"fixture.png","out.png")
""")
        exe.chmod(0o700)
        exe.with_name(exe.name+"-edit").symlink_to(exe)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env=dict(os.environ, GLIMMER_IMAGE_KEY="local-test", H3_TEXT="untrusted", TMPDIR=str(self.root))
        if managed:
            env["GLIMMER_IMAGE_WORK_ROOT"] = str(self.sessions)
        else:
            env.pop("GLIMMER_IMAGE_WORK_ROOT", None)
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(ROOT/"Resources/ImageEngine.py"),
            "--model", str(model), "--engine", str(exe), "--kind", kind, "--id", MODEL, "--port", str(self.port)],
            env=env)
        for _ in range(80):
            try:
                code, body = self.call("/v1/models")
                self.assertEqual((code, body["data"][0]["id"]), (200, MODEL))
                return
            except ConnectionRefusedError:
                self.assertIsNone(self.proc.poll())
                time.sleep(0.05)
        self.fail("adapter failed to start")

    def call(self, route, data=None, headers=AUTH):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("GET" if data is None else "POST", route, json.dumps(data) if data else None, headers)
            reply = conn.getresponse()
            return reply.status, json.loads(reply.read())
        finally:
            conn.close()

    def test_sd(self):
        self.start("sd")
        self.assertFalse(self.sessions.exists())
        self.assertEqual(self.call("/v1/models", headers={})[0], 401)
        self.assertEqual(self.call("/v1/models", headers=dict(AUTH, Origin="null"))[0], 403)
        self.assertEqual(self.call("/v1/models", headers=dict(AUTH, Host="remote"))[0], 403)
        self.assertEqual(self.call("/v1/chat/completions", REQUEST)[0], 404)
        self.assertEqual(self.call(EDIT, REQUEST)[0], 400)
        self.assertEqual(self.call(EDIT, dict(REQUEST, images=[b64(fixture())]*2))[0], 400)
        self.assertFalse(self.log.exists())
        self.assertEqual(self.call(GEN, dict(REQUEST, prompt="fail"))[0], 502)
        self.assertEqual(list(self.sessions.iterdir()), [])
        self.assertEqual(self.call(GEN, dict(REQUEST, prompt="<lora:../private:1>"))[0], 400)
        status, data = self.call(GEN, REQUEST)
        self.assertEqual(status, 200)
        self.assertEqual(data["data"][0]["b64_json"], b64(engine.public_png(fixture())))
        self.assertEqual(set(data["usage"]), {"generation_seconds", "estimated"})
        self.assertFalse(data["usage"]["estimated"])
        self.assertGreater(data["usage"]["generation_seconds"], 0)
        status, data = self.call(EDIT, dict(REQUEST, image=b64(fixture()), strength=0.35))
        self.assertEqual(status, 200)
        args = json.loads(self.log.read_text())
        self.assertEqual(args[args.index("--strength")+1], "0.35")
        self.assertEqual(args[args.index("-p")+1], PROMPT)
        self.assertEqual(list(self.sessions.iterdir()), [])

    def test_fallback(self):
        self.start("sd", managed=False)
        self.assertEqual(self.call(GEN, REQUEST)[0], 200)
        self.assertFalse(self.sessions.exists())
        self.assertFalse(list(self.root.glob("glimmer-image-*")))

    def test_refuse_linked_work_root(self):
        self.start("sd")
        self.sessions.parent.mkdir()
        self.sessions.symlink_to(self.root)
        self.assertEqual(self.call(GEN, REQUEST)[0], 502)
        self.assertFalse(self.log.exists())
        self.assertTrue(self.out.exists())

    def test_mflux(self):
        self.start("qwen21-turbo")
        status, data = self.call(EDIT, dict(REQUEST, image=b64(fixture())))
        self.assertEqual(status, 200)
        self.assertEqual(data["usage"]["completion_tokens"], 1024)
        self.assertNotIn("prompt_tokens", data["usage"])
        self.assertNotIn("total_tokens", data["usage"])
        self.assertTrue(data["usage"]["estimated"])
        args = json.loads(self.log.read_text())
        self.assertEqual(Path(args[0]).name, "mflux-generate-qwen-2.1-edit")
        self.assertEqual(args[args.index("--base-model")+1], "qwen-image-2.1-turbo")
        self.assertEqual(args[args.index("--model")+1], str(self.root/"local model"))
        self.assertIn("--image-paths", args)
        (self.root/"second.png").write_bytes(engine.public_png(fixture(640)))
        refs = [b64(fixture()), b64(fixture(640))] * 5
        status, data = self.call(EDIT, dict(REQUEST, images=refs))
        self.assertEqual((status, len(data["data"])), (200, 1))
        args = json.loads(self.log.read_text())
        self.assertEqual(args[args.index("--image-paths")+1:args.index("--strength")],
                         ["source.png"] + [f"source-{i}.png" for i in range(2, 11)])
        self.assertEqual(self.call(EDIT, dict(REQUEST, images=refs+refs))[0], 400)
        self.assertEqual(list(self.sessions.iterdir()), [])
        (self.root/"local model"/"transformer"/"custom.py").touch()
        self.assertEqual(self.call(GEN, REQUEST)[0], 400)

    def test_h3(self):
        self.start("h3-image")
        req = {"model": MODEL, "prompt": "--output=/tmp/file", "size": "2048x2048"}
        status, data = self.call(GEN, req)
        self.assertEqual(status, 200)
        self.assertEqual(set(data["usage"]), {"generation_seconds", "estimated"})
        self.assertGreater(data["usage"]["generation_seconds"], 0)
        args = json.loads(self.log.read_text())
        self.assertEqual(args[1:4], ["generate", "--models", str(self.root/"local model")])
        self.assertIn("--prompt=--output=/tmp/file", args)
        self.assertEqual(args[args.index("--width")+1], "2048")
        self.assertNotIn("--reference", args)
        self.assertNotIn("--steps", args)
        self.assertGreaterEqual(int(args[args.index("--seed")+1]), 0)
        for extra in ({"size":"2112x2048"}, {"steps":8}, {"strength":0.7}):
            self.assertEqual(self.call(GEN, dict(req, **extra))[0], 400)
        for prompt in (PROMPT, "<Picture 1> " + PROMPT):
            edit = dict(req, prompt=prompt, image=b64(fixture()), steps=6)
            self.assertEqual(self.call(EDIT, edit)[0], 200)
            args = json.loads(self.log.read_text())
            self.assertIn("--prompt=<Picture 1> " + PROMPT, args)
            self.assertEqual(args[args.index("--reference")+1], "source.png")
        (self.root/"second.png").write_bytes(engine.public_png(fixture(640)))
        edit = dict(req, prompt=PROMPT, images=[b64(fixture()), b64(fixture(640))])
        self.assertEqual(self.call(EDIT, edit)[0], 200)
        args = json.loads(self.log.read_text())
        self.assertIn("--prompt=<Picture 1> <Picture 2> " + PROMPT, args)
        self.assertEqual(args[-4:], ["--reference", "source.png", "--reference", "source-2.png"])
        self.assertEqual(list(self.sessions.iterdir()), [])
        (self.root/"local model"/"tokenizer.json").unlink()
        self.assertEqual(self.call(GEN, req)[0], 400)

    def test_cancel(self):
        self.cancel("sd", REQUEST)

    def test_h3_cancel_stages(self):
        self.cancel("h3-image", dict(REQUEST, steps=6))

    def cancel(self, kind, request):
        self.start(kind)
        other = self.sessions/"glimmer-image-123-other"
        other.mkdir(parents=True)
        for closing in [False, True]:
            self.marker.unlink(missing_ok=True)
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
            self.addCleanup(conn.close)
            conn.request("POST", GEN, json.dumps(dict(request,prompt="wait")), AUTH)
            for _ in range(100):
                if self.marker.exists():
                    break
                time.sleep(0.02)
            pid = int(self.marker.read_text())
            self.assertEqual(len(list(self.sessions.glob(f"glimmer-image-{self.proc.pid}-*/prompt-cache.tmp"))), 1)
            self.assertEqual(self.call(GEN, REQUEST)[0], 429)
            if closing:
                self.stop()
            conn.close()
            for _ in range(100):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.02)
            else:
                self.fail("inference child was left running")
        self.assertEqual(list(self.sessions.iterdir()), [other])
        self.assertFalse(list(self.root.glob("glimmer-image-*")))


if __name__ == "__main__":
    unittest.main()
