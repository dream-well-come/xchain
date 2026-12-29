# Web3AI 服务器版 V0.8.2 源码来源

交付证明的依赖、公开参数来源与许可证见[第三方声明](scripts/delivery-proof/THIRD_PARTY_NOTICES.txt)。

| 组件 | 拉取来源 | 固定提交 |
| --- | --- | --- |
| MindPack | chocolateJL/mindpack 的「接入数据市场和区块链」 | `708c46477568b0c2f688d81551fbccb0d32edc47` |
| xChain RC2 节点、协议与 SDK | cokechen1108-source/xchain 默认分支 | `d6642aa87381c775d3226ee3a56fcdad9eaa52be` |
| DataSovereign 社区 | dream-well-come/xchain 的 V1.1.6 标签 | `7440e180581f072083a61e738f0807eefc2d1ff12373656f01d0e93a4c65715a` |
| 钱包与团队 SDK | cokechen1108-source/xchain-wallet 的 main 快照 | `bceb2660d9304720208a170a6c16805ee3bf13cd` |
| 原钱包源码基线 | cokechen1108-source/xchain-wallet 的 v1.2.0 | `b6cb7eca099f75104327e9bdad5901a28a8d9ce6` |
| xChain 钱包 Chrome 测试版 | cokechen1108-source/xchain-wallet-releases 的 v1.2.0 说明标签 | `a8fcd49e0138eb92a3297446e1a1525d4e1c38c5` |

- [MindPack 分支](https://github.com/chocolateJL/mindpack/tree/%E6%8E%A5%E5%85%A5%E6%95%B0%E6%8D%AE%E5%B8%82%E5%9C%BA%E5%92%8C%E5%8C%BA%E5%9D%97%E9%93%BE)
- [xChain 提交](https://github.com/cokechen1108-source/xchain/tree/d6642aa87381c775d3226ee3a56fcdad9eaa52be)
- [DataSovereign V1.1.6](https://github.com/dream-well-come/xchain/releases/tag/V1.1.6)
- [钱包与团队 SDK 快照](https://github.com/cokechen1108-source/xchain-wallet/tree/bceb2660d9304720208a170a6c16805ee3bf13cd/sdk) · [团队 SDK 说明](wallet/upstream/sdk/README.md) · [111 个文件的 SHA-256](wallet/upstream.sha256)
- [原钱包源码提交](https://github.com/cokechen1108-source/xchain-wallet/tree/b6cb7eca099f75104327e9bdad5901a28a8d9ce6) · [上游说明](wallet/upstream/README.md)
- [钱包 v1.2.0](https://github.com/cokechen1108-source/xchain-wallet-releases/releases/tag/v1.2.0) · [未修改的发行附件](wallet/vendor/xChain-Chrome-Team.zip) · [中文说明](wallet/vendor/INSTALL-zh-CN.md)

服务器版按[站点钱包说明](wallet/SEED.md)在构建时指定 HTTPS 来源。下文介绍完整源码包的本机构建及历史组件。

本分支的 [钱包 2.1.0 源码](https://github.com/cokechen1108-source/xchain-wallet/tree/bceb2660d9304720208a170a6c16805ee3bf13cd) 保存于 wallet/upstream。[构建脚本](scripts/build-wallet.mjs) 先校验上游文件并生成两个 2.1.0 包，再在临时构建目录应用 [Web3AI 统一版修改](wallet/merged/)，生成项目版 2.2.7，保留第三方声明。社区和团队钱包通过[市场接口](market/community/rc2/wallet-bridge.mjs)和[本机钱包进程](scripts/team/lite_bridge.py)对接。详见[首次登记与发布验收记录](DID-REGISTRATION.md)。旧 1.2.0 附件和适配代码仅用于历史对照。

钱包 SDK wheel 的 SHA-256 为 `9a914cea11ce60469f3587c975258839d93d78cf2118d6abd96aba68d61113c7`。[校验脚本](scripts/check-wallet-sdk.py) 核对源码、wheel 与安装后的模块。简化版隔离市场和钱包后端使用这套 SDK，公开 RC2 SDK 保留独立解释器与回归用例。详见 [源码说明](00-SOURCE.md) 和 [验证记录](LITE-TESTS.md)。

MindPack 从 `165b838` 更新至 [`708c464`](https://github.com/chocolateJL/mindpack/commit/708c46477568b0c2f688d81551fbccb0d32edc47)，沿用 MindPack 原版界面与交互，适配窄屏显示、返回市场和选中经验交接。已核对上游至 `1c238a6`，仅合入脱敏、内容指纹、经验库和本地网页校验的核心更新。

本地 xChain 演练脚本的 RPC 预热修正见[补丁](xchain-rpc-warmup.patch)。xChain 的公开范围与第三方归属以 [xchain/NOTICE.md](xchain/NOTICE.md) 为准。本次合版按项目方确认的授权发布，保留上游声明。本次发布不另行授予下游商业使用或再发布许可。

交付证明使用 Noir 1.0.0-beta.9、Aztec bb.js 0.87.9、BN254 公共参数和本地电路，见[来源、校验和复编步骤](scripts/delivery-proof/README.md)与[依赖锁](scripts/delivery-proof/package-lock.json)。
