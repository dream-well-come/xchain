# Lite 的独立 xChain 钱包

Lite 使用 [xChain Wallet 2.1.0](https://github.com/cokechen1108-source/xchain-wallet/tree/bceb2660d9304720208a170a6c16805ee3bf13cd)。[upstream](upstream/) 保留上游原始源码和配套的团队 SDK。根目录下的 `wallet/src`、`wallet/backend.py` 和 `wallet/RECOVERY.md` 属于 V0.8 的旧接入方案。Lite 的扩展构建只读取新版本源码。

## 本地安装

使用 Node.js 22 和 Python 3.12，在本项目根目录执行以下命令。

```sh
bash scripts/build-wallet.sh
```

此命令校验 [上游文件清单](upstream.sha256) 和钱包专用 SDK，安装锁定的 npm 依赖并编译两个独立的 Chrome 扩展。在新的 Chrome 用户资料中打开 `chrome://extensions`，开启开发者模式，选择“加载已解压的扩展程序”。每份资料只安装一个环境的扩展。

| 环境 | 选择目录 | 网页入口 | 钱包服务 | 扩展 ID |
| --- | --- | --- | --- | --- |
| 本机隔离链 | `wallet/dist` | `http://127.0.0.1:4179` | `127.0.0.1:24971` | `pcnmfgknapokdcdgdciikipbpceecjhh` |
| 团队跟随节点 | `wallet/dist-team` | `http://127.0.0.1:4178` | `127.0.0.1:24972` | `bpapooifejpapdoniekijamckafeijom` |

Lite 在 4179 提供隔离链社区，在 4178 提供[团队链社区](../scripts/team/LITE.md)。编译团队版不会自动启动 4178 的服务。两个扩展的上游清单均允许上述两个网页来源，各来源需要独立授权。构建脚本将 [公钥](extension-keys.json) 加入清单以固定各自的扩展 ID。公钥不包含钱包资料。ZIP、SHA-256 校验文件和解压后的目录均由本地构建生成，社区使用 [wallet-release.js](../market/community/src/wallet-release.js) 中的 `walletBuilds` 选择对应版本。直接运行上游的默认 `npm run build` 会指向历史端口 24961，无法代替本项目构建。

## 连接与交易

首次连接可以在扩展中创建通用钱包，妥善保存加密备份。钱包密码只在扩展中输入。登录签名用于证明 DID 归属，身份登记、挂单、订单、备款和条件锁款均需单独确认。普通收款和转账从扩展首页操作。1 测试币等于 100,000,000 最小单位。备款费、锁款费和结算费各为 0.0005 测试币，普通转账按字节计费。若已备款但尚未锁款，先在原订单核对交易状态。

社区显示“协议余额”，对应 DID 的协议账户。钱包首页的“可用余额”还包含普通收款地址上的可支配测试币，并将待确认、已备款和已锁定的金额单独显示。这两个数字可能不同。

上游仅在隔离链开放新订单的余额支付（`fundOrder`）。团队链新订单采用专门预分配的输入，走 `signFunding`，待确认后在原订单走 `signLock`。团队版需要本机跟随节点、配套服务及团队检查点。两个环境的资料、索引和测试币应分开管理。详见 [网页钱包协议](upstream/extension/PROTOCOL.md)、[本机服务配置](upstream/backend/README.md) 和 [备份及升级](upstream/docs/安装与升级.md)。

## 在隔离链复验

在安装好项目钱包运行环境后，可运行原生测试。端到端测试还需启动独立 Lite 隔离服务，准备 Python Playwright 和可加载扩展的 Chromium。如需 Chrome for Testing，通过 `CHROME_BIN` 指定可执行文件。

```sh
bash scripts/qa/verify-wallet-native.sh
python3 -Bu scripts/qa/lite-extension.py --isolated
```

第二条命令会在 4179、24971 上核对隔离标志，使用临时浏览器资料、随机密码和测试身份进行操作。它会在所选隔离链写入测试交易。仅检查新身份登录时可追加 `--login-only`。追加 `--resume-after-refusal` 会在首次锁款时拒签，再通过原订单继续锁款。追加 `--transfer` 会在两个临时钱包之间实际转账 0.0001 测试币，核对手续费和区块确认。团队构建的模拟协议测试仅验证浏览器行为，团队节点连通性需另行实测。
