"""Offline smoke test for the isolated MLX runtime, no downloaded model or Glimmer app."""
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
import mlx.core as mx
from mlx.utils import tree_flatten
from mlx_lm.models.llama import Model, ModelArgs
from tokenizers import Tokenizer, models, pre_tokenizers
from transformers import PreTrainedTokenizerFast

entry = Path(sys.argv[1]).resolve()
command = [sys.executable, "-I", "-B", entry]


def make_fixture(folder):
    config = dict(model_type="llama", hidden_size=32, intermediate_size=64, num_hidden_layers=1,
                  num_attention_heads=2, rms_norm_eps=1e-5, vocab_size=8, max_position_embeddings=512)
    (folder / "config.json").write_text(json.dumps(config))
    mx.random.seed(42)
    model = Model(ModelArgs(**config))
    mx.save_safetensors(str(folder / "model.safetensors"), dict(tree_flatten(model.parameters())))
    vocab = {t: i for i, t in enumerate("unk bos eos Hi Hello test model answer".split())}
    tok = Tokenizer(models.WordLevel(vocab, unk_token="unk"))
    tok.pre_tokenizer = pre_tokenizers.Whitespace()
    tokenizer = PreTrainedTokenizerFast(tokenizer_object=tok, unk_token="unk", bos_token="bos", eos_token="eos")
    tokenizer.chat_template = "{% for m in messages %}{{ m['content'] }} {% endfor %}"
    tokenizer.save_pretrained(str(folder))


def request(port, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=35)
    try:
        if body is None:
            conn.request("GET", "/v1/models")
        else:
            conn.request("POST", "/v1/chat/completions", json.dumps(body), {"Content-Type": "application/json"})
        res = conn.getresponse()
        return res.status, res.read()
    finally:
        conn.close()


def check(folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {k: v for k, v in os.environ.items() if k in ("HOME", "TMPDIR", "LANG", "LC_ALL", "USER")}
    env.update(PATH="/usr/bin:/bin", NO_PROXY="*")
    with subprocess.Popen([*command, str(port), folder, "32"], cwd=entry.parent, env=env) as proc:
        try:
            for _ in range(300):
                assert proc.poll() is None, proc.returncode
                try:
                    status, body = request(port)
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            else:
                raise TimeoutError("MLX startup")
            assert status == 200 and json.loads(body)["data"] == [{"id": "default_model", "object": "model"}]
            base = dict(model="default_model", messages=[dict(role="user", content="Hi")], max_tokens=1)
            status, body = request(port, base)
            assert status == 200 and json.loads(body)["choices"], body
            for extra in [dict(model="other"), dict(adapters="other"), dict(draft_model="other"),
                          dict(messages=[dict(role="user", content=[dict(type="image_url", image_url={"url":"https://example.invalid/"})])])]:
                assert request(port, {**base, **extra})[0] == 400
            status, body = request(port, dict(base, stream=True, stream_options=dict(include_usage=True)))
            assert status == 200 and b"[DONE]" in body and b'"usage"' in body, body
            status, body = request(port, dict(base, messages=[dict(role="user", content="Hi " * 50)]))
            assert status >= 400 and "上下文" in json.loads(body)["error"], (status, body)
        finally:
            proc.terminate()
            proc.wait(timeout=10)
    print("MLX offline launch, model ID, warmup, request isolation, SSE usage, context limit and stop OK")


types = json.loads(subprocess.check_output([*command, "--check"]))["types"]
assert {"llama", "qwen3", "mistral"} <= set(types) and "cache" not in types
with tempfile.TemporaryDirectory(prefix="Glimmer MLX 测试 ") as tmp:
    directory = Path(tmp)
    make_fixture(directory)
    check(directory)
