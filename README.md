<p align="center">
  <img src="Resources/Icon.png" width="80" height="80" alt="Glimmer 光环图标">
</p>

<h1 align="center">Glimmer</h1>

<p align="center">
  <strong>一扇小窗，管理本地大模型。</strong><br>
  启动模型，直接对话，或让编辑器和局域网设备接入同一个模型。
</p>

<p align="center">
  <a href="https://github.com/wow13022024/Glimmer/releases/download/v1.0.7/Glimmer-v1.0.7-macOS-arm64.dmg"><strong>下载 macOS 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/download/v1.0.7/Glimmer-v1.0.7-Windows-x64.exe"><strong>下载 Windows 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/tag/v1.0.7">v1.0.7 发布说明</a>
</p>

<p align="center">
  <img src="docs/screenshots/mac-main.png" width="45%" alt="macOS 主窗口，选择模型和上下文后启动模型">&emsp;<img src="docs/screenshots/usage.png" width="45%" alt="macOS 用量统计，查看当前模型的输入、输出、缓存命中和调用来源">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a>&emsp;·&emsp;<a href="#功能截图">功能截图</a>&emsp;·&emsp;<a href="使用说明.md">使用说明</a>&emsp;·&emsp;<a href="版本更新.md">更新记录</a>
</p>

## 快速上手

安装包附带运行组件，**模型权重需自行准备**。首次打开和手动刷新时，Glimmer 会查找本机模型，匹配可用的引擎和已运行的本机服务。

| 平台 | 安装方式 |
| :--- | :--- |
| **macOS 14+** · Apple Silicon | 打开 DMG，将 Glimmer 拖入「应用程序」。内置 Ollama 和 GGUF 引擎需要 macOS 27+。较早系统可使用已安装的兼容引擎或本机服务。独立 MLX 模型使用本机已有的 MLX-LM 或兼容服务。 |
| **Windows** · x64 | 运行 EXE，按向导安装。可使用本机 Ollama 或随附的 CPU 运行组件。 |

<details>
<summary>安装包校验与旧版升级</summary>

Mac 版采用本地签名，未经 Apple 公证。Windows 安装程序未签名。请从[官方发布页](https://github.com/wow13022024/Glimmer/releases)下载安装包并核对 SHA-256 校验值。

从 1.0.6 或更早版本升级时，请手动安装一次。自 1.0.7 起，Glimmer 会自动检查新版，也可在「功能」→「设置」中[手动检查更新](使用说明.md#更新-glimmer)。确认下载后，应用会验证更新并提示重启安装。

手动升级前请保存需要保留的对话，再从菜单栏或系统托盘选择「退出软件」。从「微光智能」迁移时，若要沿用共享密钥，请保留原钥匙串条目和用户数据。详见[安装与升级](使用说明.md#安装与升级)。

</details>

### 开始第一次对话

1. **选择模型**　点击模型名，从列表中选择已安装的模型。新安装模型或引擎后，点击模型名右侧的刷新按钮。未被索引的模型库可通过「添加目录」补充。
2. **设定上下文**　可先保留默认档位。内存紧张时，停止模型后点击上下文数字调低一档。显示「引擎管理」时无需在这里设置。
3. **启动并对话**　点击「启动模型」，等状态变为「运行中」，打开「对话」即可发送消息。

使用 Strata 时，先在本机用 Strata 安装模型，再回到 Glimmer 刷新列表，选择带有 `STRATA` 标签的模型。安装好对应引擎和模型后，Mac 还可直接启动 Basalt 和 Splash，Windows 可直接启动 Basalt、Seppia 和 OpenVINO Model Server。详见[各引擎的运行条件](使用说明.md#直接启动-basaltseppiaopenvino-和-splash)。

要在编辑器里使用模型，点击主窗口的「本地服务」地址即可复制。使用 OpenAI 兼容接口时，在地址末尾加上 `/v1`。若 OpenCode 中有唯一匹配的单模型本机配置，Glimmer 会在端口变化后尝试[同步地址](使用说明.md#端口与-opencode-同步)。

关闭窗口后，仍可从 macOS 菜单栏或 Windows 系统托盘控制模型。若在[设置](使用说明.md#启动和图标设置)中隐藏了图标，可从 Mac 程序坞或 Windows 任务栏恢复窗口。

## 功能截图

### 选择模型与上下文

按名称、格式或能力搜索模型，安装新模型后点击刷新。选择上下文时可查看识别到的上限和当前档位。

<p align="center">
  <img src="docs/screenshots/picker.png" width="45%" alt="macOS 模型列表，显示引擎、量化格式和能力标签">&emsp;<img src="docs/screenshots/mac-context.png" width="45%" alt="macOS 上下文选择，显示可选档位及模型上限">
</p>

### 功能、设置与网络共享

点击左上角的应用图标或「功能」，再点右上角的齿轮，可设置开机自启、自动连接、图标显隐和自动检查更新。自动连接只会尝试启动上次选择的模型。

要让局域网内的其他设备使用当前模型，进入「网络共享」并启用共享。点击 API 地址、模型 ID 或密钥圆点即可复制对应内容。

<p align="center">
  <img src="docs/screenshots/mac-functions.png" width="29%" alt="macOS 功能页，含设置、网络共享与用量统计入口">&emsp;<img src="docs/screenshots/mac-settings.png" width="29%" alt="macOS 设置页，含开机自启、自动连接、隐藏菜单栏图标和自动检查更新">&emsp;<img src="docs/screenshots/share.png" width="29%" alt="macOS 网络共享，显示开关、密钥重置和连接信息">
</p>

> [!IMPORTANT]
> 共享默认关闭，开启后会记住选择。同一子网内持有密钥的设备可通过明文 HTTP 调用当前模型。请只在可信局域网中开启。替换同名 Ollama 模型前，请先关闭共享并清空当前对话。

### 对话与用量统计

收起对话后，草稿会保留，回答也会继续生成。在「用量统计」中，可按今日、本月或累计查看当前模型的 Token 用量、生成速度和调用来源。

<p align="center">
  <img src="docs/screenshots/chat.png" width="45%" alt="macOS 本地对话和本次模型运行时长">&emsp;<img src="docs/screenshots/usage-expanded.png" width="45%" alt="macOS 展开窗口中的用量统计与本机、网络调用明细">
</p>

<sub>所有截图均来自 Glimmer 的 macOS 原生界面。设备信息、模型列表、对话、连接信息及用量均为演示数据。</sub>

<details>
<summary>用量如何统计？哪些数据会保留？</summary>

Glimmer 会在内置对话、本机 API 和网络共享请求完成后更新用量。让 OpenCode 或其他客户端连接主窗口显示的「本地服务」地址，就能按当前模型统计。如需[接入其他本机引擎](使用说明.md#接入其他本机引擎)，可在模型搜索框粘贴本机服务地址，再点「接入本机」。

对于能匹配到旧记录的 Ollama 模型，Glimmer 会在用量页可见时约每 3 秒只读检查一次升级前的 OpenCode 历史记录。在其他页面或关窗驻留时，间隔延长至约 60 秒。完全退出后停止查询。

用量记录保存在本机，不包含对话正文或访问密钥。绕过 Glimmer 直接访问引擎端口的请求无法计入。引擎未返回 Token 数时只记录调用次数。详见[统计口径](使用说明.md#查看用量统计)。

</details>

## 参与开发

[贡献指南](CONTRIBUTING.md) · [构建说明](构建说明.md) · [反馈问题](https://github.com/wow13022024/Glimmer/issues) · [安全报告](SECURITY.md) · [社区行为准则](CODE_OF_CONDUCT.md)

<details>
<summary>源码结构与构建准备</summary>

| 目录 | 内容 |
| :--- | :--- |
| [macOS](macOS) | SwiftUI 与 AppKit 界面、模型管理、共享服务和 DMG 布局 |
| [Windows](Windows) | Electron 界面、Node.js 后端和 NSIS 安装程序 |
| [Resources](Resources) | 跨平台字体、图标与插图 |
| [Tests](Tests) · [BuildTools](BuildTools) | 回归测试、依赖清单及校验工具 |

克隆后可进行类型检查和多项测试。制作完整离线安装包需要按[构建说明](构建说明.md)准备外部运行组件。

</details>

## 许可证

原创代码、文档和项目自有素材采用 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）。第三方字体、图标和运行组件保留各自许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。项目不提供模型权重或模型使用授权。

<sub>Copyright © 2026 wow13022024 and Glimmer contributors</sub>
