<p align="center">
  <img src="Resources/Icon.png" width="80" height="80" alt="Glimmer 光环图标">
</p>

<h1 align="center">Glimmer</h1>

<p align="center">
  <strong>在 Mac 和 Windows 上运行你的本地模型</strong><br>
  对话、读图、生成图片和短视频。用 Glimmer One 接入编辑器，切换模型时沿用同一个 ID。
</p>

<p align="center">
  <a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.2/Glimmer-v1.1.2-macOS-arm64.dmg"><strong>下载 macOS 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/download/v1.1.2/Glimmer-v1.1.2-Windows-x64.exe"><strong>下载 Windows 版</strong></a>&emsp;·&emsp;<a href="https://github.com/wow13022024/Glimmer/releases/tag/v1.1.2">v1.1.2 发布说明</a>
</p>

<p align="center">
  <img src="docs/screenshots/mac-main.png" width="45%" alt="运行中的模型、上下文、本地服务地址和运行时长">&emsp;<img src="docs/screenshots/usage.png" width="45%" alt="当前模型的 Token 用量、输出速度、本机和网络调用明细">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a>&emsp;·&emsp;<a href="#功能截图">功能截图</a>&emsp;·&emsp;<a href="#glimmer-one">Glimmer One</a>&emsp;·&emsp;<a href="使用说明.md">使用说明</a>&emsp;·&emsp;<a href="版本更新.md">更新记录</a>
</p>

**v1.1.2 改进本机 Agent 接入。** 配置助手可以读取本机地址和模型能力，把 Glimmer One 与具体模型放在同一分组。对话时也能沿用统一 ID，指定要使用的文字模型。[接入方法](使用说明.md#agent-连接检查) · [本次更新](https://github.com/wow13022024/Glimmer/releases/tag/v1.1.2)

## 快速上手

**安装包不含模型权重。** 如果电脑上已有模型，安装后就可以从列表里查找。图片和视频生成还需准备兼容的引擎。

| 平台 | 安装 | 运行条件 |
| :--- | :--- | :--- |
| Apple 芯片 Mac | 打开 DMG，将 Glimmer 拖入「应用程序」 | macOS 14 起可安装。内置 Ollama 和 GGUF 引擎需要 macOS 27 或更高版本，较早系统可接入已有的兼容引擎或本机服务。 |
| Windows x64 | 运行 EXE，按中文向导安装 | 可使用已有的 Ollama 或随附的 CPU 运行组件。独立的 Apple MLX 模型目录需在 Mac 上加载。 |

1. **选择模型。** 首次打开会自动扫描本机。点击模型名或「选择本机模型」，按名称、格式或能力搜索。
2. **调整参数。** 在模型停止时点击「上下文」右侧的数值。Glimmer 会记住每个模型的选择。显示「引擎管理」时沿用服务端设置。
3. **启动并使用。** 点击「启动模型」，等右上角显示「运行中」，再打开「对话」。需要换模型时，等生成结束后点击模型名。

<details>
<summary>升级后找不到新模型，或模型放在其他目录</summary>

扫描结果会保存在本机。升级 Glimmer、移动模型或安装新引擎后，停下当前模型，点击模型名右侧的圆箭头刷新。自定义目录可在模型列表左下角添加。扫描时不会试跑模型，启动时仍需检查内存、模型文件和引擎兼容性。

Glimmer 可识别 Ollama、GGUF、Strata、LM Studio、独立 MLX 目录和兼容的本机服务。支持的操作取决于引擎实际提供的功能。

[扫描范围](使用说明.md#扫描模型) · [引擎与平台支持](使用说明.md#新增引擎的接入方式) · [接管已运行的模型](使用说明.md#接管已运行的模型) · [手动接入本机服务](使用说明.md#接入其他本机引擎)

</details>

<details>
<summary>安装包校验与旧版升级</summary>

Mac 版采用本地签名，未经 Apple 公证。Windows 安装程序未签名。请从[发布页](https://github.com/wow13022024/Glimmer/releases/tag/v1.1.2)下载安装包，并核对 [SHA-256 校验值](https://github.com/wow13022024/Glimmer/releases/download/v1.1.2/SHA256SUMS.txt)。

1.0.7 起支持自动更新，也可在「功能 → 设置」中手动检查。1.0.6 及更早版本请手动安装。升级会中断模型服务和共享连接，请提前保存对话和生成结果。手动覆盖安装前，从菜单栏或系统托盘选择「退出软件」。[安装与升级说明](使用说明.md#安装与升级)

</details>

## 功能截图

以下截图来自 macOS 版 v1.1.1 和 v1.1.2。模型、对话、地址和用量均为演示数据，点击图片可放大查看。

### 选择模型与上下文

看卡片第三行就能区分对话、图片和视频模型。对话模型可选择支持的上下文长度。处理长文档时可以调高，内存紧张时可以调低。

<p align="center">
  <img src="docs/screenshots/picker.png" width="45%" alt="选择模型，查看 Qwen4、Qwen-Image 和 LTX 的格式、能力与电脑配置">&emsp;<img src="docs/screenshots/mac-context.png" width="45%" alt="对话模型的上下文选项，当前选中 64 K">
</p>

### 图片与视频参数

**图片**可选分辨率，部分模型还可调整步数和编辑强度。**视频**按可用画幅显示比例和分辨率，超过三行时在卡片区滚动，时长滑杆始终留在下方。

<p align="center">
  <img src="docs/screenshots/image-options.png" width="45%" alt="图片模型的分辨率、步数和强度">&emsp;<img src="docs/screenshots/video-options.png" width="45%" alt="视频模型的横屏、竖屏、方形等画幅与时长选择">
</p>

| 用途 | Apple 芯片 Mac | Windows x64 |
| :--- | :--- | :--- |
| [生成与编辑图片](使用说明.md#准备引擎和模型) | Diffusers、stable-diffusion.cpp、MFLUX、h3-image-mlx | Diffusers、stable-diffusion.cpp |
| [生成短视频](使用说明.md#准备视频引擎) | LTX-2.5 MLX，需 ltx-2-mlx 和 FFmpeg | Diffusers 格式的 LTX-Video 或 LTX-2 |

### 本地对话

对话区在主窗口下方展开。选择图片或视频模型后，可以直接写描述，也可以添加参考图再说明想要的变化。视频只接受一张首帧图片。

<p align="center">
  <img src="docs/screenshots/chat.png" width="40%" alt="主窗口下方展开本地对话，显示文字提问和回答">&emsp;<img src="docs/screenshots/video-chat.png" width="40%" alt="使用 LTX 模型，把光环图片作为首帧并描述运动方式">
</p>

每个模型在本次运行中保留最近 100 条消息。**清空对话或退出软件前，请另存需要的图片和视频。** 导入的原图和另存的副本会保留。[对话与文件保留规则](使用说明.md#对话和草稿会保留多久)

## Glimmer One

让编辑器和其他客户端使用同一个模型 ID。比如先请对话模型写分镜，再用视频接口生成短片，最后回到对话接口写字幕。只要本机装有相应模型，Glimmer One 会按请求选择模型。若上一个任务仍在生成，需要切换模型的 One 请求会排队等待。

1. 在「功能 → 设置」中开启 **Glimmer One**。
2. 打开「功能 → 网络共享」，点击对应的值复制。**本机使用无需开启共享，也无需访问密钥。**
3. 客户端的 Base URL 填入复制的地址，模型 ID 填 `Glimmer One`，保留中间的空格。两个 API 地址都已包含 `/v1`。

<p align="center">
  <img src="docs/screenshots/unified.png" width="45%" alt="Glimmer One 模式，共用统一模型 ID">&emsp;<img src="docs/screenshots/share.png" width="45%" alt="单模型共享，使用当前模型的原始 ID">
</p>

| 任务 | 在 Base URL 后追加 | 模型选择 |
| :--- | :--- | :--- |
| 对话、读图与工具调用 | `/chat/completions` | 按图片输入、工具调用等需求选择对话模型，可用 `text_model` 指定 |
| 生成图片 | `/images/generations` | 自动选择文生图模型，可用 `image_model` 指定 |
| 编辑图片 | `/images/edits` | 根据编辑能力和参考图数量筛选 |
| 生成短视频 | `/videos/generations` | 自动选择视频模型，可用 `video_model` 指定 |

客户端需要实际调用相应接口。在普通聊天中写「生成视频」仍会发送文本请求。

**本机接入**　Glimmer 在后台运行时，生成请求可自动启动或唤醒模型。通过 `GET /v1/models` 查询可用 ID。指定具体模型时可临时退出 One 模式，停止该模型后恢复原设置。彻底退出软件后停止监听。

**局域网共享**　开启「启用共享」后，设备使用「网络 API」和当前模式的访问密钥。点击密钥圆点即可复制。只想开放一个模型时，关闭 Glimmer One，改用该模型的原始 ID。两种模式的网络地址和密钥相互独立。

> [!IMPORTANT]
> 共享默认关闭，使用明文 HTTP，请只在可信局域网内开启。持有 One 密钥的设备可以请求主机加载未单独共享的模型。替换同名 Ollama 模型前，请先关闭共享并清空当前对话。

[配置 OpenCode 生图](使用说明.md#在-opencode-中生成图片) · [Agent 连接检查](使用说明.md#agent-连接检查) · [图像 API](使用说明.md#图像-api) · [视频 API](使用说明.md#视频-api) · [端口同步](使用说明.md#端口与-opencode-同步) · [局域网权限](使用说明.md#局域网设备)

## 用量统计与设置

「功能 → 用量统计」按当前模型显示今日、本月和累计用量，区分本机与网络请求。通过 Glimmer One 发起的请求计入实际运行的模型。直接连接其他引擎端口的调用不会经过 Glimmer。

优先显示 Token。图片或视频没有可用的 Token 数据时，分别按张数或部数统计，并显示每秒生成速度。缺少的分项显示为「—」。[用量与速度的计算方式](使用说明.md#如何看懂数字)

<p align="center">
  <img src="docs/screenshots/image-usage.png" width="45%" alt="没有可用 Token 数据时的图片张数和每秒生成张数">&emsp;<img src="docs/screenshots/video-usage.png" width="45%" alt="视频生成部数、速度和调用来源">
</p>

### 启动、休眠与更新

点击「功能」右上角的齿轮进入设置。「开机自启」控制登录后打开软件，「自动连接」控制打开软件后启动上次选择的模型。「智能休眠」会在空闲 5、15、30 或 60 分钟后释放由 Glimmer 加载的模型，收到请求时再唤醒。

<p align="center">
  <img src="docs/screenshots/mac-settings.png" width="30%" alt="开机自启、自动连接、Glimmer One 和隐藏菜单栏图标">&ensp;<img src="docs/screenshots/mac-settings-more.png" width="30%" alt="隐藏程序坞图标、智能休眠、重置统计数据和自动检查更新">&ensp;<img src="docs/screenshots/idle.png" width="30%" alt="智能休眠的四个时长选项">
</p>

- 两个隐藏图标选项互斥。关闭窗口后，仍可从保留的图标打开软件。
- 「重置统计数据」会清除所有模型的用量，保留对话、图片和模型设置。
- 「自动检查更新」开关左侧的圆箭头可立即检查更新。

[启动和图标设置](使用说明.md#启动和图标设置) · [智能休眠](使用说明.md#智能休眠) · [更新 Glimmer](使用说明.md#更新-glimmer) · [停止、断开与退出](使用说明.md#停止断开与退出)

### 功能与关于软件

点击左上角应用图标或「功能」可查看网络共享与用量统计。右上角的书本图标打开「关于软件」，可查看版本、访问项目、反馈问题或请作者喝茶。

<p align="center">
  <img src="docs/screenshots/mac-functions.png" width="45%" alt="功能页的网络共享、用量统计、关于软件与设置入口">&emsp;<img src="docs/screenshots/about.png" width="45%" alt="关于 Glimmer 1.1.2，包含项目地址、意见反馈和请我喝茶">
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
