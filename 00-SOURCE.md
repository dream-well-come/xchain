# Web3AI 服务器版 V0.8.2 源码与构建

阅读[交易与升级说明](TRADE.md)了解新旧订单兼容、备份及验证范围。

服务器部署请按[部署手册](deploy/seed/README.md)操作。以下本机步骤适用于完整源码包。

本版基于合版简化版 V0.9，包含社区、MindPack、xChain RC2 节点与两套 SDK、钱包 2.1.0 源码、Web3AI 2.2.7 统一版修改和测试。获取后可在根目录执行 `shasum -a 256 -c SHA256SUMS`。清单覆盖自身以外的版本控制文件。生成的插件 ZIP 单独附带摘要。

## 本地构建

本次验证环境为 Intel macOS、Node.js 22.13.1 以上、npm 10、Python 3.12、支持 ML-DSA-44 的 OpenSSL 3.5 以上。构建节点需要 Xcode 命令行工具和[原生依赖](scripts/macos-intel-deps.txt)。先将 Python 3.12 设为当前 `python3`。准备依赖时可用已有的 conda 或 micromamba 根据显式列表创建独立环境。

```sh
export XCHAIN_DEPS=/absolute/path/to/native-deps
export XCHAIN_OPENSSL_LIB="$XCHAIN_DEPS/lib/libcrypto.3.dylib"
JOBS=4 bash scripts/build-node.sh
bash scripts/build-apps.sh
node start.mjs --isolated
```

已有可用 RC2 节点时可跳过节点编译并将 `XCHAIN_BIN` 指向 bitcoind。若使用相同平台的离线 Python 依赖，可在构建节点后用 `WEB3AI_PYTHON=python3.12 bash scripts/install-runtime.sh` 初始化或修复环境。该命令不构建网页和插件。

- MindPack 由 npm 构建，使用 `mindpack/src/web/ui.ts` 内的独立界面。社区加载 ES 模块，社区导航文件来自 `ui/`。
- `bash scripts/build-wallet.sh` 校验钱包快照，编译隔离版、历史跟随版，并用系统 `patch` 在临时目录应用 `wallet/merged/team.patch` 和 `wallet/merged/refund.patch` 构建统一版。插件包、固定扩展 ID 及其摘要由同一次构建产生。安装见[钱包说明](wallet/README.md)。
- `.runtime/wallet-python` 用于插件后台和简化版市场，含团队 SDK、HTTP 服务依赖与 cryptography。`.runtime/python` 保留公开 RC2 SDK 独立验证环境。若自定义 `XCHAIN_PYTHON`，需包含前者全部依赖。
- `.runtime/config.json` 可设置 mode、node、python、libcrypto。可选模式为 isolated 和 demo。命令行与环境变量优先。源码排除已安装环境、节点二进制、构建目录和运行记录。
- 其他平台请按[节点说明](xchain/01-node/README.md)准备原生依赖和平台对应的 Python 包。钱包的离线依赖按 Intel macOS 打包。其他系统本轮未经验证。

测试命令与结果见 [LITE-TESTS.md](LITE-TESTS.md)。上游组件保留各自许可与署名，见 [SOURCES.md](SOURCES.md)。
