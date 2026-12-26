<p align="center">
  <img src="Resources/Icon.png" width="80" height="80" alt="Glimmer 光环图标">
</p>

<h1 align="center">Glimmer</h1>

<p align="center">
  <strong>适用于 macOS 和 Windows 的本地模型启动器</strong><br>
  发现并启动本机模型，在窗口里对话，或让编辑器和局域网设备调用。<br>Glimmer One 可根据本机和已授权局域网设备的请求，自动切换对话、视觉和图片模型。
</p>

<p align="center">
  <a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.0/Glimmer-v1.1.0-macOS-arm64.dmg"><strong>下载 macOS 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.0/Glimmer-v1.1.0-Windows-x64.exe"><strong>下载 Windows 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/tag/v1.1.0">v1.1.0 发布说明</a>
</p>

<p align="center">
  <img src="docs/screenshots/mac-main.png" width="45%" alt="macOS 主窗口，选择模型和上下文后启动模型">&emsp;<img src="docs/screenshots/usage.png" width="45%" alt="macOS 用量统计，查看当前模型的输入、输出、缓存命中和调用来源">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a>&emsp;·&emsp;<a href="#功能截图">功能截图</a>&emsp;·&emsp;<a href="使用说明.md">使用说明</a>&emsp;·&emsp;<a href="版本更新.md">更新记录</a>
</p>

## 1.1.0 新功能

- **生成与编辑图片**　在「对话」中发送描述或参考图，也可以通过 [OpenCode](使用说明.md#在-opencode-中生成图片) 和 [图像 API](使用说明.md#图像-api) 调用。支持 Diffusers、sd-cli，以及 Mac 上的 MFLUX 和 h3-image-mlx。需自行准备[图像引擎和模型](使用说明.md#准备引擎和模型)。
- **按任务切换模型**　Glimmer One 可在文本对话、读图和生成图片之间切换。本机和已授权的局域网客户端可沿用各自的地址和同一个模型 ID。
- **更多本地引擎**　新增 [mistral.rs](使用说明.md#使用-mistral-模型)、PolyStrata、Project Maya、InferSSD 和 Windows 版 Basalt-Ada 支持。可复用已运行的兼容服务。[查看运行条件](使用说明.md#新增引擎的接入方式) · [了解接管范围](使用说明.md#接管已运行的模型)

## 快速上手

安装包附带运行组件，**模型权重需自行准备**。如果电脑上已有模型，先安装 Glimmer，再从列表中选择。

| 平台 | 安装方式 | 运行条件 |
| :--- | :--- | :--- |
| **macOS 14+** · Apple Silicon | 打开 DMG，将 Glimmer 拖入「应用程序」 | 内置 Ollama 和 GGUF 引擎需要 macOS 27+。较早系统可使用已安装的兼容引擎或本机服务。 |
| **Windows** · x64 | 运行 EXE，按中文向导安装 | 可使用已安装的 Ollama 或随附的 CPU 运行组件。无法直接加载独立的 Apple MLX 模型目录。 |

<details>
<summary>安装包校验与旧版升级</summary>

Mac 版采用本地签名，未经 Apple 公证。Windows 安装程序未签名。请从[官方发布页](https://github.com/wow13022024/Glimmer/releases)下载安装包并核对 SHA-256 校验值。

从 1.0.6 或更早版本升级时，请手动安装一次。自 1.0.7 起，Glimmer 默认自动检查新版，也可在「功能 → 设置」中[手动检查更新](使用说明.md#更新-glimmer)。确认下载后，应用会验证更新并提示重启安装。

升级会中断模型服务和共享连接。手动升级前请保存需要保留的对话和草稿，再从菜单栏或系统托盘选择「退出软件」。从「微光智能」迁移时，若要沿用共享密钥，请保留原钥匙串条目和用户数据。详见[安装与升级](使用说明.md#安装与升级)。

</details>

1. **选择模型**　首次打开时，Glimmer 会查找本机模型、匹配引擎并读取已运行的本机服务。点击模型名或「选择本机模型」，按名称、格式或能力搜索。
2. **设置上下文**　首次使用默认选择最高档，之后按模型记住你的选择。内存紧张时，在模型停止后点击上下文数字调低档位。显示「引擎管理」时，沿用服务端设置。
3. **启动并对话**　点击「启动模型」，等状态变为「运行中」，打开「对话」即可发送消息。要换模型，等回复结束后再点模型名。

<details>
<summary>列表里找不到模型，或想连接其他引擎？</summary>

Glimmer 会保存扫描结果。安装或移动模型、更换引擎、启动其他本机服务后，请先停止或断开当前模型，再点模型名右侧的刷新按钮。

| 模型或服务 | 如何接入 |
| :--- | :--- |
| Ollama、GGUF、LM Studio | 自动查找常用模型库和本机服务。自定义位置可用「添加目录」补充。[查看扫描范围](使用说明.md#扫描模型) |
| 独立 MLX 模型 | Mac 版会匹配本机已有的 MLX-LM 环境，包括 uv 虚拟环境。也可使用兼容的本机服务。[指定 MLX 环境](使用说明.md#使用独立-mlx-模型) |
| Strata | 先通过 Strata 安装模型，保留配置、运行组件和整套权重。刷新后选择带有 `STRATA` 标签的模型。 |
| Basalt、Splash、Seppia、OpenVINO | 安装对应引擎并准备完整模型后，Mac 可直接启动 Basalt 和 Splash，Windows 可直接启动 Basalt、Seppia 和 OpenVINO Model Server。[查看运行条件](使用说明.md#直接启动-basaltseppiaopenvino-和-splash) |
| 其他本机 API | 将可信本机服务地址（例如 `http://127.0.0.1:8000/v1`）粘贴到模型搜索框，点击「接入本机」。[查看接口与鉴权要求](使用说明.md#接入其他本机引擎) |

</details>

## 功能截图

<sub>以下截图来自 macOS 原生界面。模型列表、对话、连接信息和用量均为演示数据。</sub>

### 识别模型与选择上下文

模型卡片将名称、技术标签和支持的能力分行显示。同名模型可通过引擎或量化方式区分。识别到上下文上限时，选择页会标出最高档位。实际可用长度还取决于本机内存。

<p align="center">
  <img src="docs/screenshots/picker.png" width="45%" alt="选择模型，查看引擎、量化格式和能力标签">&emsp;<img src="docs/screenshots/mac-context.png" width="45%" alt="上下文选择，查看模型上限和当前档位">
</p>

### 本地对话与用量统计

对话区在主界面下方展开，两块界面同宽，一起移动。你可以在上方查看用量，在下方继续对话。收起对话后，回答会继续生成。直接切换由 Glimmer 加载的模型时，运行时长会连续计时。切回原模型后，当前会话中的对话和草稿仍在。退出软件前请保存需要的内容。

<p align="center">
  <img src="docs/screenshots/chat.png" width="40%" alt="本地对话，左侧显示 Glimmer 图标和模型回复，右侧显示用户头像和提问">
</p>

在「功能 → 用量统计」中，按今日、本月或累计查看当前模型的输入、输出、缓存命中和平均生成速度。本机与网络调用分别列出，切换模型后各自保留记录。

<details>
<summary>为什么有些调用没有计入用量？</summary>

内置对话和经过 Glimmer 本机或共享地址的请求会在完成后更新用量，客户端不限于 OpenCode。直接访问另一引擎的端口会绕过统计。图片模型优先显示 Token 用量，没有可用数据时显示图片张数和每秒生成张数。

用量记录保存在本机，不包含对话正文、访问密钥或设备地址。详见[统计口径及旧版 OpenCode 记录](使用说明.md#查看用量统计)。

</details>

### 本机接入与网络共享

打开「功能 → 网络共享」，本机客户端复制「本机 API」，局域网设备复制「网络 API」。两个地址都已包含 `/v1`。点击模型 ID 或密钥圆点可复制完整内容。主界面「本地服务」提供不带 `/v1` 的本机地址。

**按需启动**　Glimmer 在后台运行时，本机软件可通过 `GET /v1/models` 查询模型，直接发送生成请求即可启动、唤醒或切换模型。退出软件后停止监听。[查看接入说明](使用说明.md#本机软件)

| 本机请求 | 填写的模型 ID | Glimmer 的处理方式 |
| --- | --- | --- |
| 跟随启动器 | `Glimmer One` | 自动打开 Glimmer One，优先使用当前模型 |
| 指定模型 | 目标模型的原始 ID | 切换到该模型。若临时关闭了 Glimmer One，模型停止后自动恢复 |
| [生成或编辑图片](使用说明.md#图像-api) | 图片模型的原始 ID、`Glimmer One` 或省略 `model` | 自动选择兼容的本机模型，使用 `image_model` 可保留统一 ID 并指定图片模型 |

**本机请求不会自动打开「启用共享」。** 普通共享仅开放当前模型。One 共享允许已授权设备按任务切换模型，网络请求的 `model` 始终填 `Glimmer One`。两种模式的网络地址和密钥各自独立，请在「网络共享」页面查看和复制。

从 1.0.8 的「统一接入」升级后，请在设置中开启 Glimmer One，并把客户端的模型 ID 从 `Glimmer Current` 改为 `Glimmer One`。如果只供本机使用，请先关闭「启用共享」。

共享页底部显示正在使用的设备数。本机的多个客户端和内置对话合计为一台，其他设备按来源 IP 去重。

<p align="center">
  <img src="docs/screenshots/unified.png" width="45%" alt="Glimmer One 的本机与网络 API、模型 ID 和独立密钥">&emsp;<img src="docs/screenshots/share.png" width="45%" alt="网络共享，复制局域网连接信息并查看当前连接的设备数">
</p>

> [!IMPORTANT]
> 网络共享默认关闭。One 密钥可触发主机加载未单独共享的模型。如需限制为一个模型，请使用普通共享。共享使用明文 HTTP，请仅在可信局域网中开启。替换同名 Ollama 模型前，请先关闭共享并清空当前对话。

[使用原始模型 ID](使用说明.md#本机软件) · [在 OpenCode 中生成图片](使用说明.md#在-opencode-中生成图片) · [端口与 OpenCode 同步](使用说明.md#端口与-opencode-同步) · [局域网连接及限制](使用说明.md#局域网设备)

### 启动设置与智能休眠

点击「功能」或左上角的应用图标，再点齿轮打开设置。可分别控制登录后启动 Glimmer、启动后自动连接上次选择的模型，以及自动检查更新。向下滚动可重置所有模型的用量统计，或点击「自动检查更新」开关左侧的圆箭头立即检查更新。

- **图标显隐**　Mac 可隐藏菜单栏或程序坞图标，Windows 可隐藏托盘或任务栏图标。两个隐藏选项互斥，也可都保留。关闭窗口后，仍能从保留的图标重新打开。
- **智能休眠**　选择空闲 5、15、30 或 60 分钟后卸载由 Glimmer 加载的模型。对话和接入地址保留，下次生成请求会自动唤醒模型。只连接到其他软件已加载的模型时，不会将它卸载。

<p align="center">
  <img src="docs/screenshots/mac-settings.png" width="29%" alt="设置中的开机自启、自动连接及图标显隐">&emsp;<img src="docs/screenshots/mac-settings-more.png" width="29%" alt="向下滚动查看自动检查更新、智能休眠和 Glimmer One">&emsp;<img src="docs/screenshots/idle.png" width="29%" alt="智能休眠的四档空闲时长">
</p>

[查看启动和图标设置](使用说明.md#启动和图标设置) · [了解休眠与唤醒](使用说明.md#智能休眠) · [停止、断开与退出](使用说明.md#停止断开与退出)

### 功能与关于软件

「功能」页可直接打开网络共享和用量统计。点击右上角的书本图标进入「关于软件」，查看版本、打开项目主页或通过「请我喝茶」支持作者。点击「意见反馈」会打开邮件草稿，标题已包含平台和版本号。

<p align="center">
  <img src="docs/screenshots/mac-functions.png" width="45%" alt="功能页，含关于软件、设置、网络共享和用量统计入口">&emsp;<img src="docs/screenshots/about.png" width="45%" alt="关于软件，含版本、项目地址、意见反馈和请我喝茶入口">
</p>

## 参与开发

[贡献指南](CONTRIBUTING.md) · [构建说明](构建说明.md) · [反馈问题](https://github.com/wow13022024/Glimmer/issues) · [安全报告](SECURITY.md) · [社区行为准则](CODE_OF_CONDUCT.md)

<details>
<summary>源码结构与构建准备</summary>

| 目录 | 内容 |
| :--- | :--- |
| [macOS](macOS) | SwiftUI 与 AppKit 界面、模型管理、共享服务和 DMG 布局 |
| [Windows](Windows) | Electron 界面、Node.js 后端和 NSIS 安装程序 |
| [Resources](Resources) | 跨平台模型命名规则、图像引擎适配脚本、字体、图标与插图 |
| [Tests](Tests) · [BuildTools](BuildTools) | 回归测试、依赖清单及校验工具 |

克隆后可进行类型检查和多项测试。制作完整离线安装包需要按[构建说明](构建说明.md)准备外部运行组件。

</details>

## 许可证

原创代码、文档和项目自有素材采用 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）。第三方字体、图标和运行组件保留各自许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。项目不提供模型权重或模型使用授权。

<sub>Copyright © 2026 wow13022024 and Glimmer contributors</sub>
