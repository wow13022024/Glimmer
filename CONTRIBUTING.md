# 参与 Glimmer

欢迎修正文档、补充模型兼容性信息和提交代码。提交前请先搜索现有 Issue，避免重复。涉及密钥、越权访问或隐私泄露时，请按[安全报告指南](SECURITY.md)处理。

## 本地检查

从自己的 Fork 创建分支，每次提交聚焦一个问题。以下检查无需下载模型，也不需要完整的打包缓存。

**Node.js 24** 可运行 Windows 后端、模型发现与命名、Strata 模拟服务、共享与用量测试。部分子进程用例仅在类 Unix 系统执行。

```sh
node --test --test-concurrency=4 Tests/windows-*.test.cjs
```

**Apple Silicon Mac** 可使用 Xcode 27.3 或兼容工具链检查 Swift 源码、模型识别、用量统计和本机回环共享。

```sh
swiftc -DDEBUG -typecheck -parse-as-library -swift-version 5 -target arm64-apple-macosx14.0 macOS/*.swift Tests/UI.swift
cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift Tests/MLXCatalog.swift Tests/ModelLocations.swift Tests/InferCheck.swift | swift -
cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift macOS/Usage.swift Tests/UsageCheck.swift | swift -
python3 -B Tests/lan.py
```

调试模式不启动更新服务。准备好[构建依赖](构建说明.md#2-准备构建环境)后，可运行 `python3 -B Tests/updates.py`，使用一次性密钥检查更新清单和 Windows 客户端验签。

**引擎与界面**　已有 Ollama 引擎时，可按[回归测试说明](构建说明.md#3-运行回归测试)运行 `Tests/windows-engines.cjs`，用临时小模型检查识别、启动和用量保存。测试模型启停前请确认本机端口空闲，避免打断已有请求。Windows 界面测试可通过 `PLAYWRIGHT_PACKAGE` 指向本地已安装的 Playwright。完整打包另需准备[依赖清单](BuildTools/lock.json)中的外部组件。

## 提交前

- 说明复现方法、改动理由、测试环境和未覆盖项。界面变动请附截图，明确区分原生窗口与模拟数据。
- 修复问题时尽量添加能复现问题的测试。涉及两端共用的交互时，分别说明 macOS 与 Windows 的表现。
- 修改 `Resources/ModelRules.json` 中的命名规则时，请在 `Tests/model-titles.json` 补充样例。两个平台共用这组样例，显示名称的变化不应改变模型的原始 ID。
- 修改模型能力识别或 Glimmer One 选模规则时，请在 `Tests/model-capabilities.json` 补充两端共用的样例。调整服务过滤规则时，需同时验证纯引擎条目会被排除、名称相近的真实模型仍能选用。
- 修改自动唤醒或流式用量统计时，请分别在 `Tests/wake-inputs.json` 或 `Tests/reply-events.json` 补充样例，覆盖正常请求和异常情况。
- 不提交模型、安装包、凭据、本机数据库或原始聊天记录。请检查日志、截图、剪贴板内容和文件路径，删除私人信息。
- 保留第三方许可和来源。仅提交有权按本项目许可共享的内容。日常贡献无需修改版本号或生成安装包。

提交 Pull Request 即表示你愿意让自己的原创贡献按 [GPL-3.0-only](LICENSE) 分发。参与交流时请遵守[社区行为准则](CODE_OF_CONDUCT.md)。
