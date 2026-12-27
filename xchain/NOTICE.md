# xChain 源码公开范围与第三方归属

本仓库供公众查看和下载 xChain-V1-rc2 源码。对于 xChain 自行编写且没有另行标明许可的部分，本次公开并未授予商业使用或再发布许可，也未对该部分采用 MIT 或其他通用开源许可证。GitHub 服务条款及适用法律已允许的行为不受本说明限制。

本仓库保留上游及第三方原有的版权和许可声明。上游文件中已有的许可继续适用，本说明不缩减其授予的权利。各组件范围请以对应版本的许可文本和文件头为准。

| 组件 | 随代码保留的位置 |
|---|---|
| Bitcoin Cash Node 及上游基础代码 | [COPYING](01-node/node/COPYING) 和各源文件头 |
| RandomX | [来源](01-node/node/src/randomx/VENDORED.md)、[许可](01-node/node/src/randomx/LICENSE) |
| mldsa-native | [来源](01-node/node/src/crypto/mldsa/VENDORED.md)、[许可](01-node/node/src/crypto/mldsa/LICENSE) |
| 其他第三方目录 | 包括 [LevelDB](01-node/node/src/leveldb/)、[secp256k1](01-node/node/src/secp256k1/)、[UniValue](01-node/node/src/univalue/) 和 [贡献工具](01-node/node/contrib/) 等各自保留的许可文件与版权头 |

上游节点目录中的名称、原始文档和网络示例随源码保留。请按本仓库的 [xChain 节点说明](01-node/) 与 [隔离网络说明](05-testnet/) 识别本候选的实际网络范围。
