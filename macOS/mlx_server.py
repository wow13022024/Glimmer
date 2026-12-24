"""Loopback-only MLX-LM entry point. Use with the pinned, isolated interpreter."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                  TOKENIZERS_PARALLELISM="false")

from mlx_lm import server, utils


class LocalAPI(server.APIHandler):
    def handle_models_request(self):
        # Never scan the user's HF cache or advertise absolute paths to clients.
        self._set_completion_headers(200)
        self.end_headers()
        self.wfile.write(b'{"object":"list","data":[{"id":"default_model","object":"model"}]}')

    def validate_model_parameters(self):
        super().validate_model_parameters()
        if (self.requested_model != "default_model" or self.adapter is not None
                or self.requested_draft_model != "default_model"):
            raise ValueError("仅支持当前模型 default_model，不能通过请求加载其他模型或适配器。")

    def handle_chat_completions(self):
        for part in server._image_parts(self.body["messages"]):
            if not server._image_url(part).startswith("data:"):
                raise ValueError("请直接提供图片数据，不能引用外部地址。")
        return super().handle_chat_completions()


class LocalGenerator(server.ResponseGenerator):
    def _run_generate(self):
        super()._run_generate()
        if self._generation_failed:
            # The upstream HTTP listener otherwise stays alive without a worker.
            os._exit(70)

    def _tokenize(self, tokenizer, request, args):
        result = super()._tokenize(tokenizer, request, args)
        remaining = self.model_provider.cli_args.context_limit - len(result[0])
        if remaining <= 0:
            raise ValueError("已达到上下文上限，请缩短内容或调高上下文档位。")
        args.max_tokens = min(args.max_tokens, remaining)
        return result


def main():
    if sys.argv[1:] == ["--check"]:
        from mlx_lm import models
        types = {p.stem for p in Path(models.__file__).parent.glob("*.py")}
        types.update(utils.MODEL_REMAPPING)
        types.update(name for name, _ in utils.MODEL_ARCHITECTURE_REMAPPING)
        # Some modules are helpers or require optional dependencies (e.g. olmo).
        supported = []
        with redirect_stdout(io.StringIO()):
            for name in sorted(types):
                try:
                    utils._get_classes({"model_type": name})
                except (AttributeError, ValueError, SystemExit):
                    continue
                supported.append(name)
        print(json.dumps({"types": supported}))
        return

    _, port, directory, limit = sys.argv
    path = Path(directory)
    if not path.is_absolute() or not path.is_dir() or int(limit) <= 0:
        sys.exit(64)

    # MLX-LM 0.32.2 main() owns the CLI defaults. Its run() ignores handler_class.
    def serve(host, port, provider):
        provider.cli_args.context_limit = int(limit)
        cache = server.LRUPromptCache(provider.cli_args.prompt_cache_size)
        generator = LocalGenerator(provider, cache)
        server._run_http_server(host, port, generator, handler_class=LocalAPI)

    server.run = serve
    sys.argv = [__file__, "--host", "127.0.0.1", "--port", port, "--model", str(path),
                "--allowed-origins", "", "--log-level", "WARNING", "--prompt-cache-size", "2"]
    server.main()


if __name__ == "__main__":
    main()
