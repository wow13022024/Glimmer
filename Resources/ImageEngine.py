"""Private, loopback-only adapter for local image and video generation."""
import argparse
import base64
import hmac
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MFLUX = {
    # command suffix, registry base name, tokenizer directory
    "qwen21": ("qwen-2.1", "qwen-image-2.1", "processor"),
    "qwen21-turbo": ("qwen-2.1", "qwen-image-2.1-turbo", "processor"),
    "flux2-klein-4b": ("flux2", "flux2-klein-4b", "tokenizer"),
    "flux2-klein-9b": ("flux2", "flux2-klein-9b", "tokenizer"),
    "flux3-klein": ("flux3", "flux3-image-klein", "text_encoder"),
    "z-image": ("z-image", "z-image", "tokenizer"),
    "z-image-turbo": ("z-image-turbo", "z-image-turbo", "tokenizer"),
}
IMG2IMG = {
    "StableDiffusionPipeline": "StableDiffusionImg2ImgPipeline",
    "StableDiffusionXLPipeline": "StableDiffusionXLImg2ImgPipeline",
    "StableDiffusion3Pipeline": "StableDiffusion3Img2ImgPipeline",
    "FluxPipeline": "FluxImg2ImgPipeline",
    "QwenImagePipeline": "QwenImageImg2ImgPipeline",
    "ZImagePipeline": "ZImageImg2ImgPipeline",
}
EDIT_ONLY = {"QwenImageEditPipeline", "QwenImageEditPlusPipeline", "FluxKontextPipeline"}
PIPELINES = set(IMG2IMG) | EDIT_ONLY | {"QwenImage21Pipeline", "Flux2KleinPipeline"}
LTX = {"LTXPipeline": "LTXImageToVideoPipeline", "LTX2Pipeline": "LTX2ImageToVideoPipeline"}
VIDEO_KINDS = ("ltx-mlx", "ltx-diffusers")
MAX_VIDEO = 32 * 1024**2
MAX_BODY = 16 * 1024**2
MAX_SOURCE_BYTES = 64 * 1024**2
MAX_EDIT_BODY = 86 * 1024**2  # Base64 of 64 MiB, plus JSON framing.
H3 = "h3-image"
STAGED_MLX = (H3, "ltx-mlx")
GIB = 1024**3
RESERVE = 10 * GIB  # Workspace, decoder, cache and OS headroom beyond checkpoint size.
H3_RESERVE = 28 * GIB  # 24 GiB stage budget plus system headroom.
# Only these pipelines condition one result on a set of references. Other
# pipelines may accept lists as independent batch jobs, which we never start.
MULTI_LIMITS = {
    H3: 16, "qwen21": 10, "qwen21-turbo": 10, "flux3-klein": 10,
    "flux2-klein-4b": 32, "flux2-klein-9b": 32,
    "QwenImageEditPlusPipeline": 32, "Flux2KleinPipeline": 32, "QwenImage21Pipeline": 32,
}
PNG = b"\x89PNG\r\n\x1a\n"
OFFLINE = dict(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_DATASETS_OFFLINE="1",
               HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
               PYTHONNOUSERSITE="1", PYTHONUTF8="1")


def require(ok):
    if not ok:
        raise ValueError("Invalid request or local model")


def probe_pipeline(name):
    # Called only before switching or launching. Never import modules from a checkpoint.
    require(sys.version_info >= (3, 9) and (name in PIPELINES or name in LTX))
    modules = ("diffusers", "torch", "transformers", "PIL", "safetensors")
    require(all(importlib.util.find_spec(lib) for lib in modules))
    if name in LTX:
        import av  # Verify native PyAV bindings can load, not just package metadata.
        from diffusers.utils import encode_video
        require(callable(encode_video))
        audio = dict(audio=None, audio_sample_rate=24000) if name == "LTX2Pipeline" else {}
        inspect.signature(encode_video).bind([], fps=24, output_path="out.mp4", **audio)
    import diffusers
    from PIL import Image
    from safetensors import torch as safe_torch

    # Diffusers lazily resolves these classes. An older install can have all
    # packages present while lacking the selected pipeline or its edit path.
    require(callable(getattr(diffusers, name).from_pretrained))
    edit = LTX.get(name) or IMG2IMG.get(name)
    if edit:
        require(callable(getattr(diffusers, edit).from_pipe))


def check_ltx_mlx(folder, exe):
    # Gemma 4 is bundled with the 2.5 pack. Older 2.3 packs need a separate download.
    require(os.name == "posix" and exe.name == "ltx-2-mlx" and folder.is_dir())
    for name in ("split_model", "embedded_config", "text_encoder_config"):
        path = folder/(name + ".json")
        require(path.stat().st_size <= 1024**2 and isinstance(json.loads(path.read_text("utf-8")), dict))
    require((folder/"tokenizer.json").stat().st_size > 0)
    sizes = {}
    for name in ("text_encoder", "connector", "transformer-distilled", "vae_encoder_conv",
                 "vae_decoder_conv", "audio_vae", "vocoder", "spatial_upscaler_x2_v1_0"):
        path = folder/(name + ".safetensors")
        info = path.stat()
        require(stat.S_ISREG(info.st_mode) and info.st_size > 8)
        sizes[name] = info.st_size
    # Finder launches with a minimal PATH. Never search relative to a checkpoint or job.
    bins = [str(exe.parent), *os.get_exec_path(), "/opt/homebrew/bin", "/usr/local/bin"]
    search = os.pathsep.join(p for p in bins if Path(p).is_absolute())
    ffmpeg = shutil.which("ffmpeg", path=search)
    require(ffmpeg and not Path(ffmpeg).resolve().is_relative_to(folder.resolve()))
    return search, sum(sizes.values()), sizes["transformer-distilled"]


def check_model(args):
    folder, exe = args.model, args.engine
    require(not str(folder).startswith(("//", "\\\\")))
    require(folder.is_absolute() and folder.exists() and args.id.strip() and 0 <= args.port < 65536)
    if exe:
        require(not str(exe).startswith(("//", "\\\\")))
        require(exe.is_absolute() and exe.is_file() and os.access(exe, os.X_OK))
        require(not exe.resolve().is_relative_to(folder.resolve()))
        if args.kind == "ltx-mlx":
            require(not any(folder.glob("*.py")) and not any(folder.glob("*/*.py")))
            args.video_path, args.weight_bytes, args.dit_bytes = check_ltx_mlx(folder, exe)
            return args.kind
        if args.kind == "sd":
            require(exe.name.lower() in ("sd-cli", "sd-cli.exe") and folder.is_file()
                    and folder.suffix.lower() == ".safetensors" and folder.stat().st_size > 8)
            return args.kind
        if args.kind == H3:
            require(os.name == "posix" and exe.name == "h3-image-mlx")
            require((folder/"tokenizer.json").is_file() and (folder/"vae/config.json").is_file())
            components = ("diffusion_models", "vae", "text_encoders")
        else:
            require(args.kind in MFLUX)
            suffix, _, tokenizer = MFLUX[args.kind]
            require(exe.name == "mflux-generate-" + suffix and (folder/tokenizer/"tokenizer.json").is_file())
            components = ("transformer", "vae", "text_encoder")
    else:
        video = args.kind == "ltx-diffusers"
        require((args.kind == "diffusers" or video) and all(importlib.util.find_spec(lib) for lib in
                ("diffusers", "torch", "PIL", "transformers", "safetensors")))
        index = json.loads((folder/"model_index.json").read_text("utf-8"))
        require(isinstance(index, dict) and index.get("_class_name") in (LTX if video else PIPELINES))
        require((folder/"scheduler"/"scheduler_config.json").is_file())
        for key, spec in index.items():
            require(re.fullmatch(r"\w+", key))
            if video and key in ("supported_resolutions", "supported_sizes", "supported_aspect_ratios"):
                continue  # Capability lists, not [library, class] component declarations.
            if isinstance(spec, list) and spec != [None, None]:
                require(len(spec) == 2 and spec[0] in ("diffusers", "transformers", "stable_diffusion")
                        and isinstance(spec[1], str) and re.fullmatch(r"[A-Za-z_]\w*", spec[1]))
                require((folder/key).is_dir())
        components = ["unet" if "unet" in index else "transformer", "vae", "text_encoder"]
        if video:
            require(importlib.util.find_spec("av") and (folder/"tokenizer").is_dir() and "unet" not in index)
            if index["_class_name"] == "LTX2Pipeline":
                components.extend(["audio_vae", "connectors", "vocoder"])
            components.extend(k for k in ("duration_head", "prompt_enhancer") if index.get(k) and index[k][0])
        components.extend(k for k in ("text_encoder_2", "text_encoder_3", "image_encoder", "safety_checker")
                          if index.get(k) and index[k][0])
    # Never load repository-supplied Python custom components or pickle-only models.
    require(not any(folder.glob("*.py")) and not any(folder.glob("*/*.py")))
    args.weight_bytes = 0
    for directory in components:
        require(exe or (folder/directory/"config.json").is_file())
        weights = list((folder/directory).glob("*.safetensors"))
        require(weights)
        for path in weights:
            info = path.stat()
            require(stat.S_ISREG(info.st_mode) and info.st_size > 8)
            args.weight_bytes += info.st_size
        for shard in (folder/directory).glob("*.safetensors.index.json"):
            names = set(json.loads(shard.read_text("utf-8"))["weight_map"].values())
            require(names and names.issubset({p.name for p in weights}))
    return args.kind if exe else index["_class_name"]


def image_size(data):
    if data.startswith(PNG + b"\0\0\0\rIHDR") and len(data) > 32:
        return struct.unpack_from(">II", data, 16)
    if data[:2] == b"\xff\xd8":
        pos = 2
        while pos + 9 <= len(data) and data[pos] == 255:
            marker, length = struct.unpack_from(">BH", data, pos + 1)
            require(length >= 2 and pos + 2 + length <= len(data))
            if marker in (192, 193, 194):
                h, w = struct.unpack_from(">HH", data, pos + 5)
                return w, h
            pos += length + 2
    raise ValueError("Unsupported image")


def public_png(data):
    # Strip prompts, file paths and EXIF embedded in command-line renderer output.
    require(data.startswith(PNG))
    view = memoryview(data)
    output, at, pixels = bytearray(PNG), 8, False
    while at + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, at)
        end = at + 12 + length
        require((kind == b"IHDR") == (at == 8))
        require(end <= len(data) and zlib.crc32(view[at+4:end-4]) == struct.unpack_from(">I", data, end-4)[0])
        if kind in (b"IHDR", b"IDAT", b"IEND", b"PLTE", b"tRNS", b"sRGB", b"gAMA"):
            output.extend(view[at:end])
        if kind == b"IDAT":
            pixels = True
        if kind == b"IEND" and pixels and length == 0:
            return output
        at = end
    raise ValueError("Incomplete output")


def max_side(kind):
    return 2048 if kind == H3 else 1536


def parameters(raw, model, edit, kind=None):
    data = json.loads(raw)
    del raw
    video = kind == "ltx-mlx" or kind in LTX
    fields = {"model", "prompt", "image", "size", "n", "response_format"}
    fields.update({"seconds"} if video else {"images", "steps", "strength"})
    require(isinstance(data, dict) and set(data) <= fields)
    require(data.get("model") == model and data.get("response_format", "b64_json") == "b64_json")
    require(type(data.get("n", 1)) is int and data.get("n", 1) == 1)
    prompt, size = data.get("prompt"), data.get("size", "704x448" if video else "1024x1024")
    require(isinstance(prompt, str) and prompt.strip() and len(prompt) <= 4096 and "\0" not in prompt)
    prompt.encode("utf-8")
    require(isinstance(size, str) and re.fullmatch(r"[0-9]{3,4}x[0-9]{3,4}", size))
    w, h = map(int, size.split("x"))
    req = dict(prompt=prompt.strip(), width=w, height=h)
    if video:
        # Distilled MLX runs the first stage at half resolution on a 32-pixel grid.
        stride = 64 if kind == "ltx-mlx" else 32
        require(size == f"{w}x{h}" and w*h <= 1024*576)
        require(all(256 <= n <= 1024 and not n % stride for n in (w, h)))
        seconds = data.get("seconds", 3)
        require(type(seconds) is int and 1 <= seconds <= 5)
        req["frames"] = 24 * seconds + 1  # LTX requires 8k + 1 frames.
    else:
        require(all(512 <= n <= max_side(kind) and not n % 64 for n in (w, h)))
        steps, strength = data.get("steps", 6 if kind == H3 else 8), data.get("strength", 0.7)
        require(type(steps) is int and 1 <= steps <= 80)
        require(type(strength) in (int, float) and 0.1 <= strength <= 1)
        # This checkpoint supplies its own six-step schedule. The CLI's --steps is Qwen-only.
        if kind == H3:
            require(steps == 6 and "strength" not in data)
        req.update(steps=steps, strength=strength)
        require(len({"image", "images"}.intersection(data)) == int(edit))
    if "images" in data:
        encoded = data["images"]
        require(isinstance(encoded, list) and 2 <= len(encoded) <= MULTI_LIMITS.get(kind, 1))
    else:
        encoded = [data["image"]] if "image" in data else []
    sources = []
    total = 0
    for index, item in enumerate(encoded):
        require(isinstance(item, str) and len(item) <= 4 * ((10 * 1024**2 + 2) // 3))
        image = base64.b64decode(item, validate=True)
        encoded[index] = None  # Release each base64 string as the decoded sources accumulate.
        total += len(image)
        require(len(image) <= 10 * 1024**2 and total <= MAX_SOURCE_BYTES)
        size = image_size(image)
        require(all(0 < n <= 4096 for n in size))
        if kind == H3:
            require(max(size) * 1024**2 <= min(size) * 12_845_056)
        sources.append(public_png(image) if image.startswith(PNG) else image)
    return req, sources


def source_name(index):
    return "source.png" if index == 0 else f"source-{index+1}.png"


def token_count(value):
    # Match both desktop meters for integral JSON numbers, excluding booleans.
    if type(value) is float and value.is_integer():
        value = int(value)
    return value if type(value) is int and 0 <= value <= 0x7fffffff else None


def media_count(reported, direction, alias):
    # Both spellings can contribute channels, but a repeated channel (even
    # zero) belongs to the first spelling. Cache and reasoning are subsets.
    channels = {}
    for name in (direction, alias):
        details = reported.get(name + "_tokens_details")
        if not isinstance(details, dict):
            continue
        values = {k: token_count(details[k]) for k in ("text_tokens", "image_tokens", "audio_tokens", "video_tokens")
                  if details.get(k) is not None}
        if None not in values.values():
            for key, value in values.items():
                channels.setdefault(key, value)
    return token_count(sum(channels.values())) if channels else None


def token_usage(reported, count, visual, estimated=False):
    """Prefer a pipeline's counters, even when it reports only one field."""
    usage = {}
    if isinstance(reported, dict):
        for keys in (("prompt_tokens", "input_tokens"), ("completion_tokens", "output_tokens"), ("total_tokens",)):
            for key in keys:
                value = token_count(reported.get(key))
                if value is not None:
                    usage[keys[0]] = value
                    break
        cached = None
        for field in ("prompt_tokens_details", "input_tokens_details"):
            details = reported.get(field)
            if isinstance(details, dict):
                cached = token_count(details.get("cached_tokens"))
                if cached is not None:
                    break
        hit = token_count(reported.get("prompt_cache_hit_tokens"))
        miss = token_count(reported.get("prompt_cache_miss_tokens"))
        # A consistent hit/miss pair describes the whole prompt, including
        # channels that may be absent from the per-modality breakdown.
        paired_hit = cached if cached is not None else hit
        if ("prompt_tokens" not in usage and paired_hit is not None and miss is not None
                and (hit is None or hit == paired_hit)):
            prompt = paired_hit + miss
            total = usage.get("total_tokens")
            output = usage.get("completion_tokens")
            fits = total is None or (prompt <= total if output is None else prompt + output == total)
            if token_count(prompt) is not None and fits:
                usage["prompt_tokens"] = prompt
        breakdown = {}
        for direction, alias in (("prompt", "input"), ("completion", "output")):
            key = direction + "_tokens"
            if key in usage:
                continue
            value = media_count(reported, direction, alias)
            if value is not None:
                breakdown[key] = value
        known = usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0)
        if "total_tokens" not in usage or known + sum(breakdown.values()) <= usage["total_tokens"]:
            usage.update(breakdown)
        prompt = usage.get("prompt_tokens", -1)
        if cached is not None and cached <= prompt:
            usage["prompt_tokens_details"] = {"cached_tokens": cached}
        elif hit is not None and hit <= prompt and (miss is None or hit + miss == prompt):
            usage["prompt_tokens_details"] = {"cached_tokens": hit}
    if usage:
        estimated = reported.get("estimated") is True
    else:
        if count is not None:
            usage["prompt_tokens"] = count
        if visual:
            usage["completion_tokens"] = visual
    if "prompt_tokens" in usage and "completion_tokens" in usage:
        usage.setdefault("total_tokens", usage["prompt_tokens"] + usage["completion_tokens"])
    return dict(usage, estimated=estimated)


def load_diffusion(model, video=False):
    import diffusers
    import torch

    config = json.loads((model/"model_index.json").read_text("utf-8"))
    name = config["_class_name"]
    require(name in (LTX if video else PIPELINES))
    device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    dtype = torch.float32 if device == "cpu" else torch.float16
    if device != "cpu" and (video or name.startswith(("Qwen", "Flux", "ZImage"))):
        if device == "mps" or torch.cuda.is_bf16_supported():
            dtype = torch.bfloat16
    # SD3 checkpoints saved without the optional T5 encoder require explicit nulls.
    optional = {}
    if name == "StableDiffusion3Pipeline" and config.get("text_encoder_3") == [None, None]:
        optional.update(text_encoder_3=None, tokenizer_3=None)
    base = getattr(diffusers, name).from_pretrained(
        str(model), local_files_only=True, trust_remote_code=False, use_safetensors=True, torch_dtype=dtype, **optional)
    offload = video and device == "cuda" and importlib.util.find_spec("accelerate") is not None
    if not offload:
        base.to(device)
    edit = None
    active = None

    def generate(req):
        nonlocal edit, active
        count = req["references"]
        require(type(count) is int and 0 <= count <= MULTI_LIMITS.get(name, 1))
        require(count or name not in EDIT_ONLY)
        if count and (video or name in IMG2IMG):
            if edit is None:
                edit = getattr(diffusers, LTX[name] if video else IMG2IMG[name]).from_pipe(base, **optional)
                if not offload:
                    edit.to(device)
            pipeline = edit
        else:
            pipeline = base
        if video:
            if offload and active is not pipeline:
                if active is not None:
                    active.remove_all_hooks()
                pipeline.enable_model_cpu_offload()
                active = pipeline
            return ltx_video(pipeline, req, name)
        return diffusion(pipeline, req, name, config, model)

    return generate


def ltx_video(pipeline, req, name):
    from diffusers.utils import encode_video
    from PIL import Image

    args = dict(prompt=req["prompt"], width=req["width"], height=req["height"],
                num_frames=req["frames"], frame_rate=24, output_type="pil")
    if req["references"]:
        with Image.open(source_name(0), formats=["PNG", "JPEG"]) as src:
            args["image"] = src.convert("RGB")
    result = pipeline(**args)
    audio = {}
    if name == "LTX2Pipeline":
        audio = dict(audio=result.audio[0].float().cpu(),
                     audio_sample_rate=pipeline.vocoder.config.output_sampling_rate)
    encode_video(result.frames[0], fps=24, output_path="out.mp4", **audio)
    return dict(estimated=False)


def diffusion(pipeline, req, name, config, model):
    import torch
    from PIL import Image

    count = req["references"]
    args = dict(prompt=req["prompt"], num_inference_steps=req["steps"])
    call = inspect.signature(pipeline.__call__).parameters
    if "width" in call and "height" in call:
        args.update(width=req["width"], height=req["height"])
    if count:
        images = []
        for index in range(count):
            with Image.open(source_name(index), formats=["PNG", "JPEG"]) as src:
                images.append(src.convert("RGB"))
        if "strength" in call:
            images[0] = images[0].resize((req["width"], req["height"]))
            args["strength"] = max(req["strength"], 1 / req["steps"])
        args["image"] = images if count > 1 else images[0]
    if name == "ZImagePipeline" and "turbo" in str(model).lower():
        args["guidance_scale"] = 0.0
    if name == "Flux2KleinPipeline" and config.get("is_distilled", True):
        args["guidance_scale"] = 1.0

    # First conditional prompt only. Exclude padding, duplicate encoders and CFG negatives.
    counts = []
    def record_tokens(module, positional, kwargs):
        ids = kwargs.get("input_ids")
        if ids is None and positional:
            ids = positional[0]
        if ids is None or counts:
            return
        mask = kwargs.get("attention_mask")
        if mask is not None and mask.ndim == 2:
            counts.append(int(mask[0].sum().item()))
            return
        seq = ids[0].tolist()
        tokenizer = getattr(pipeline, "tokenizer", None)
        pad = getattr(tokenizer, "pad_token_id", None)
        eos = getattr(tokenizer, "eos_token_id", None)
        while seq and seq[-1] == pad:
            seq.pop()
        counts.append(len(seq) + int(pad is not None and pad == eos and len(seq) < ids.shape[-1]))

    hook = pipeline.text_encoder.register_forward_pre_hook(record_tokens, with_kwargs=True)
    try:
        with torch.inference_mode():
            result = pipeline(**args)
    finally:
        hook.remove()
    out = result.images[0]
    out.save("out.png", format="PNG")
    scale = 0
    if hasattr(pipeline, "transformer"):
        patch = 1 if name == "QwenImage21Pipeline" else 2
        if name == "StableDiffusion3Pipeline":
            patch = pipeline.patch_size
        scale = pipeline.vae_scale_factor * patch
    # Count one visual-token grid, never one per denoising step. UNets have no such grid.
    visual = (out.width // scale) * (out.height // scale) if scale else 0
    return token_usage(getattr(result, "usage", None), counts[0] if counts else None, visual)


def accelerate_qwen(transformer):
    """Use the M5 tensor units for large Q8 projections. Keep the stored model quantized."""
    import mlx.core as mx
    if not re.match(r"Apple M5\b", mx.device_info().get("device_name", "")):
        return
    from mlx import nn
    from mlx.utils import tree_map

    # Each group writes a complete 128 x 64 tile. Accumulate in float32 before rounding once.
    kernel = mx.fast.metal_kernel(
        name="glimmer_qwen_bf16", input_names=["x", "w"], output_names=["y"],
        header="""#include <metal_tensor>
#include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>
using namespace mpp::tensor_ops;
""", source="""
    constexpr auto desc = matmul2d_descriptor(128, 64, 64, false, true, false,
                                              matmul2d_descriptor::mode::multiply_accumulate);
    matmul2d<desc, execution_simdgroups<4>> op;
    using Matrix = tensor<device bfloat, dextents<int, 2>, tensor_inline>;
    const int rows = x_shape[0], cols = w_shape[0], depth = x_shape[1];
    Matrix input((device bfloat*)x, dextents<int, 2>(depth, rows));
    Matrix weights((device bfloat*)w, dextents<int, 2>(depth, cols));
    Matrix output((device bfloat*)y, dextents<int, 2>(cols, rows));
    int row = 128 * threadgroup_position_in_grid.y;
    int col = 64 * threadgroup_position_in_grid.x;
    using Left = decltype(input.slice<64, 128>(0, row));
    using Right = decltype(weights.slice<64, 64>(0, col));
    auto sum = op.get_destination_cooperative_tensor<Left, Right, float>();
    for (int i = 0; i < sum.get_capacity(); ++i) sum[i] = 0;
    for (int k = 0; k < depth; k += 64) {
        auto a = input.slice<64, 128>(k, row);
        auto b = weights.slice<64, 64>(k, col);
        op.run(a, b, sum);
    }
    auto result = op.get_destination_cooperative_tensor<Left, Right, bfloat>();
    for (int i = 0; i < sum.get_capacity(); ++i) result[i] = bfloat(sum[i]);
    auto tile = output.slice<64, 128>(col, row);
    result.store(tile);
""")

    def project(x, w):
        rows, cols = x.shape[0], w.shape[0]
        return kernel(inputs=[x, w], grid=(cols // 64 * 128, rows // 128, 1), threadgroup=(128, 1, 1),
                      output_shapes=[(rows, cols)], output_dtypes=[mx.bfloat16])[0]

    class Projection(nn.Module):
        def __init__(self, linear):
            super().__init__()
            self.linear = linear

        def __call__(self, x):
            layer = self.linear
            if x.dtype != mx.bfloat16 or x.shape[-1] != layer.weight.shape[1] * 4 or x.size // x.shape[-1] < 512:
                return layer(x)
            # Expand only the current projection, not a second copy of the whole transformer.
            w = mx.dequantize(layer.weight, layer.scales, layer.biases,
                              group_size=layer.group_size, bits=8, dtype=mx.bfloat16)
            flat = x.reshape(-1, x.shape[-1])
            pad = -flat.shape[0] % 128
            padded = mx.pad(flat, [(0, pad), (0, 0)]) if pad else flat
            return project(padded, w)[:flat.shape[0]].reshape(*x.shape[:-1], w.shape[0])

    def adapt(layer):
        if (type(layer) is nn.QuantizedLinear and layer.bits == 8 and layer.mode == "affine"
                and "bias" not in layer and layer.weight.dtype == mx.uint32 and layer.scales.dtype == mx.bfloat16
                and layer.weight.shape[0] % 64 == 0 and layer.weight.shape[1] % 16 == 0):
            return Projection(layer)
        return layer

    # Validate the local MLX / Metal combination before replacing any layer.
    sample = (mx.arange(128 * 128).reshape(128, 128) % 5).astype(mx.bfloat16)
    require(mx.array_equal(project(sample, sample), sample @ sample.T).item())
    layers = tree_map(adapt, transformer.leaf_modules(), is_leaf=nn.Module.is_module)
    transformer.update_modules(layers)


def load_qwen(model, kind):
    import mlx.core as mx
    from mflux.models.common.resolution.config_resolution import ConfigResolution
    from mflux.models.qwen21.variants.edit.qwen_image_21_edit import QwenImage21Edit
    from tokenizers import Tokenizer

    # The complete edit checkpoint handles both modes, with one shared encoder and DiT.
    require({"image_paths", "strength", "use_kv_cache"} <= set(inspect.signature(QwenImage21Edit.generate_image).parameters))
    mx.set_cache_limit(GIB)
    config = ConfigResolution.resolve(MFLUX[kind][1])
    pipeline = QwenImage21Edit(model_path=str(model), model_config=config)
    mx.eval(pipeline.parameters())
    if getattr(pipeline, "bits", None) == 8:
        try:
            accelerate_qwen(pipeline.transformer)
        except (AttributeError, ImportError, RuntimeError, TypeError, ValueError):
            pass  # Older MLX and Metal versions use MFLUX's ordinary projections.
    tokenizer = Tokenizer.from_file(str(model/"processor/tokenizer.json"))
    tokenizer.no_padding()

    def generate(req):
        paths = [source_name(i) for i in range(req["references"])]
        result = pipeline.generate_image(seed=secrets.randbits(32), prompt=req["prompt"],
            width=req["width"], height=req["height"], num_inference_steps=req["steps"],
            image_paths=paths, strength=req["strength"] if paths else 1.0, use_kv_cache=True)
        # Keep weights only. MFLUX would otherwise retain every prompt and its embedding.
        getattr(pipeline, "prompt_cache", {}).clear()
        image = result.image
        image.save("out.png", format="PNG")
        count = len(tokenizer.encode(req["prompt"]).ids)
        return token_usage(getattr(result, "usage", None), count, (image.width // 16) * (image.height // 16), estimated=True)
    return generate


def h3_prompt(prompt, count):
    labels = [f"<Picture {i+1}>" for i in range(count)]
    return " ".join([label for label in labels if label not in prompt] + [prompt])


def load_staged_mlx(model, kind):
    if kind == H3:
        # H3 owns its isolated GPU stages. Reuse the Python driver, never prompt embeddings.
        from h3_image_mlx import generate_result
        inspect.signature(generate_result).bind("", models=model, width=512, height=512, seed=0, references=[])

        def image(req):
            refs = [source_name(i) for i in range(req["references"])]
            result = generate_result(h3_prompt(req["prompt"], len(refs)), models=model, references=refs,
                                     width=req["width"], height=req["height"], seed=secrets.randbits(32))
            result.image.save("out.png", format="PNG")
            return token_usage(getattr(result, "usage", None), None, 0)
        return image

    from ltx_pipelines_mlx.distilled import DistilledPipeline
    pipeline = DistilledPipeline(model_dir=str(model), low_memory=False)
    inspect.signature(pipeline.generate_and_save).bind(prompt="", output_path="out.mp4", width=704, height=448,
                                                       num_frames=25, frame_rate=24, seed=0, image=None)

    def video(req):
        # The single-image API is the CLI's frame-zero anchor with strength 1.
        pipeline.generate_and_save(prompt=req["prompt"], output_path="out.mp4", width=req["width"],
                                   height=req["height"], num_frames=req["frames"], frame_rate=24,
                                   seed=secrets.randbits(31), image=source_name(0) if req["references"] else None)
        return {}
    return video


def worker(model, kind):
    # The pipe is private to this supervisor. EOF also releases GPU memory on a launcher crash.
    import queue
    jobs = queue.SimpleQueue()

    def receive():
        try:
            with open(0, "rb", closefd=False) as pipe:
                for line in pipe:
                    jobs.put(line)
        finally:
            if kind in STAGED_MLX and os.getpgrp() == os.getpid():
                os.killpg(os.getpid(), signal.SIGKILL)  # Include H3 stages and FFmpeg on supervisor loss.
            os._exit(0)

    threading.Thread(target=receive, daemon=True).start()
    if kind in ("diffusers", "ltx-diffusers"):
        generate = load_diffusion(model, video=kind == "ltx-diffusers")
    else:
        try:
            generate = load_staged_mlx(model, kind) if kind in STAGED_MLX else load_qwen(model, kind)
        except Exception:
            # An older installation may support only the CLI. No request has run yet.
            sys.exit(78)
    home = Path.cwd()
    while True:
        work = Path(json.loads(jobs.get()))
        os.chdir(work)
        tempfile.tempdir = str(work)
        os.environ.update(TMPDIR=str(work), TEMP=str(work), TMP=str(work))
        counts = generate(json.loads(Path("request.json").read_text("utf-8")))
        Path("counts.tmp").write_text(json.dumps(counts), encoding="utf-8")
        os.chdir(home)
        # Signal only after the directory can be removed, including on Windows.
        (work/"counts.tmp").replace(work/"counts.json")


def ltx_streaming_supported(args):
    # Probe only on the first memory-constrained CLI request. Older or custom
    # launchers may have a different option set. Never retry an actual generation.
    if not hasattr(args, "ltx_streaming"):
        try:
            with tempfile.TemporaryDirectory() as work:
                help_text = subprocess.check_output([str(args.engine), "generate", "--help"], cwd=work,
                    env=engine_environment(args, None), timeout=5, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            args.ltx_streaming = b"--low-ram" in help_text.split()
        except (OSError, subprocess.SubprocessError):
            args.ltx_streaming = False
    return args.ltx_streaming


def command(args, req, paths, available=None):
    if args.kind == "ltx-mlx":
        flags = [str(args.engine), "generate", "--model", str(args.model), "--prompt=" + req["prompt"],
                 "--distilled", "-W", str(req["width"]), "-H", str(req["height"]),
                 "-f", str(req["frames"]), "--frame-rate", "24", "-o", "out.mp4"]
        if paths:
            flags += ["--image", paths[0], "0", "1.0"]
        if available is not None and available < args.dit_bytes + RESERVE and ltx_streaming_supported(args):
            flags.append("--low-ram")
        return flags
    flags = ["--steps", str(req["steps"])]
    if args.kind == H3:
        prompt = h3_prompt(req["prompt"], len(paths))
        references = [arg for path in paths for arg in ("--reference", path)]
        mode = ["--dit-mode", "stream"] if available is not None and available < H3_RESERVE else []
        return [str(args.engine), "generate", "--models", str(args.model), "--prompt=" + prompt,
                "--width", str(req["width"]), "--height", str(req["height"]), "--output", "out.png",
                "--seed", str(secrets.randbits(32)), *mode, *references]
    if args.kind == "sd":
        require(not re.search(r"<\s*(lora|embedding)\s*:", req["prompt"], re.I))
        flags += ["-m", str(args.model), "-p", req["prompt"], "-W", str(req["width"]), "-H",
                  str(req["height"]), "-o", "out.png", "--seed", "-1"]
        if paths:
            require(len(paths) == 1)
            flags += ["-i", paths[0], "--strength", str(req["strength"])]
        return [str(args.engine), *flags]
    _, base, _ = MFLUX[args.kind]
    if available is not None and available < args.weight_bytes + RESERVE:
        flags.append("--low-ram")
    exe = args.engine
    flags += ["--model", str(args.model), "--base-model", base, "--prompt=" + req["prompt"],
              "--width", str(req["width"]), "--height", str(req["height"]), "--output", "out.png"]
    if paths:
        require(not args.kind.startswith("z-image"))
        exe = exe.with_name(exe.name + "-edit")
        require(not exe.resolve().is_relative_to(args.model.resolve()))
        flags += ["--image-paths", *paths]
        if args.kind.startswith("qwen21"):
            flags += ["--strength", str(req["strength"])]
    return [str(exe), *flags]


def mflux_count(args, prompt, work, env):
    tokenizer = args.model / MFLUX[args.kind][2] / "tokenizer.json"
    if not tokenizer.is_file():
        return None
    python = args.engine.resolve().with_name("python")
    if not python.is_file():
        python = Path(sys.executable)
    try:
        result = subprocess.run([str(python), "-I", "-B", "-c",
            "from tokenizers import Tokenizer; import sys; t=Tokenizer.from_file(sys.argv[1]); "
            "t.no_padding(); print(len(t.encode(sys.stdin.buffer.read().decode('utf-8')).ids))",
            str(tokenizer)], input=prompt.encode(), stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, cwd=work, env=env, timeout=6, check=True)
        return int(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def memory_pressure():
    if sys.platform == "darwin":
        import ctypes
        level = ctypes.c_int()
        size = ctypes.c_size_t(ctypes.sizeof(level))
        status = ctypes.CDLL(None).sysctlbyname(b"kern.memorystatus_vm_pressure_level",
            ctypes.byref(level), ctypes.byref(size), None, 0)
        return not status and level.value > 1
    return False


def available_memory():
    """Estimate reclaimable memory at model start and between jobs, never from installed RAM alone."""
    try:
        if sys.platform == "darwin":
            if memory_pressure():
                return 0
            stats = subprocess.check_output(["/usr/bin/vm_stat"], timeout=2, stderr=subprocess.DEVNULL).decode()
            pages = {key: int(n) for key, n in re.findall(r"^([^:\n]+):\s+(\d+)", stats, re.M)}
            reclaimable = min(pages["File-backed pages"], pages["Pages inactive"] + pages["Pages speculative"])
            return (pages["Pages free"] + reclaimable) * os.sysconf("SC_PAGE_SIZE")
        if os.name == "nt":
            import ctypes
            # MEMORYSTATUSEX starts with two DWORDs, then total and available physical bytes.
            status = (ctypes.c_uint64 * 8)(64)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return status[2]
    except (AttributeError, KeyError, ValueError, OSError, subprocess.SubprocessError):
        pass
    return None


def kill_job_group(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def poll_job(process, group):
    if group and process.returncode is None:
        # A failed CLI may leave H3 stages or FFmpeg running. Keep the child
        # waitable until the group is stopped, so its PID cannot be recycled.
        try:
            flags = os.WEXITED | os.WNOWAIT | os.WNOHANG
            if hasattr(os, "waitid"):
                info = os.waitid(os.P_PID, process.pid, flags)
                exited = info is not None and info.si_pid == process.pid
            elif sys.platform == "darwin":
                # Apple's Python exposes the flags but not waitid(). The
                # zeroed siginfo_t stays empty when WNOHANG reports no event.
                import ctypes
                info = (ctypes.c_uint64 * 32)()
                if ctypes.CDLL(None).waitid(os.P_PID, process.pid, ctypes.byref(info), flags):
                    return process.poll()
                exited = any(info)
            else:
                return process.poll()
        except (OSError, AttributeError):
            return process.poll()
        if not exited:
            return None
        try:
            kill_job_group(process)
        except PermissionError:
            pass  # Darwin can return EPERM when only the exited leader remains.
    return process.poll()


def wait_for_job(server, process, connection, start, done=None):
    while poll_job(process, server.args.kind in STAGED_MLX) is None:
        if done is not None and done.exists():
            return
        if time.monotonic() - start > 1800:
            raise TimeoutError()
        # Each HTTP connection carries one job. EOF cancels even a preloading worker.
        if server.stopping.is_set() or select.select([connection], [], [], 0.05)[0]:
            raise ConnectionAbortedError()
    if done is not None or process.returncode:
        raise RuntimeError("Image engine failed")


def engine_environment(args, available):
    env = os.environ.copy()
    if args.kind == "ltx-mlx":
        env.update(PATH=args.video_path, PYTHONSAFEPATH="1")
    if args.kind == H3:
        env = {k: v for k, v in env.items() if not k.startswith("H3_")}
        env.update(PYTHONSAFEPATH="1", H3_PREFETCH="1", H3_ASYNC="1")
        if available is not None and available >= H3_RESERVE:
            env["H3_GPU_BUDGET_MB"] = "24576"
    return env


def terminate_job(process, group):
    if poll_job(process, group) is None:
        if group:
            kill_job_group(process)
        else:
            process.kill()


def run_cli(server, req, paths, work, connection, start, available):
    args = server.args
    cmd = command(args, req, paths, available)
    group = args.kind in STAGED_MLX
    env = engine_environment(args, available)
    env.update(TMPDIR=str(work), TEMP=str(work), TMP=str(work))
    with subprocess.Popen(cmd, cwd=work, env=env, start_new_session=group,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as process:
        try:
            wait_for_job(server, process, connection, start)
        finally:
            terminate_job(process, group)
    return env


def video_bytes(path):
    # Reject truncated or failed encoder output before publishing it or recording usage.
    if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_VIDEO:
        raise RuntimeError("No video")
    data = path.read_bytes()
    boxes = set()
    offset = 0
    while offset + 8 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, offset)
        header = 8
        if size == 1 and offset + 16 <= len(data):  # e.g. AVFoundation's extended mdat
            size = struct.unpack_from(">Q", data, offset + 8)[0]
            header = 16
        if size < header or offset + size > len(data):
            raise RuntimeError("Invalid video")
        if size > header:
            boxes.add(kind)
        offset += size
    if offset != len(data) or data[4:8] != b"ftyp" or not {b"ftyp", b"moov", b"mdat"} <= boxes:
        raise RuntimeError("Incomplete video")
    return data


def render(server, req, sources, connection):
    args = server.args
    require(check_model(args) == server.pipeline)
    root = server.work_root
    if root is not None:
        if not root.is_absolute() or str(root).startswith(("//", "\\\\")):
            raise OSError("Invalid image workspace")
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise OSError("Unsafe image workspace")
    # The launcher can reclaim interrupted jobs without touching a live worker.
    with tempfile.TemporaryDirectory(prefix=f"glimmer-image-{os.getpid()}-", dir=root) as folder:
        work = Path(folder)
        paths = []
        for index in range(len(sources)):
            name = source_name(index)
            (work/name).write_bytes(sources[index])
            paths.append(name)
        sources.clear()  # Do not hold up to 64 MiB of references during inference.
        start = time.monotonic()
        available = available_memory() if args.kind != "sd" else None
        if available is not None and args.kind in ("qwen21", "qwen21-turbo"):
            # Each 1024² reference adds about 2 GiB of prefix keys and values across 32 blocks.
            available -= len(paths) * 2 * GIB
        keep = server.prepare(available)
        resident = server.run_worker(work, req, len(paths), connection, start)
        if not resident:
            env = run_cli(server, req, paths, work, connection, start, available)
        elif not keep:
            server.release()
        elapsed = time.monotonic() - start
        if args.kind in VIDEO_KINDS:
            output = video_bytes(work/"out.mp4")
            return output, {"generation_seconds": round(elapsed, 4), "estimated": False}
        png = work/"out.png"
        if not png.is_file() or png.is_symlink() or png.stat().st_size > MAX_BODY:
            raise RuntimeError("No image")
        try:
            output = public_png(png.read_bytes())
            width, height = image_size(output)
            require(0 < width <= max_side(args.kind) and 0 < height <= max_side(args.kind))
        except ValueError as ex:
            raise RuntimeError("Invalid engine output") from ex
        if resident:
            usage = json.loads((work/"counts.json").read_text())
        elif args.kind in ("sd", H3):
            usage = dict(estimated=False)
        else:
            count = mflux_count(args, req["prompt"], work, env)
            usage = token_usage(None, count, (width // 16) * (height // 16), estimated=True)
        usage["generation_seconds"] = round(elapsed, 4)
        return output, usage


class Handler(BaseHTTPRequestHandler):
    timeout = 15

    def log_message(self, *_):
        pass

    def json_headers(self, code, length):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def send_json(self, code, body):
        data = json.dumps(body, separators=(",", ":")).encode()
        self.json_headers(code, len(data))
        self.wfile.write(data)

    def send_media(self, output, usage):
        # Encode complete base64 triples directly to the socket, avoiding full-size
        # copies of the encoded string, JSON document and UTF-8 response.
        head = b'{"created":%d,"data":[{"b64_json":"' % int(time.time())
        tail = b'"}],"usage":' + json.dumps(usage, separators=(",", ":")).encode() + b'}'
        self.json_headers(200, len(head) + 4 * ((len(output) + 2) // 3) + len(tail))
        self.wfile.write(head)
        view = memoryview(output)
        block = 3 * 65536
        for start in range(0, len(view), block):
            self.wfile.write(base64.b64encode(view[start:start+block]))
        self.wfile.write(tail)

    def error(self, code, message):
        self.send_json(code, {"error": {"message": message}})

    def authorized(self):
        hosts = (f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}")
        if "Origin" in self.headers or self.headers.get("Host") not in hosts:
            self.error(403, "Only local clients are accepted")
            return False
        key = self.server.key
        if key and not hmac.compare_digest(("Bearer "+key).encode(), self.headers.get("Authorization", "").encode()):
            self.error(401, "Authentication required")
            return False
        return True

    def do_GET(self):
        if not self.authorized():
            return
        if self.path != "/v1/models":
            return self.error(404, "Unknown endpoint")
        self.send_json(200, {"object": "list", "data": [{"id": self.server.args.id, "object": "model"}]})

    def read_body(self, length):
        data = self.rfile.read(length)
        if self.server.stopping.is_set() or len(data) != length:
            raise ConnectionAbortedError()
        return data

    def do_POST(self):
        if not self.authorized():
            return
        video = self.server.args.kind in VIDEO_KINDS
        routes = ("/v1/videos/generations",) if video else ("/v1/images/generations", "/v1/images/edits")
        if self.path not in routes:
            return self.error(404, "Unknown endpoint")
        # The relay may hand off a cancelled job before wait_for_job observes
        # EOF and reaps its process. Allow that handoff without replaying a POST.
        if not self.server.busy.acquire(timeout=0.5):
            return self.error(429, "Video engine is busy" if video else "Image engine is busy")
        try:
            require(self.headers.get_content_type() == "application/json" and "Transfer-Encoding" not in self.headers)
            require(len(self.headers.get_all("Content-Length", [])) == 1)
            length = int(self.headers["Content-Length"])
            edit = self.path.endswith("edits")
            limit = MAX_EDIT_BODY if edit and self.server.pipeline in MULTI_LIMITS else MAX_BODY
            if not 0 < length <= limit:
                return self.error(413, "Video request too large" if video else "Image request too large")
            args = self.server.args
            req, sources = parameters(self.read_body(length), args.id, edit, self.server.pipeline)
            if self.server.stopping.is_set() or select.select([self.connection], [], [], 0)[0]:
                return
            output, usage = render(self.server, req, sources, self.connection)
        except (ValueError, RecursionError, TypeError, OverflowError):
            return self.error(400, "Invalid video request" if video else "Invalid image request")
        except ConnectionError:
            return
        except (OSError, RuntimeError, subprocess.SubprocessError):
            return self.error(502, "Local video engine failed" if video else "Local image engine failed")
        finally:
            self.server.busy.release()
        self.send_media(output, usage)


class Server(ThreadingHTTPServer):
    daemon_threads = False

    worker = None
    cli_only = False
    pressure_check = 0

    def __init__(self, *args, **kwargs):
        self.connections = set()
        self.connections_lock = threading.Lock()
        super().__init__(*args, **kwargs)

    def release(self):
        process, self.worker = self.worker, None
        if process is not None:
            terminate_job(process, self.args.kind in STAGED_MLX)
            process.wait()
            if process.returncode == 78 and self.args.engine:
                self.cli_only = True
            try:
                process.stdin.close()
            except OSError:
                pass  # A failed preload may have closed its end before the first job.

    def prepare(self, available, preload=False):
        args = self.args
        if self.cli_only or args.kind not in ("diffusers", "ltx-diffusers", "qwen21", "qwen21-turbo", *STAGED_MLX):
            return
        # DistilledPipeline loads its weights only at generate_and_save(), so a
        # pre-created driver cannot use the smaller repeat-job memory budget.
        if preload and args.kind == "ltx-mlx":
            return False
        # H3's isolated stages need the full budget anew on each request.
        if args.kind == H3 and (available is None or available < H3_RESERVE):
            self.release()
            return False
        if self.worker is not None:
            status = poll_job(self.worker, args.kind in STAGED_MLX)
            if status is None and (available is None or available >= 8 * GIB):
                return True
            self.release()
            if self.cli_only:
                return
        budget = H3_RESERVE if args.kind == H3 else args.weight_bytes + RESERVE
        keep = available is not None and available >= budget
        if not keep and (preload or args.engine):
            return False
        if args.engine:
            # Only invoke the launcher's trusted Python in the engine's own environment.
            if (args.engine.resolve().parent != Path(sys.executable).parent.resolve() or
                    (args.kind in MFLUX and not all((args.model/name/"config.json").is_file()
                                                   for name in ("text_encoder", "transformer", "vae")))):
                self.cli_only = True
                return
        try:
            self.worker = subprocess.Popen([sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                "--worker", str(args.model), args.kind], stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=engine_environment(args, available),
                start_new_session=args.kind in STAGED_MLX)
        except OSError:
            if not args.engine:
                raise
            self.cli_only = True  # No inference was attempted. The CLI remains available.
            return False
        return keep

    def run_worker(self, work, req, count, connection, start):
        process = self.worker
        if process is None:
            return False
        try:
            (work/"request.json").write_text(json.dumps(dict(req, references=count)), encoding="utf-8")
            try:
                process.stdin.write(json.dumps(str(work)).encode() + b"\n")
                process.stdin.flush()
            except OSError as error:
                raise RuntimeError("Image worker disconnected") from error
            wait_for_job(self, process, connection, start, work/"counts.json")
        except Exception as error:
            self.release()
            if self.cli_only and isinstance(error, RuntimeError):
                return False
            raise
        return True

    def get_request(self):
        client, address = super().get_request()
        with self.connections_lock:
            self.connections.add(client)
        return client, address

    def shutdown_request(self, client):
        with self.connections_lock:
            self.connections.discard(client)
        super().shutdown_request(client)

    def server_close(self):
        # Unblock partial uploads and slow readers before joining request threads.
        # Otherwise the launcher can hit its kill timeout before GPU cleanup.
        with self.connections_lock:
            for client in self.connections:
                try:
                    client.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass  # Peer already disconnected.
        try:
            super().server_close()
        finally:
            self.release()

    def watch_owner(self):
        # On Windows the recorded parent PID survives the launcher's exit.
        try:
            while os.read(0, 1):
                pass
        finally:
            self.stopping.set()

    def handle_error(self, *_):
        pass

    def service_actions(self):
        if self.stopping.is_set() or os.getppid() != self.owner:
            raise KeyboardInterrupt()
        process = self.worker
        if process and time.monotonic() >= self.pressure_check and self.busy.acquire(False):
            try:
                self.pressure_check = time.monotonic() + 5
                low = memory_pressure() or (os.name == "nt" and (available_memory() or 0) < 2 * GIB)
                if process is self.worker and (low or poll_job(process, self.args.kind in STAGED_MLX) is not None):
                    self.release()
            finally:
                self.busy.release()


def listen(port, exclude_port):
    server = Server(("127.0.0.1", port), Handler)
    if port or server.server_port != exclude_port:
        return server
    # The public relay may still be starting. Hold its port until we have another.
    with server:
        return Server(("127.0.0.1", 0), Handler)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, type=Path)
    parser.add_argument("--engine", type=Path)
    parser.add_argument("--id", required=True)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--exclude-port", type=int)
    parser.add_argument("--kind", required=True, choices=[*MFLUX, "diffusers", "sd", H3, *VIDEO_KINDS])
    args = parser.parse_args()
    try:
        pipeline = check_model(args)
    except (ValueError, KeyError, TypeError, OSError, RecursionError, IndexError):
        parser.error("请检查视频引擎环境和本地模型文件" if args.kind in VIDEO_KINDS else "请检查图像引擎环境和本地模型文件")
    with listen(args.port, args.exclude_port) as server:
        server.args = args
        server.pipeline = pipeline
        server.key = os.environ.pop("GLIMMER_IMAGE_KEY", "")
        root = os.environ.pop("GLIMMER_IMAGE_WORK_ROOT", None)
        server.work_root = Path(root) if root is not None else None
        server.busy = threading.Lock()
        server.stopping = threading.Event()
        server.owner = os.getppid()
        if os.environ.pop("GLIMMER_IMAGE_OWNER_PIPE", None) == "1":
            threading.Thread(target=server.watch_owner, daemon=True).start()
        signal.signal(signal.SIGTERM, lambda *_: server.stopping.set())
        if not args.port:
            # Report the bound socket over the private pipe before the first authenticated probe.
            sys.stdout.buffer.write(b"GLIMMER_PORT=%05d\n" % server.server_port)
            sys.stdout.flush()
        try:
            if args.kind in ("diffusers", "qwen21", "qwen21-turbo", H3):
                server.prepare(available_memory(), preload=True)
            server.serve_forever(poll_interval=0.15)
        except KeyboardInterrupt:
            server.stopping.set()


if __name__ == "__main__":
    os.environ.update(OFFLINE)
    os.environ.pop("PYTHONPATH", None)
    os.environ.pop("PYTHONHOME", None)
    if len(sys.argv) == 3 and sys.argv[1] == "--probe":
        probe_pipeline(sys.argv[2])
        print("GLIMMER_PIPELINE_OK")
    elif len(sys.argv) == 4 and sys.argv[1] == "--worker":
        worker(Path(sys.argv[2]), sys.argv[3])
    else:
        main()
