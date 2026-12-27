# xChain · V1 RC2

**xChain-V1-rc2** 是基于 Bitcoin Cash Node 分支的节点、八个通用协议模块和 Python 开发包 **1.0.0rc2** 的公开源码快照。仅供隔离私链使用测试币和临时测试钥匙。未经独立专家复核，不要导入真实钱包或接入真实资金。

> **源代码公开可读。** xChain 自研部分目前未授予公众商用和再发布许可。上游及其他第三方代码继续适用原有许可。请先阅读[权利与来源说明](NOTICE.md)。

## 2026-12-22 通用协议增补

首次接入请先读[通用协议精简版](03-protocol/overview.md)，再按功能查看[身份与索引](03-protocol/identity.md)、[付款与费用](03-protocol/payment.md)和[签名与批量查询](04-sdk-python/integration.md)。[跨语言样例](04-sdk-python/vectors/interop.json)使用合成数据。

本次更新通用协议说明、Python 实现和测试，节点、共识、链上交易格式和条件支付脚本保持原样。[原版 RC2](https://github.com/cokechen1108-source/xchain/tree/d082516de4199fe4cd247a040d36a8ede1bb1a16)和增补版均标为 `1.0.0rc2`。请用 `git rev-parse HEAD` 核对具体提交。已有安装的同事请在新环境里从本次源码构建，保留原有环境和账本。

## 取得源码

```bash
git clone --branch rc2 --single-branch https://github.com/cokechen1108-source/xchain.git
cd xchain
```

节点目录含完整的上游测试数据。只需要看协议或开发 Python 应用时，可先只取相关目录。

```bash
git clone --filter=blob:none --sparse --branch rc2 --single-branch https://github.com/cokechen1108-source/xchain.git xchain-sdk
cd xchain-sdk
git sparse-checkout set 02-consensus 03-protocol 04-sdk-python 05-testnet
```

| 目录 | 内容 | 适合谁 |
|---|---|---|
| [01-node](01-node/) | 节点源码、依赖说明和开发构建入口 | 需要编译或验证节点的人 |
| [02-consensus](02-consensus/) | 网络标识、区块、签名、交易时限、扩容和转发策略 | 节点与钱包开发者 |
| [03-protocol](03-protocol/) | 八个模块的约定、样例和协议验证程序 | 交易及应用开发者 |
| [04-sdk-python](04-sdk-python/) | Python 源码、示例、单元用例和构建脚本 | 应用开发者 |
| [05-testnet](05-testnet/) | 演练网络标识、创世块和本机隔离启动工具 | 本机联调人员 |

八个模块分别为身份、账户与找回、授权、交易、条件支付、定额多方分账、固定周期额度和 XCAI 通用记录与索引。交易进入有效区块才能按链上结果核账。资料交付和质量需要应用单独判断。

## 先看不连接节点的例子

在仓库根目录使用 Python 3.9 或更高版本。第一个命令展示公开交易样本，第二个命令用临时钥匙构造模拟交易，需要可用的 OpenSSL 3.5 或更高版本。详见 [Python 开发说明](04-sdk-python/)。

```bash
PYTHONPATH="$PWD/04-sdk-python" python3 -B 04-sdk-python/examples/vectors.py
PYTHONPATH="$PWD/04-sdk-python" python3 -B 04-sdk-python/examples/protocols.py
```

[源码摘要](SOURCE.sha256)覆盖本次提交内除清单自身外的全部跟踪文件。完整克隆可在仓库根目录用 `shasum -a 256 -c SOURCE.sha256` 或 `sha256sum -c SOURCE.sha256` 核对。只取部分目录时无需执行整树核对。

## 范围

仓库不含编译后的节点、预装依赖、私有服务接入配置、真实账本、内部测试回执、账号或个人钥匙。拉取源码不会接入任何团队节点。请在独立目录准备离线环境，勿开放节点管理接口。该候选版未完成公开网络及真实资金验收。涉及资金、签名和钥匙权限的设计需要独立专家审查。
