# Web3AI 合版 V0.8 源码

在解压后的 Web3AI-V0.8-Source 中执行 `shasum -a 256 -c SHA256SUMS`。清单覆盖其自身以外的全部文件。
源码包括社区、数据工具、数据提炼、钱包、团队接入、节点、两套 RC2 SDK、构建脚本和自动化测试。
官方 Chrome ZIP 仅用于上游逐文件校验。联调版由钱包源码与 wallet/src 内的补丁构建。
本版统一按测试币显示和填写金额，支持 8 位小数。请参阅[本版验收记录](R10.md)。
隐藏目录 .runtime 保留依赖许可、Python wheel 和钱包离线 npm 包，不包含已安装环境。

## 本地开发

建议使用 Intel macOS、Node.js 22.13.1 以上、npm 10、Python 3.12、unzip、patch 和 Xcode 命令行工具。
先按 [README](README.md) 和 [构建依赖](scripts/macos-intel-deps.txt) 准备开发环境。
完整构建需要 npm、Python 依赖及原生开发库。缺少缓存时需联网安装。

```sh
bash scripts/build-apps.sh
node start.mjs --demo
```

节点源码和构建说明见 [xchain](xchain/01-node/README.md)。预编译节点、已安装依赖、dist、联调版 ZIP 及历史测试日志均不在本源码包。
部署文档中的安装脚本和预编译目录适用于 Mac 运行包。团队链接入另需已授权的本机私有环境，参见 [团队说明](scripts/team/README.md)。
请仅使用测试币。原始组件许可与分发范围见 [来源说明](SOURCES.md) 和 [xChain 声明](xchain/NOTICE.md)。

公开版基于 R10 源码归档，原始本地包 SHA-256 为 `1dcfcca5c9032440170cf31f576adfc5eb6d65d1ecbc337e7a4d970b998c5d54`。发布时调整了版本说明、团队连接配置和校验清单。校验公开附件请使用发布页的 SHA256SUMS.txt。
