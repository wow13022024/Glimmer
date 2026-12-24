<p align="center"><img src="Resources/Icon.png" width="104" height="104" alt="Glimmer 光环图标"></p>
<h1 align="center">Glimmer</h1>
<p align="center"><strong>智能助手启动器 · macOS 与 Windows</strong></p>
<p align="center">
  <a href="https://github.com/wow13022024/Glimmer/releases/latest">下载安装包</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#功能截图">功能截图</a> ·
  <a href="使用说明.md">完整使用说明</a> ·
  <a href="版本更新.md">版本更新</a>
</p>

Glimmer 把本机模型的选择、启动、对话和用量统计放在一个小窗口里。你可以从菜单栏或系统托盘控制模型，让编辑器连接本地服务，也可以把当前模型分享给同一局域网里的设备。

<p align="center">
  <img src="docs/screenshots/mac-main.png" width="46%" alt="macOS 主窗口，选择模型与上下文，一键启动">
  <img src="docs/screenshots/usage.png" width="46%" alt="Windows 用量统计，输入、输出与缓存命中的分布">
</p>

## 下载与安装

从 [GitHub Releases](https://github.com/wow13022024/Glimmer/releases) 下载适合本机的安装包。安装包包含运行组件，**模型权重需自行准备**。

| 平台 | 选择文件 | 安装方式 |
| --- | --- | --- |
| macOS 14+ · Apple Silicon | DMG | 打开磁盘映像，将 Glimmer 拖入「应用程序」。内置引擎需要 macOS 27，较早系统请使用已有的兼容引擎或本机服务。 |
| Windows x64 | EXE | 运行安装向导，可使用本机 Ollama 或随附的 CPU 运行组件。 |

Mac 版采用本地签名，未经 Apple 公证。Windows 安装程序未签名。请核对下载来源和发布页上的 SHA-256 校验值。升级前从菜单栏或系统托盘选择「退出软件」。

## 快速上手

1. **找到模型**　首次打开会扫描常用目录和本机服务。支持 Ollama、GGUF 和 LM Studio，Mac 还支持用 `mlx_lm.server` 启动独立 MLX 模型。模型没出现时，点击模型名并选择「添加目录」。
2. **选择上下文**　停止模型后点击上下文数字。第一次使用可以保留默认档位，内存紧张时调低一档。
3. **启动与对话**　点击「启动模型」，等状态变为「运行中」后打开「对话」。按回车发送。点击本地服务地址可复制到其他客户端。
4. **共享与统计**　点击左上角图标或「设置」，进入「网络共享」或「用量统计」。关窗后模型仍可运行，完全退出请使用菜单。

> [!IMPORTANT]
> 网络共享默认关闭。开启后，同一子网内持有密钥的客户端可调用当前模型。连接使用明文 HTTP，请只在可信局域网中使用。共享偏好会被记住，换用同名 Ollama 模型前请先关闭共享并清空当前对话。

## 功能截图

| 选择模型 · Windows | 选择上下文 · macOS |
| --- | --- |
| ![模型库的搜索框、引擎、量化格式和能力标签](docs/screenshots/picker.png) | ![双列上下文档位与模型上限](docs/screenshots/mac-context.png) |
| 按名称、格式或能力搜索。安装新模型后点圆箭头刷新。 | 查看识别到的上限，重新打开时自动定位到当前档位。 |

| 设置入口 · macOS | 网络共享 · Windows |
| --- | --- |
| ![设置中的网络共享与用量统计入口](docs/screenshots/mac-settings.png) | ![共享开关、密钥重置与可点击复制的连接信息](docs/screenshots/share.png) |
| 点击应用图标也能进入这两个页面。 | 开启后点击 API 地址、模型 ID 或密钥圆点即可复制。 |

| 本地对话 · Windows | 用量明细 · Windows |
| --- | --- |
| ![模型运行计时和本地问答](docs/screenshots/chat.png) | ![展开窗口后的用量统计与调用来源](docs/screenshots/usage-expanded.png) |
| 收起对话保留草稿，生成中的回答会继续。 | 按今日、本月或累计查看当前模型的本机和网络调用。 |

截图取自 macOS 原生测试窗口及 Windows 界面模拟环境。对话、连接信息和统计数字均为演示数据。点击图片可查看原图。

## 用量与隐私

- 内置对话和共享请求完成后立即记账。统计页可见时约每 3 秒检查匹配的本机 OpenCode 记录，其他页面或关窗驻留时约每 60 秒检查一次。完全退出后停止检查。
- 用量记录保存在本机，不写入对话正文或访问密钥。OpenCode 记录只读查询。其他直接调用模型引擎的应用可能不在统计范围内。
- [使用说明](使用说明.md) 包含接口配置、密钥授权、统计口径、常见问题和已知限制。

## 参与开发

| 目录 | 内容 |
| --- | --- |
| [macOS](macOS) | SwiftUI 与 AppKit 界面、模型管理、共享服务和 DMG 布局 |
| [Windows](Windows) | Electron 界面、Node.js 后端和 NSIS 安装程序 |
| [Resources](Resources) | 跨平台字体、图标与插图 |
| [Tests](Tests) · [BuildTools](BuildTools) | 回归测试、依赖清单及校验工具 |

请先阅读[贡献指南](CONTRIBUTING.md)和[构建说明](构建说明.md)。源码可以独立进行类型检查和多项测试。完整离线安装包的制作还需要按清单准备外部运行组件，克隆仓库不会自动下载这些组件。

[反馈问题](https://github.com/wow13022024/Glimmer/issues) · [安全报告](SECURITY.md) · [社区行为准则](CODE_OF_CONDUCT.md)

## 许可证

Copyright © 2026 wow13022024 and Glimmer contributors

Glimmer 的原创代码、文档和项目自有素材采用 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）。第三方字体、图标和运行组件保留各自的许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。项目不提供模型权重或模型使用授权。
