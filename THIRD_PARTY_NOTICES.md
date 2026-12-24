# 第三方声明

Glimmer 原创部分的 [GPL-3.0-only 许可](LICENSE) 不替代下列组件的许可。分发衍生版本时，请保留适用的版权和许可文件。

## 仓库中的素材

| 组件 | 使用位置 | 许可与版权声明 |
| --- | --- | --- |
| [Chiron GoRound TC](https://github.com/chiron-fonts/chiron-go-round-tc) | `Resources/ChironGoRoundTCVF.ttf` | [SIL Open Font License 1.1](Resources/ChironGoRoundTC-LICENSE.md)，含 Tamcy、Adobe、Nunito Sans 作者声明 |
| [Lucide](https://github.com/lucide-icons/lucide) 与 [Feather](https://github.com/feathericons/feather) | `Resources/Lucide` 中的 SVG 按钮与统计图标 | [ISC 与适用的 MIT 声明](Resources/Lucide/Lucide-LICENSE)，部分图标经过填充或样式调整 |

## 安装包中的独立组件

- [Ollama](https://github.com/ollama/ollama) 与 [llama.cpp](https://github.com/ggml-org/llama.cpp) 提供模型运行服务。运行目录中包含 llama.cpp、相关供应商组件及 cpp-httplib 等许可文件。Ollama 的 MIT 许可随安装包分发。
- Mac 端还包括 [MLX](https://github.com/ml-explore/mlx) 和 [MLX C](https://github.com/ml-explore/mlx-c)，相应 MIT 许可见应用包内的 `Contents/Resources/mlx-LICENSE` 和 `mlx-c-LICENSE`。
- Mac 版的独立引擎使用 [MLX-LM](https://github.com/ml-explore/mlx-lm)（MIT）、[MLX](https://github.com/ml-explore/mlx) 和 [CPython](https://github.com/astral-sh/python-build-standalone)。版本及发行文件摘要见[独立运行环境清单](BuildTools/mlx-lock.json)。应用包内的 `Contents/Resources/Engine/MLX/lib/python3.12` 保留 Python 的 `LICENSE.txt` 和各包在 `site-packages` 中的许可、元数据与版权声明。
- [Hugging Face Tokenizers](https://github.com/huggingface/tokenizers)、[Hugging Face Kernels](https://github.com/huggingface/kernels) 和 [Google SentencePiece](https://github.com/google/sentencepiece) 的 Apache 2.0 许可文本随独立引擎放在 `Apache-2.0.txt` 中。
- Windows 端使用 [Electron](https://github.com/electron/electron)，请保留安装目录中的 `LICENSE` 与 `LICENSES.chromium.html`。引擎许可位于 `resources/Engine/Ollama` 及其子目录。

构建、测试工具及依赖版本见[构建说明](构建说明.md)和[依赖清单](BuildTools/lock.json)。本仓库不分发用户模型、聊天数据、OpenCode 数据库或用户自行安装的服务。模型名称仅用于兼容性说明和示例。
