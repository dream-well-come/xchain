# Web3AI 合版 V0.8 源码来源

| 组件 | 拉取来源 | 固定提交 |
| --- | --- | --- |
| MindPack | chocolateJL/mindpack 的「接入数据市场和区块链」 | `165b8388117e04ec29b676864f500c740f4de903` |
| xChain RC2 节点、协议与 SDK | cokechen1108-source/xchain 默认分支 | `d6642aa87381c775d3226ee3a56fcdad9eaa52be` |
| DataSovereign 社区 | dream-well-come/xchain 的 V1.1.6 标签 | `7440e180581f072083a61e738f0807eefc2d1ff12373656f01d0e93a4c65715a` |
| 钱包与团队 SDK | cokechen1108-source/xchain-wallet 的 main 快照 | `0ea4146e7cbb5609bd651550feead475c3e7281c` |
| 原钱包源码基线 | cokechen1108-source/xchain-wallet 的 v1.2.0 | `b6cb7eca099f75104327e9bdad5901a28a8d9ce6` |
| xChain 钱包 Chrome 测试版 | cokechen1108-source/xchain-wallet-releases 的 v1.2.0 说明标签 | `a8fcd49e0138eb92a3297446e1a1525d4e1c38c5` |

- [MindPack 分支](https://github.com/chocolateJL/mindpack/tree/%E6%8E%A5%E5%85%A5%E6%95%B0%E6%8D%AE%E5%B8%82%E5%9C%BA%E5%92%8C%E5%8C%BA%E5%9D%97%E9%93%BE)
- [xChain 提交](https://github.com/cokechen1108-source/xchain/tree/d6642aa87381c775d3226ee3a56fcdad9eaa52be)
- [DataSovereign V1.1.6](https://github.com/dream-well-come/xchain/releases/tag/V1.1.6)
- [钱包与团队 SDK 快照](https://github.com/cokechen1108-source/xchain-wallet/tree/0ea4146e7cbb5609bd651550feead475c3e7281c/sdk) · [团队 SDK 说明](wallet/upstream/sdk/README.md) · [77 个文件的 SHA-256](wallet/upstream.sha256)
- [原钱包源码提交](https://github.com/cokechen1108-source/xchain-wallet/tree/b6cb7eca099f75104327e9bdad5901a28a8d9ce6) · [上游说明](wallet/upstream/README.md)
- [钱包 v1.2.0](https://github.com/cokechen1108-source/xchain-wallet-releases/releases/tag/v1.2.0) · [未修改的发行附件](wallet/vendor/xChain-Chrome-Team.zip) · [中文说明](wallet/vendor/INSTALL-zh-CN.md) · [第三方声明](wallet/dist/THIRD_PARTY_NOTICES.txt)

钱包发布仓库的标签仅含 README。独立源码仓库已提供扩展、后端、网关、文档与测试。本次 main 快照新增 sdk/ 并更新说明，扩展、后端和网关源码与 v1.2.0 相同。本版按锁文件编译，在合入本地主题前逐项对照官方发行文件。本次构建与实测结果见[R10 验收记录](R10.md)，上版见[R9 验收记录](R9.md)。官方 ZIP 的 SHA-256 为 `0810a66c227fe2c54acb90a1eb27f98a2a9e361f55be713c53b856db26608481`，安装说明为 `703eae4a81b5b94c1633de3086d74275b473d882f6e2ec7de1a69c6797d919d0`。本地[构建脚本](scripts/build-wallet.mjs)保留原签名、备份和交易实现，应用[本机服务补丁](wallet/src/loopback.patch)和[订单签署补丁](wallet/src/fund.patch)并重编，使 R9 扩展只连接本机钱包服务，严格检查团队链历史锚点。扩展保留固定标识和本地主题，支持工作台查询版本、联调标识及打开扩展。团队入口还可发起单笔订单备款授权，详见[审批实现](wallet/src/fund.ts)和[社区校验](market/community/rc2/extension_funds.py)。原版发布包和联调版使用各自的网关。原签名恢复、联调服务和测试详见[钱包说明](wallet/RECOVERY.md)。扩展标识用的公开材料与任何用户钱包无关。联调版仅供本机使用，第三方声明及官方附件原样保留。

[钱包开发说明](wallet/upstream/docs/开发与验证.md)指定的团队 wheel 摘要为 `9a914cea11ce60469f3587c975258839d93d78cf2118d6abd96aba68d61113c7`。钱包环境使用上述安装包，[模块核验](scripts/check-wallet-sdk.py)通过。团队工作台和扩展后端使用同一份团队 SDK。本机隔离市场继续使用公开 RC2 构建的 `f0d608a22e092272c80fc28c891e4d566c6c51cc5c43349d113a84d0b2ea61ef`。隔离适配只在[复测脚本](scripts/qa/verify-wallet-api.py)中生效。后端依赖见[离线版本锁](scripts/qa/wallet-api.lock)。

R8 以 V1.1.5 为三方合并基线，采用本地的 V1.1.6 发布源码。标签对象为 `0528352b810e3ca7dd3a30b76b080b46bffbecb7500a5752f7975f6089929a83`。独立版 ZIP 的 SHA-256 为 `9da0ce37643d0e717704879e672e1188737cd074b37f7291bb3d02ca0a518822`。统一版另外保留了工作台导航、数据评估草稿、交付核验、进度展示和钱包查询，增加了挂单编号回显、备款状态及跨身份刷新验证。

MindPack 应用了社区发布版自带的适配补丁，后续改动集中在共用导航、主题和首访行为。本地 xChain 演练脚本的 RPC 预热修正见[补丁](xchain-rpc-warmup.patch)。xChain 的公开范围与第三方归属以 [xchain/NOTICE.md](xchain/NOTICE.md) 为准。本次合版按项目方确认的授权发布，保留上游声明。本次发布不另行授予下游商业使用或再发布许可。
