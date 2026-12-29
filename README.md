<p align="center">
  <img src="Resources/Icon.png" width="80" height="80" alt="Glimmer 光环图标">
</p>

<h1 align="center">Glimmer</h1>

<p align="center">
  <strong>适用于 macOS 和 Windows 的本地模型启动器</strong><br>
  在一个窗口里切换本地模型，完成对话、读图、图片编辑和短视频生成。<br>
  通过 Glimmer One 接入 OpenCode，或将模型共享给局域网内的其他设备。
</p>

<p align="center">
  <a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.8/Glimmer-v1.1.8-macOS-arm64.dmg"><strong>下载 macOS 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.8/Glimmer-v1.1.8-Windows-x64.exe"><strong>下载 Windows 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/tag/v1.1.8">v1.1.8 发布说明</a>
</p>

<p align="center">
  <img src="docs/screenshots/mac-main.png" width="45%" alt="运行中的模型、模型参数、本地服务地址和运行时长">&emsp;<img src="docs/screenshots/usage.png" width="45%" alt="当前模型的 Token 用量、输出速度、本机和网络调用明细">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a>&emsp;·&emsp;<a href="#功能截图">功能截图</a>&emsp;·&emsp;<a href="#glimmer-one">Glimmer One</a>&emsp;·&emsp;<a href="使用说明.md">使用说明</a>&emsp;·&emsp;<a href="版本更新.md">更新记录</a>
</p>

## 主要功能

- **模型管理**　自动查找本机模型和可用引擎。按名称、量化格式或能力筛选，给兼容的 GGUF 模型自动匹配视觉投影文件。
- **本地创作**　用对话模型写分镜，用图片模型生成或编辑画面，再把图片作为首帧生成短视频。
- **Glimmer One**　用同一个模型 ID 处理对话、图片和视频请求。Glimmer 会结合任务、上下文长度和可用内存选择模型。
- **局域网共享**　用访问密钥共享单个模型或 Glimmer One，支持让客户端指定 JSON 输出格式。
- **用量统计**　按模型查看用量和生成速度，分别统计本机与局域网设备的调用。
- **智能休眠**　让空闲的模型释放内存，收到新请求时自动唤醒。

## 快速上手

**安装包不含模型权重。** 如果电脑上已有模型，安装后就可以从列表里查找。图片和视频生成还需准备兼容的引擎。

| 平台 | 安装 | 运行条件 |
| :--- | :--- | :--- |
| Apple 芯片 Mac | 打开 DMG，将 Glimmer 拖入「应用程序」 | macOS 14 起可安装。内置 Ollama 和 GGUF 引擎需要 macOS 27 或更高版本，较早系统可接入已有的兼容引擎或本机服务。 |
| Windows x64 | 运行 EXE，按中文向导安装 | 可使用已有的 Ollama 或随附的 CPU 运行组件。独立的 Apple MLX 模型目录需在 Mac 上加载。 |

1. **选择模型。** Glimmer 首次打开时会自动扫描本机。试试搜索 `GGUF 4BIT 视觉`，找出支持读图的 4 位 GGUF 模型。
2. **调整参数。** 模型停止时，点击「模型参数」右侧的数值，按需调整上下文长度、输出尺寸或视频时长。Glimmer 会记住每个模型的设置。
3. **开始对话。** 点击「启动模型」，状态变为「运行中」后即可打开「对话」。

<details>
<summary>升级后找不到新模型，或模型放在其他目录</summary>

移动模型或安装新引擎后，点击模型名右侧的刷新按钮即可更新列表和技术标签。运行中也能刷新，当前对话和共享连接会保留。模型放在其他位置时，可以直接添加目录。

Glimmer 会查找 GGUF 文件、MLX 模型目录，以及由 Ollama、LM Studio、Strata 等管理的模型。要通过对话 API 读图，请将配套的 `mmproj` 文件放在兼容的 GGUF 模型旁，刷新列表后重新启动模型。

[扫描范围](使用说明.md#扫描模型) · [引擎与平台支持](使用说明.md#新增引擎的接入方式) · [接管已运行的模型](使用说明.md#接管已运行的模型) · [手动接入本机服务](使用说明.md#接入其他本机引擎)

</details>

<details>
<summary>安装包校验与旧版升级</summary>

Mac 版采用本地签名，未经 Apple 公证。Windows 安装程序未签名。请从[发布页](https://github.com/wow13022024/Glimmer/releases/tag/v1.1.8)下载安装包，并核对 [SHA-256 校验值](https://github.com/wow13022024/Glimmer/releases/download/v1.1.8/SHA256SUMS.txt)。

1.0.7 起支持自动更新，也可在「功能 → 设置」中手动检查。1.0.6 及更早版本请手动安装。升级会中断模型服务和共享连接，请提前保存对话和生成结果。手动覆盖安装前，从菜单栏或系统托盘选择「退出软件」。[安装与升级说明](使用说明.md#安装与升级)

</details>

## 功能截图

以下截图来自 Glimmer 1.1.8 的 macOS 界面，使用演示数据。

### 选择模型与设置参数

通过引擎和量化标签区分[同名模型](docs/screenshots/picker-variants.png)，再按文档长度选择上下文，例如将支持长文本的 Qwen4 调至 64 K。

<p align="center">
  <img src="docs/screenshots/picker.png" width="45%" alt="按图标和能力标签选择对话、图片或视频模型">&emsp;<img src="docs/screenshots/mac-context.png" width="45%" alt="对话模型的参数设置，当前上下文为 64 K">
</p>

### 图片与视频参数

生成图片时可选择分辨率，部分模型还支持调整步数和编辑强度。生成视频时可选择画幅、分辨率和时长。

<p align="center">
  <img src="docs/screenshots/image-options.png" width="45%" alt="图片模型的分辨率、步数和强度">&emsp;<img src="docs/screenshots/video-options.png" width="45%" alt="视频模型的横屏、竖屏、方形等画幅与时长选择">
</p>

| 用途 | Apple 芯片 Mac | Windows x64 |
| :--- | :--- | :--- |
| [生成与编辑图片](使用说明.md#准备引擎和模型) | Diffusers、stable-diffusion.cpp、MFLUX、h3-image-mlx | Diffusers、stable-diffusion.cpp |
| [生成短视频](使用说明.md#准备视频引擎) | LTX-2.5 MLX，需 ltx-2-mlx 和 FFmpeg | Diffusers 格式的 LTX-Video 或 LTX-2 |

### 本地对话

在「本地对话」中提问、用文字生成图片，或上传参考图进行编辑。生成短视频时可以只写描述，也可以添加一张图片作为首帧。

<p align="center">
  <img src="docs/screenshots/chat.png" width="40%" alt="使用 Qwen4 在本地对话中修改短片的开场白">&emsp;<img src="docs/screenshots/video-chat.png" width="40%" alt="使用 LTX-2.5，把光环图片作为首帧并描述运动方式">
</p>

本次运行期间，每个模型都会保留自己的对话和草稿，切换回来即可继续。确认同名模型的权重已更换后，Glimmer 会将新旧对话分开保存。**[清空对话](docs/screenshots/chat-clear.png)或退出软件前，请另存需要的图片和视频。** [对话与文件保留规则](使用说明.md#对话和草稿会保留多久)

## Glimmer One

在 OpenCode 等客户端中，`Glimmer One` 可以作为固定的模型 ID。支持图片和视频接口的客户端还能先让对话模型写分镜，再调用图片接口生成首帧，用视频接口制作短片。带上完整对话继续改稿时，Glimmer 会优先切回最近用过的兼容对话模型。

1. 在「功能 → 设置」中开启 **Glimmer One**。
2. 从「功能 → 网络共享」复制「本机 API」或「网络 API」。**本机使用无需开启共享，也无需访问密钥。**
3. 将复制的地址填入客户端的 Base URL，模型 ID 填 `Glimmer One`。地址已包含 `/v1`。

<p align="center">
  <img src="docs/screenshots/mac-settings.png" width="45%" alt="在设置中开启 Glimmer One">&emsp;<img src="docs/screenshots/unified.png" width="45%" alt="从网络共享复制本机或网络 API 地址和 Glimmer One 模型 ID">
</p>

**自动选模**　Glimmer 会先筛选能完成任务的模型，优先沿用已就绪的模型。需要加载时，还会参考内存压力和历史速度。如果自动选择的模型启动失败，符合条件的请求可改用一个兼容模型。指定模型或引用历史回复时不会改派，已经发给引擎的生成请求也不会重复发送。

**本机接入**　Glimmer 在后台运行时，客户端发来请求就能唤醒模型。想固定使用某个模型，可以把它的原始 ID 和 `Glimmer One` 放在同一组，共用本机 API 地址。[配置 OpenCode 等客户端](使用说明.md#agent-连接检查)

<details>
<summary>各类任务的 API 地址与选模参数</summary>

| 任务 | 在 Base URL 后追加 | 模型选择 |
| :--- | :--- | :--- |
| 对话、读图与工具调用 | `/chat/completions` | 按输入类型、上下文和所需能力选择，可用 `text_model` 指定 |
| 生成图片 | `/images/generations` | 自动选择文生图模型，可用 `image_model` 指定 |
| 编辑图片 | `/images/edits` | 根据编辑能力和参考图数量筛选，可用 `image_model` 指定 |
| 生成短视频 | `/videos/generations` | 自动选择视频模型，可用 `video_model` 指定 |

通过本机 `GET /v1/models` 查询可用模型及其能力。局域网只列出获准共享的模型 ID。同一 ID 对应多类模型时，可从 `variants` 读取各自的名称、特性和选模参数。

</details>

**局域网共享**　打开「启用共享」后，其他设备可通过「网络 API」和访问密钥连接。如需[只共享一个模型](docs/screenshots/share.png)，请关闭 Glimmer One，改用该模型的原始 ID。两种模式的网络地址和密钥相互独立。

> [!IMPORTANT]
> 共享默认关闭，使用明文 HTTP，请只在可信局域网内开启。持有 One 密钥的设备可以请求主机加载未单独共享的模型。更换同名模型前请先关闭共享，刷新并核对模型后再开启。

[配置 OpenCode 生图](使用说明.md#在-opencode-中生成图片) · [Agent 连接检查](使用说明.md#agent-连接检查) · [图像 API](使用说明.md#图像-api) · [视频 API](使用说明.md#视频-api) · [端口同步](使用说明.md#端口与-opencode-同步) · [局域网权限](使用说明.md#局域网设备)

## 用量统计与设置

在「用量统计」中选择今日、本月或累计，查看当前模型的用量和生成速度。调用明细分别列出本机和网络请求。通过 Glimmer One 发出的请求记在实际运行的模型下。绕过 Glimmer 直连引擎的请求不计入统计。

用量优先按 Token 统计。没有 Token 数据时，图片按张数、视频按部数统计。[用量与速度的计算方式](使用说明.md#如何看懂数字)

<p align="center">
  <img src="docs/screenshots/image-usage.png" width="45%" alt="没有可用 Token 数据时的图片张数和每秒生成张数">&emsp;<img src="docs/screenshots/video-usage.png" width="45%" alt="视频生成部数、速度和调用来源">
</p>

### 启动、休眠与更新

Glimmer 支持开机自启、自动加载上次选择的模型和自动检查更新。开启「智能休眠」后，Glimmer 会在空闲时释放模型占用的内存，收到请求后再唤醒模型。

<p align="center">
  <img src="docs/screenshots/mac-settings-more.png" width="45%" alt="设置中的智能休眠和自动检查更新">&emsp;<img src="docs/screenshots/idle.png" width="45%" alt="选择模型的空闲时长，图中设为 15 分钟">
</p>

[启动和图标设置](使用说明.md#启动和图标设置) · [智能休眠](使用说明.md#智能休眠) · [更新 Glimmer](使用说明.md#更新-glimmer) · [停止、断开与退出](使用说明.md#停止断开与退出)

### 功能与关于软件

在「功能」中管理网络共享和查看用量。「关于软件」提供版本信息、项目地址、意见反馈和「请我喝茶」入口。

<p align="center">
  <img src="docs/screenshots/mac-functions.png" width="45%" alt="功能页的网络共享、用量统计、关于软件与设置入口">&emsp;<img src="docs/screenshots/about.png" width="45%" alt="关于 Glimmer 1.1.8，包含项目地址、意见反馈和请我喝茶">
</p>

## 参与开发

[贡献指南](CONTRIBUTING.md) · [构建说明](构建说明.md) · [反馈问题](https://github.com/wow13022024/Glimmer/issues) · [安全报告](SECURITY.md) · [社区行为准则](CODE_OF_CONDUCT.md)

<details>
<summary>源码结构与构建准备</summary>

| 目录 | 内容 |
| :--- | :--- |
| [macOS](macOS) | SwiftUI 与 AppKit 界面、模型管理、共享服务和 DMG 布局 |
| [Windows](Windows) | Electron 界面、Node.js 后端和 NSIS 安装程序 |
| [Resources](Resources) | 跨平台模型命名规则、图像与视频引擎适配脚本、字体、图标与插图 |
| [Tests](Tests) · [BuildTools](BuildTools) | 回归测试、依赖清单及校验工具 |

克隆后可进行类型检查和多项测试。制作完整离线安装包需要按[构建说明](构建说明.md)准备外部运行组件。

</details>

## 许可证

原创代码、文档和项目自有素材采用 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）。第三方字体、图标和运行组件保留各自许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。项目不提供模型权重或模型使用授权。

<sub>Copyright © 2026 wow13022024 and Glimmer contributors</sub>
