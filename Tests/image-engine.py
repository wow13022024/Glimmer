"""Offline image adapter checks with simulated models and an optional M5 arithmetic check."""
import base64
from contextlib import nullcontext
import http.client
import io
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
VIDEO = "/v1/videos/generations"
CLIP = {"model": MODEL, "prompt": PROMPT, "size": "704x448", "seconds": 3}
VIDEO_SIZES = json.loads((ROOT/"Resources/ModelRules.json").read_text("utf-8"))["videoSizes"]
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
    def test_chunked_media_encoding(self):
        # Cover both padded base64 endings and a final complete triple.
        for tail in (0, 1, 2):
            data = b"abc" * 180000 + b"x" * tail
            usage = {"generation_seconds": 1.5, "estimated": False}
            handler = engine.Handler.__new__(engine.Handler)
            headers = {}
            handler.send_response = lambda code: self.assertEqual(code, 200)
            handler.send_header = headers.__setitem__
            handler.end_headers = lambda: None
            handler.wfile = io.BytesIO()
            with patch.object(engine.base64, "b64encode", wraps=base64.b64encode) as encode:
                handler.send_media(data, usage)
                self.assertGreater(encode.call_count, 1)
                self.assertLessEqual(max(len(call.args[0]) for call in encode.call_args_list), 256*1024)
            raw = handler.wfile.getvalue()
            self.assertEqual(headers["Content-Length"], str(len(raw)))
            decoded = json.loads(raw)
            self.assertEqual(decoded["data"], [{"b64_json": b64(data)}])
            self.assertEqual(decoded["usage"], usage)

    def test_adapter_excludes_pending_public_port(self):
        server = engine.Server
        with server(("127.0.0.1", 0), engine.Handler) as first:
            public = first.server_port
            def bind(address, handler):
                # Return the reserved port on the first OS allocation.
                if factory.call_count == 1:
                    return first
                self.assertNotEqual(first.fileno(), -1)
                return server(address, handler)
            with patch.object(engine, "Server", side_effect=bind) as factory:
                with engine.listen(0, public) as worker:
                    self.assertEqual(first.fileno(), -1)
                    self.assertNotEqual(worker.server_port, public)
                    self.assertEqual(worker.socket.getsockname(), ("127.0.0.1", worker.server_port))

    def test_pipeline_probe_checks_exports_without_loading_weights(self):
        def unused(*args, **kwargs):
            self.fail("preflight must not load weights")

        pipeline = SimpleNamespace(from_pretrained=unused)
        edit = SimpleNamespace(from_pipe=unused)
        packages = SimpleNamespace(LTXPipeline=pipeline, LTXImageToVideoPipeline=edit, FluxPipeline=pipeline)
        encoder = SimpleNamespace(encode_video=unused)
        with patch.object(importlib.util, "find_spec", return_value=True), patch.dict(sys.modules, {
                "diffusers": packages, "diffusers.utils": encoder, "av": SimpleNamespace(),
                "PIL": SimpleNamespace(Image=object()), "safetensors": SimpleNamespace(torch=object())}):
            engine.probe_pipeline("LTXPipeline")
            with self.assertRaises(AttributeError):
                engine.probe_pipeline("LTX2Pipeline")
            packages.LTX2Pipeline = pipeline
            packages.LTX2ImageToVideoPipeline = edit
            engine.probe_pipeline("LTX2Pipeline")
            encoder.encode_video = lambda frames, fps, output_path: None
            with self.assertRaises(TypeError):
                engine.probe_pipeline("LTX2Pipeline")
            engine.probe_pipeline("LTXPipeline")
            with self.assertRaises(AttributeError):
                engine.probe_pipeline("FluxPipeline")
            packages.FluxImg2ImgPipeline = edit
            engine.probe_pipeline("FluxPipeline")
            encoder.encode_video = None
            with self.assertRaises(ValueError):
                engine.probe_pipeline("LTXPipeline")
            with self.assertRaises(ValueError):
                engine.probe_pipeline("__class__")

    def test_extended_mp4(self):
        prefix = struct.pack(">I4s4s", 12, b"ftyp", b"mp42") + struct.pack(">I4s4s", 12, b"moov", b"data")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/"out.mp4"
            for size in (0, 16, 19, 20, 21, 2**32+20):
                data = prefix + struct.pack(">I4sQ4s", 1, b"mdat", size, b"data")
                path.write_bytes(data)
                if size == 20:
                    self.assertEqual(engine.video_bytes(path), data)
                else:
                    with self.assertRaises(RuntimeError):
                        engine.video_bytes(path)

    def test_video_dimensions(self):
        for kind in ("ltx-mlx", *engine.LTX):
            for size in [*VIDEO_SIZES, "256x256", "832x448"]:
                req, _ = engine.parameters(json.dumps(dict(CLIP, size=size)), MODEL, False, kind)
                self.assertEqual((req["width"], req["height"]), tuple(map(int, size.split("x"))))
            for size in ("192x256", "512x192", "1088x256", "256x1088", "1024x640", "1023x512",
                         "512x511", "0512x512", "512x0512", "512:512"):
                with self.subTest(kind=kind, size=size), self.assertRaises(ValueError):
                    engine.parameters(json.dumps(dict(CLIP, size=size)), MODEL, False, kind)
        for size in ("800x448", "448x800"):
            raw = json.dumps(dict(CLIP, size=size))
            for name in engine.LTX:
                engine.parameters(raw, MODEL, False, name)
            with self.assertRaises(ValueError):
                engine.parameters(raw, MODEL, False, "ltx-mlx")

    def test_video_index(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(importlib.util, "find_spec", return_value=True):
            root = Path(folder).resolve()
            args = SimpleNamespace(kind="ltx-diffusers", engine=None, model=root, id=MODEL, port=1)
            (root/"scheduler").mkdir()
            (root/"scheduler/scheduler_config.json").touch()
            (root/"tokenizer").mkdir()
            for part in ("transformer", "vae", "text_encoder"):
                (root/part).mkdir()
                (root/part/"config.json").touch()
                (root/part/"model.safetensors").write_bytes(b"mock-checkpoint")
            index = dict(_class_name="LTXPipeline", transformer=["diffusers", "LTXVideoTransformer3DModel"],
                         supported_resolutions=["1024x576"], supported_sizes=[[1024, 576]],
                         supported_aspect_ratios=["16:9", "9:16"])
            path = root/"model_index.json"
            path.write_text(json.dumps(index))
            self.assertEqual(engine.check_model(args), "LTXPipeline")
            for invalid in ({"transformer":["custom", "Untrusted"]}, {"extra":["transformers", "Missing"]}):
                path.write_text(json.dumps(dict(index, **invalid)))
                with self.assertRaises(ValueError):
                    engine.check_model(args)

    def test_video_diffusers(self):
        calls, saves, loads = [], [], []
        def pipe(**kw):
            calls.append(kw)
            sample = SimpleNamespace(float=lambda: SimpleNamespace(cpu=lambda: "audio"))
            return SimpleNamespace(frames=[["RGB"]], audio=[sample])
        pipe.to = lambda device: None
        pipe.vocoder = SimpleNamespace(config=SimpleNamespace(output_sampling_rate=48000))
        base = SimpleNamespace(from_pretrained=lambda *a, **kw: loads.append(kw) or pipe)
        image = SimpleNamespace(from_pipe=lambda obj: obj)
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False), float32="float",
                                backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)))
        image_io = SimpleNamespace(open=lambda *a, **kw: nullcontext(SimpleNamespace(convert=lambda mode: mode)))
        modules = {"torch": torch, "PIL": SimpleNamespace(Image=image_io),
                   "diffusers": SimpleNamespace(LTXPipeline=base, LTX2Pipeline=base,
                                                LTXImageToVideoPipeline=image, LTX2ImageToVideoPipeline=image),
                   "diffusers.utils": SimpleNamespace(encode_video=lambda frames, **kw: saves.append(kw))}
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, modules):
            for name in engine.LTX:
                (Path(folder)/"model_index.json").write_text(json.dumps({"_class_name": name}))
                generate = engine.load_diffusion(Path(folder), video=True)
                self.assertTrue(loads[-1]["local_files_only"] and loads[-1]["use_safetensors"])
                self.assertFalse(loads[-1]["trust_remote_code"])
                req, _ = engine.parameters(json.dumps(CLIP), MODEL, False, name)
                for count in (0, 1, 0):
                    generate(dict(req, references=count))
                    self.assertEqual(calls[-1]["num_frames"], 73)
                    self.assertEqual(calls[-1].get("image"), "RGB" if count else None)
                    self.assertEqual(saves[-1]["output_path"], "out.mp4")
                    self.assertEqual(saves[-1]["fps"], 24)
                    self.assertEqual(saves[-1].get("audio_sample_rate"), 48000 if name == "LTX2Pipeline" else None)

    def test_token_usage(self):
        for reported, expected in [
            ({"total_tokens": 73, "prompt_tokens": True}, {"total_tokens": 73}),
            ({"input_tokens_details": {"text_tokens": 13, "image_tokens": 320, "cached_tokens": 21},
              "output_tokens_details": {"video_tokens": 650}},
             {"prompt_tokens": 333, "completion_tokens": 650, "total_tokens": 983, "prompt_tokens_details": {"cached_tokens": 21}}),
            ({"output_tokens_details": {"image_tokens": 288}}, {"completion_tokens": 288}),
            ({"total_tokens": 8, "prompt_tokens_details": {"image_tokens": 99}}, {"total_tokens": 8}),
            ({"total_tokens": 8, "input_tokens": 5, "input_tokens_details": {"text_tokens": 2}}, {"total_tokens": 8, "prompt_tokens": 5}),
            ({"input_tokens": 12, "input_tokens_details": {"cached_tokens": 4, "other": 8}},
             {"prompt_tokens": 12, "prompt_tokens_details": {"cached_tokens": 4}}),
            ({"input_tokens": 0}, {"prompt_tokens": 0}),
            ({"output_tokens": 17, "input_tokens": -1}, {"completion_tokens": 17}),
            ({"prompt_tokens": 8, "output_tokens": 34}, {"prompt_tokens": 8, "completion_tokens": 34, "total_tokens": 42}),
            ({"prompt_tokens": "7"}, {"prompt_tokens": 10, "completion_tokens": 1024, "total_tokens": 1034}),
        ]:
            self.assertEqual(engine.token_usage(reported, 10, 1024), dict(expected, estimated=False))
        self.assertEqual(engine.token_usage({"input_tokens_details": {"audio_tokens": 56}}, 4, 0, estimated=True),
                         {"prompt_tokens": 56, "estimated": False})
        self.assertEqual(engine.token_usage(None, 8, 0), {"prompt_tokens": 8, "estimated": False})

    def test_media_usage_samples(self):
        # Pipelines send one usage object, without the desktop meters' stream or native timing fields.
        samples = json.loads(Path(__file__).with_name("media-usage.json").read_text("utf-8"))
        for name, frames, expected in samples:
            if len(frames) != 1 or set(frames[0]) != {"usage"}:
                continue
            with self.subTest(name=name):
                want = {key.replace("input_", "prompt_").replace("output_", "completion_"): value
                        for key, value in expected.items()}
                if "prompt_tokens" in want and "completion_tokens" in want:
                    want.setdefault("total_tokens", want["prompt_tokens"] + want["completion_tokens"])
                actual = engine.token_usage(frames[0]["usage"], None, 0)
                self.assertEqual(actual, dict(want, estimated=False))
                for key, value in actual.items():
                    if key.endswith("_tokens"):
                        self.assertIs(type(value), int)
                if "prompt_tokens_details" in actual:
                    self.assertIs(type(actual["prompt_tokens_details"]["cached_tokens"]), int)

    def test_media_usage_zero_and_fallback(self):
        zero = {"prompt_tokens_details": {"text_tokens": 0}, "input_tokens_details": {"text_tokens": 12},
                "output_tokens_details": {"image_tokens": 0, "reasoning_tokens": 9}}
        self.assertEqual(engine.token_usage(zero, 10, 1024, estimated=True),
                         dict(prompt_tokens=0, completion_tokens=0, total_tokens=0, estimated=False))
        for detail in [{}, {"reasoning_tokens": 5}, {"image_tokens": False}, {"image_tokens": -1},
                       {"image_tokens": 2.5}, {"image_tokens": float("nan")}, {"image_tokens": float("inf")},
                       {"image_tokens": 2147483648.0}]:
            self.assertEqual(engine.token_usage({"output_tokens_details": detail}, 10, 1024, estimated=True),
                             dict(prompt_tokens=10, completion_tokens=1024, total_tokens=1034, estimated=True))

    def test_media_usage_cache(self):
        pair = {"prompt_cache_hit_tokens": 27, "prompt_cache_miss_tokens": 73}
        expected = dict(prompt_tokens=100, prompt_tokens_details={"cached_tokens": 27}, estimated=False)
        for report in [pair, dict(pair, input_tokens=100), {"input_tokens": 100, "prompt_cache_hit_tokens": 27}]:
            self.assertEqual(engine.token_usage(report, 10, 1024, estimated=True), expected)
        self.assertEqual(engine.token_usage(dict(pair, input_tokens=90), 10, 1024),
                         dict(prompt_tokens=90, estimated=False))
        explicit = dict(pair, input_tokens=100, input_tokens_details={"cached_tokens": 0})
        self.assertEqual(engine.token_usage(explicit, 10, 1024), dict(expected, prompt_tokens_details={"cached_tokens": 0}))
        self.assertEqual(engine.token_usage(dict(pair, total_tokens=90), 10, 1024),
                         dict(total_tokens=90, estimated=False))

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
        args.kind = "ltx-mlx"
        args.dit_bytes = 20 * engine.GIB
        args.video_path = "/usr/bin:/bin"
        req["frames"] = 25
        for output, supported in [(b"  --low-ram   stream weights", True), (b"--low-ram-preview", False)]:
            with patch.object(subprocess, "check_output", return_value=output) as probe:
                self.assertNotIn("--low-ram", engine.command(args, req, [], 40 * engine.GIB))
                probe.assert_not_called()
                for _ in range(2):
                    self.assertEqual("--low-ram" in engine.command(args, req, [], 22 * engine.GIB), supported)
                probe.assert_called_once()
                self.assertEqual(probe.call_args.args[0][1:], ["generate","--help"])
                del args.ltx_streaming
        with patch.object(subprocess, "check_output", side_effect=subprocess.TimeoutExpired("help", 5)):
            self.assertNotIn("--low-ram", engine.command(args, req, [], 12 * engine.GIB))

    def test_staged_mlx_apis(self):
        calls = []
        def result(prompt, *, models, references, width, height, seed):
            calls.append((prompt, models, references, width, height, seed))
            return SimpleNamespace(image=SimpleNamespace(save=lambda path, format: calls.append((path, format))))
        class Distilled:
            def __init__(self, model_dir, low_memory):
                calls.append((model_dir, low_memory))
            def generate_and_save(self, prompt, output_path, width, height, num_frames, frame_rate, seed, image):
                calls.append((prompt, output_path, width, height, num_frames, frame_rate, image))
        modules = {"h3_image_mlx": SimpleNamespace(generate_result=result),
                   "ltx_pipelines_mlx.distilled": SimpleNamespace(DistilledPipeline=Distilled)}
        with patch.dict(sys.modules, modules):
            image = engine.load_staged_mlx(ROOT, engine.H3)
            video = engine.load_staged_mlx(ROOT, "ltx-mlx")
            self.assertEqual(calls.pop(), (str(ROOT), False))
            req = dict(prompt="<Picture 2> blue", width=704, height=448, references=2, frames=73)
            self.assertEqual(image(req), {"estimated":False})
            self.assertEqual(calls[0][:-1], ("<Picture 1> <Picture 2> blue", ROOT, ["source.png", "source-2.png"], 704, 448))
            self.assertTrue(0 <= calls[0][-1] < 2**32)
            self.assertEqual(calls[1], ("out.png", "PNG"))
            for count in [1, 0]:
                video(dict(req, references=count))
                self.assertEqual(calls.pop(), (req["prompt"], "out.mp4", 704, 448, 73, 24, "source.png" if count else None))
            self.assertEqual(len(calls), 2)
            modules["ltx_pipelines_mlx.distilled"].DistilledPipeline = object
            with self.assertRaises(TypeError):
                engine.load_staged_mlx(ROOT, "ltx-mlx")

    @unittest.skipUnless(os.name == "posix", "MLX engine groups require POSIX")
    def test_mlx_reuse_and_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            script = root/"worker.py"
            script.write_text(f"""
import os, sys, subprocess, time
from pathlib import Path
sys.path.insert(0, {str(ROOT/"Resources")!r})
import ImageEngine as engine
def load(model, kind):
    if kind == engine.H3:
        assert "H3_EMBED_CACHE" not in os.environ and os.environ["H3_GPU_BUDGET_MB"] == "24576"
    else:
        assert os.environ["PATH"] == str(model)
    def generate(req):
        assert os.getcwd() == os.environ["TMPDIR"]
        if req["prompt"] == "cancel":
            child = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(15)"])
            Path("pid").write_text(str(child.pid))
            child.wait()
        return dict(pid=os.getpid())
    return generate
engine.load_staged_mlx=load
engine.worker(Path(sys.argv[2]), sys.argv[3])
""", encoding="utf-8")
            for kind in engine.STAGED_MLX:
                with (engine.Server(("127.0.0.1", 0), engine.Handler) as server,
                      patch.object(engine, "__file__", str(script)),
                      patch.dict(os.environ, H3_EMBED_CACHE="untrusted")):
                    server.args = SimpleNamespace(kind=kind, engine=Path(sys.executable).parent/"cli",
                        model=root, weight_bytes=48*engine.GIB, video_path=str(root))
                    server.stopping = threading.Event()
                    self.assertFalse(server.prepare(16*engine.GIB))
                    self.assertIsNone(server.worker)
                    if kind == "ltx-mlx":
                        self.assertFalse(server.prepare(64*engine.GIB, preload=True))
                        self.assertIsNone(server.worker)
                        self.assertFalse(server.prepare(12*engine.GIB))
                        self.assertIsNone(server.worker)
                        self.assertTrue(server.prepare(64*engine.GIB))
                    else:
                        self.assertTrue(server.prepare(64*engine.GIB, preload=True))
                    first = server.worker
                    sock, client = socket.socketpair()
                    with sock, client:
                        for n in range(2):
                            work = root/f"{kind}-{n}"
                            work.mkdir()
                            if n:
                                self.assertTrue(server.prepare((12 if kind == "ltx-mlx" else 32)*engine.GIB))
                            server.run_worker(work, {"prompt":"ok"}, 0, sock, time.monotonic())
                            self.assertEqual(json.loads((work/"counts.json").read_text())["pid"], first.pid)
                        self.assertFalse(server.prepare(2*engine.GIB))
                        self.assertIsNotNone(first.poll())
                        self.assertIsNone(server.worker)
                        server.prepare(64*engine.GIB)
                        work = root/kind
                        work.mkdir()
                        def cancel():
                            for _ in range(200):
                                if (work/"pid").exists():
                                    break
                                time.sleep(0.01)
                            client.close()
                        thread = threading.Thread(target=cancel)
                        thread.start()
                        with self.assertRaises(ConnectionAbortedError):
                            server.run_worker(work, {"prompt":"cancel"}, 0, sock, time.monotonic())
                        thread.join()
                        self.assertIsNone(server.worker)
                        pid = int((work/"pid").read_text())
                        for _ in range(100):
                            try:
                                os.kill(pid, 0)
                            except ProcessLookupError:
                                break
                            time.sleep(0.02)
                        else:
                            self.fail("MLX subprocess remained after cancellation")

    @unittest.skipUnless(os.name == "posix" and (sys.platform == "darwin" or hasattr(os, "waitid")),
                         "Waiting without reaping requires waitid")
    def test_crashed_group_leader(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            code = """import subprocess, sys
from pathlib import Path
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
Path("child").write_text(str(child.pid))
raise SystemExit(4)
"""
            with subprocess.Popen([sys.executable, "-I", "-B", "-c", code],
                                  cwd=root, start_new_session=True) as leader:
                for _ in range(100):
                    if engine.poll_job(leader, True) is not None:
                        break
                    time.sleep(0.02)
                self.assertEqual(leader.returncode, 4)
                with patch.object(os, "killpg") as kill:
                    engine.terminate_job(leader, True)
                    kill.assert_not_called()
            pid = int((root/"child").read_text())
            for _ in range(100):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return
                time.sleep(0.02)
            self.fail("Child left running after its group leader exited")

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

    def test_driver_unavailable_falls_back_before_inference(self):
        with engine.Server(("127.0.0.1", 0), engine.Handler) as server:
            server.args = SimpleNamespace(kind=engine.H3, engine=Path(sys.executable).parent/"cli", model=ROOT)
            with patch.object(subprocess, "Popen", side_effect=OSError) as spawn:
                self.assertFalse(server.prepare(40*engine.GIB, preload=True))
                self.assertTrue(server.cli_only)
                self.assertIsNone(server.worker)
                self.assertFalse(server.prepare(40*engine.GIB))
                spawn.assert_called_once()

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
def load(model, video=False):
    assert video == (sys.argv[3] == "ltx-diffusers")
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
                # Failed staging must not strand a worker launched under memory pressure.
                self.assertFalse(server.prepare(2*engine.GIB))
                transient = server.worker
                with self.assertRaises(OSError):
                    server.run_worker(root/"missing", {}, 0, sock, time.monotonic())
                self.assertIsNone(server.worker)
                self.assertIsNotNone(transient.poll())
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

    def start(self, kind, managed=True, owner_pipe=False):
        if kind == "ltx-mlx":
            exe = self.root/"ltx-2-mlx"
            (self.root/"ffmpeg").symlink_to("/usr/bin/true")
            model = self.root/"local model"
            model.mkdir()
            for name in ("split_model", "embedded_config", "text_encoder_config", "tokenizer"):
                (model/(name+".json")).write_text("{}")
            for name in ("transformer-distilled", "text_encoder", "connector", "vae_decoder_conv",
                         "vae_encoder_conv", "audio_vae", "vocoder", "spatial_upscaler_x2_v1_0"):
                (model/(name+".safetensors")).write_bytes(b"mock-checkpoint")
        elif kind == "sd":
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
if Path(args[0]).name == "ltx-2-mlx":
    assert "--distilled" in args and "--frame-rate" in args and args[args.index("-o")+1] == "out.mp4"
    assert Path(shutil.which("ffmpeg")).parent == base
    if "--image" in args:
        assert Path("source.png").read_bytes()==(base/"fixture.png").read_bytes()
    if "--prompt=wait" not in args:
        boxes = (b"ftyp", b"moov") if "--prompt=truncated" in args else (b"ftyp", b"moov", b"mdat")
        Path("out.mp4").write_bytes(b"".join((12).to_bytes(4,"big")+box+b"data" for box in boxes))
        sys.exit(0)
if "generate" in args:
    assert Path(os.environ["TMPDIR"]).resolve() == Path.cwd()
    assert "H3_TEXT" not in os.environ or Path(args[0]).name == "ltx-2-mlx"
    if "--prompt=wait" in args:
        child = subprocess.Popen(["/bin/sleep", "40"])
        (base/"running.tmp").write_text(str(child.pid))
        (base/"running.tmp").replace(base/"running")
        child.wait()
if "wait" in args:
    (base/"running.tmp").write_text(str(os.getpid()))
    (base/"running.tmp").replace(base/"running")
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
        if owner_pipe:
            env["GLIMMER_IMAGE_OWNER_PIPE"] = "1"
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(ROOT/"Resources/ImageEngine.py"),
            "--model", str(model), "--engine", str(exe), "--kind", kind, "--id", MODEL, "--port", str(self.port)],
            env=env, stdin=subprocess.PIPE if owner_pipe else None)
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

    def test_owner_exit_with_partial_upload(self):
        self.start("sd", owner_pipe=True)
        with socket.create_connection(("127.0.0.1", self.port), timeout=2) as client:
            client.sendall((f"POST {GEN} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                            "Authorization: Bearer local-test\r\nContent-Type: application/json\r\n"
                            "Content-Length: 4096\r\n\r\n{").encode())
            time.sleep(0.1)
            self.assertEqual(self.call(GEN, REQUEST)[0], 429)
            self.proc.stdin.close()
            self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertFalse(self.log.exists())

    def test_sd(self):
        self.start("sd")
        self.assertEqual(self.call(VIDEO, CLIP)[0], 404)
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

    def test_video(self):
        self.start("ltx-mlx")
        self.assertEqual(self.call(VIDEO, CLIP, headers={})[0], 401)
        self.assertEqual(self.call(GEN, REQUEST)[0], 404)
        for bad in ({"seconds":True}, {"seconds":6}, {"seconds":0}, {"size":"1024x1024"},
                    {"images":[]}, {"image":"file:///tmp/test"}, {"steps":3}, {"output":"/tmp/out"}):
            self.assertEqual(self.call(VIDEO, dict(CLIP, **bad))[0], 400)
        self.assertFalse(self.log.exists())
        for i, size in enumerate(VIDEO_SIZES):
            seconds = i % 5 + 1
            req = dict(CLIP, prompt="--model=evil", seconds=seconds, size=size)
            if seconds > 3:
                req["image"] = b64(fixture())
            status, data = self.call(VIDEO, req)
            self.assertEqual(status, 200)
            self.assertEqual(base64.b64decode(data["data"][0]["b64_json"])[4:8], b"ftyp")
            self.assertGreater(data["usage"]["generation_seconds"], 0)
            argv = json.loads(self.log.read_text())
            self.assertIn("--prompt=--model=evil", argv)
            self.assertEqual([argv[argv.index(flag)+1] for flag in ("-W", "-H")], size.split("x"))
            self.assertEqual(argv[argv.index("-f")+1], str(24*seconds+1))
            self.assertEqual("--image" in argv, "image" in req)
            self.assertEqual(list(self.sessions.iterdir()), [])
        self.assertEqual(self.call(VIDEO, dict(CLIP, prompt="truncated"))[0], 502)
        (self.root/"local model"/"extension.py").touch()
        self.assertEqual(self.call(VIDEO, CLIP)[0], 400)
        self.assertEqual(list(self.sessions.iterdir()), [])

    def test_video_cancel_encoder(self):
        self.cancel("ltx-mlx", CLIP, VIDEO)

    def test_h3_cancel_stages(self):
        self.cancel("h3-image", dict(REQUEST, steps=6))

    def cancel(self, kind, request, route=GEN):
        self.start(kind)
        other = self.sessions/"glimmer-image-123-other"
        other.mkdir(parents=True)
        for closing in [False, True]:
            self.marker.unlink(missing_ok=True)
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
            self.addCleanup(conn.close)
            conn.request("POST", route, json.dumps(dict(request,prompt="wait")), AUTH)
            for _ in range(100):
                if self.marker.exists():
                    break
                time.sleep(0.02)
            pid = int(self.marker.read_text())
            self.assertEqual(len(list(self.sessions.glob(f"glimmer-image-{self.proc.pid}-*/prompt-cache.tmp"))), 1)
            self.assertEqual(self.call(route, request)[0], 429)
            if closing:
                self.stop()
            conn.close()
            if not closing:
                # The relay can release its permit before the old subprocess exits.
                self.assertEqual(self.call(route, request)[0], 200)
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
