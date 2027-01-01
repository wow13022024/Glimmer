# 第三方声明

Glimmer 原创部分的 [GPL-3.0-only 许可](LICENSE) 不替代下列组件的许可。分发衍生版本时，请保留适用的版权和许可文件。

## 仓库中的素材

| 组件 | 使用位置 | 许可与版权声明 |
| --- | --- | --- |
| [Chiron GoRound TC](https://github.com/chiron-fonts/chiron-go-round-tc) | `Resources/ChironGoRoundTCVF.ttf` | [SIL Open Font License 1.1](Resources/ChironGoRoundTC-LICENSE.md)，含 Tamcy、Adobe、Nunito Sans 作者声明 |
| [Lucide](https://github.com/lucide-icons/lucide) 与 [Feather](https://github.com/feathericons/feather) | `Resources/Lucide` 中的 SVG 按钮与统计图标 | [ISC 与适用的 MIT 声明](Resources/Lucide/Lucide-LICENSE)，部分图标经过填充或样式调整 |

Mac 版在应用包的 `Contents/Resources` 下保留 `ChironGoRoundTC-LICENSE.md` 和 `Lucide-LICENSE`。Windows 版对应文件位于安装目录的 `resources/app/ChironGoRoundTC-LICENSE.md` 和 `resources/app/Lucide/Lucide-LICENSE`。

## 安装包中的组件

- Mac 版使用 [Sparkle](https://github.com/sparkle-project/Sparkle) 处理应用更新。Sparkle 及其依赖的许可和版权声明见应用包内的 `Contents/Resources/Sparkle-LICENSE`。
- [Ollama](https://github.com/ollama/ollama) 与 [llama.cpp](https://github.com/ggml-org/llama.cpp) 提供模型运行服务。运行目录中包含 llama.cpp、相关供应商组件及 cpp-httplib 等许可文件。Ollama 的 MIT 许可随安装包分发。
- Mac 版随 Ollama 分发其运行所需的 [MLX](https://github.com/ml-explore/mlx) 和 [MLX C](https://github.com/ml-explore/mlx-c) 动态库，相应 MIT 许可见应用包内的 `Contents/Resources/mlx-LICENSE` 和 `mlx-c-LICENSE`。
- Windows 版使用 [Mozilla PDF.js](https://github.com/mozilla/pdf.js) 在本机提取 PDF 文字。Apache-2.0 许可位于 `resources/app/pdfjs/LICENSE`，字符映射及标准字体的许可分别见 `cmaps/LICENSE`、`standard_fonts/LICENSE_FOXIT` 和 `standard_fonts/LICENSE_LIBERATION`。
- Windows 端使用 [Electron](https://github.com/electron/electron)，请保留安装目录中的 `LICENSE` 与 `LICENSES.chromium.html`。引擎许可位于 `resources/Engine/Ollama` 及其子目录。

构建、测试工具及依赖版本见[构建说明](构建说明.md)和[依赖清单](BuildTools/lock.json)。MLX-LM、LM Studio、Strata、Basalt、Seppia、OpenVINO Model Server 和 Splash 等独立软件由用户另行安装，各自沿用原许可。Glimmer 不分发用户模型、聊天数据或 OpenCode 数据库。模型名称仅用于兼容性说明和示例。
