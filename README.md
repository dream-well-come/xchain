# Web3AI 合版 V0.8

[下载合版 V0.8](https://github.com/dream-well-come/xchain/releases/tag/V0.8) · [源码构建](00-SOURCE.md) · [R10 验收记录](R10.md) · [团队接入](scripts/team/README.md)

本次公开发行对应本地 R10。集成数据工具、社区 V1.1.6、钱包 v1.2.0 和 xChain RC2，仅供测试。Intel Mac 用户可下载运行包，其他平台请参考构建说明。请核对发布页附件的 SHA-256。

本机演示和隔离链无需填写团队信息。连接已部署的团队链时，先按[团队说明](scripts/team/README.md)单独配置 `~/.config/web3ai/team.json`。公开包不含服务器地址、账户凭据或本地钱包。上游组件的许可与署名见[来源说明](SOURCES.md)。

## 工作台

左侧导航包含「数据工具」「数据市场」「我的钱包」和「xChain」。数据工具下的[数据提炼](http://127.0.0.1:4789/)用于处理本机会话，[数据评估](http://127.0.0.1:4178/#assess)用于选择文件、检查质量和匹配需求。窄屏点击左上角菜单即可展开导航。

本版合入[社区 V1.1.6](market/community/V1.1.6.md)，保留[团队 SDK](wallet/upstream/sdk/README.md)与从 [xChain 钱包源码](wallet/upstream/README.md)编译的 Chrome 扩展。参见[R10 验收报告](R10.md)、[R9 历史记录](R9.md)、[来源和版本](SOURCES.md)与[导航](NAVIGATION.md)。

## 测试币金额

价格、预算、费用、转账和审批均按测试币填写或核对，最多 8 位小数。售价 0.001 测试币时，输入 `0.001`。搜索可用「预算不超过 0.001 测试币」。链上和接口仍使用整数最小单位，已有资产、成交及订单金额保持不变。

V0.8 对应 R10 构建，Chrome 联调扩展沿用 `1.2.0 · Web3AI R9` 标识与原扩展 ID。请按[钱包更新说明](wallet/RECOVERY.md)就地更新并重新加载，按钱包页面中的 SHA-256 核对安装包。历史验收报告中的截图和示例对应各自版本。

## 团队链验收

本次联调使用原 Mac 和已部署的团队跟随节点。先打开[工作台登录](http://127.0.0.1:4197/login.html)，从原机私有目录的 access.json 取对应角色的本机授权码。普通窗口登录 buyer，用另一浏览器配置登录 seller，两个角色不要共用 Cookie。授权码可操作测试币，请勿发送给他人。不要把私有目录、钥匙串导出或浏览器配置放进发行包。

- [数据市场](http://127.0.0.1:4197/) · [我的钱包](http://127.0.0.1:4197/wallet.html) · [区块高度](http://127.0.0.1:4197/chain.html) · [数据提炼](http://127.0.0.1:4797/)
- 服务中断后按[恢复说明](scripts/team/README.md)执行。原机已有角色与数据库时才运行 `python3 -IB scripts/team/start.py --team`。只读探测会交叉检查网关、链尖和领款程序心跳。其它电脑解压后默认本机隔离模式。
- 团队模式把链上请求发送至团队服务器的跟随节点。工作台账户的签名密钥保存在本机钥匙串。扩展账户独立加密保存，密码只在 Chrome 扩展页输入。独立领款进程运行在这台 Mac 上。请保持本机联网、唤醒并保留原买卖双方浏览器资料。
- 仅在启用了联调扩展的桌面 Chrome 上使用「用 Chrome 钱包备款」。买家可先试[转账与收款](wallet/RECOVERY.md)。新建扩展钱包初始余额为 0，向它的普通地址转入团队测试币即可。每次转账另计手续费。
- 卖家发布无敏感信息的测试文件。买家创建订单并先「开始接收」，卖家随后「连接并发送」。直传使用浏览器的数据通道。买家验的是密文和签单材料，只有有效领取确认后才能核验原件。此工作台仅绑定本机回环地址，验收时两端须在同一台 Mac 的不同浏览器配置中打开。
- 选择工作台付款，或用 Chrome 扩展签署本单备款。扩展备款需确认地址末六位、金额和成交摘要。提交后回到原订单，等备款入块再点「继续锁款」。若有超时，先查原始交易号，切勿换方式重复支付。
- 锁款后第 6 至 36 块允许领取。第 37 块起仍未领取时，可由原退款方主动签退。取消订单后的已到账备款和退款都留在买家市场账户，已付费用不退。
- 脚本 `scripts/team/enroll.py` 是原验收机一次性拨付工具，依赖既有专用测试签名器。首次安装服务器还需要团队提供的固定版本 Linux 运行文件。恢复时不会重新拨款或重装服务器。发行包不含服务器访问凭据和本机测试账户。

## 发布和成交

普通挂单由卖家在链下签名，社区保存后立即生效。发布、修改和撤销均免挂单费。同一社区的其他用户在下次同步时看到变动。正常前台浏览时，数据广场约每 10 秒刷新一次，需求广场和我的交易约每 5 秒刷新一次。已提交响应或有过交易的挂单不能修改或撤销。修改后旧编号失效。

卖家签署成交条款，买家核对密文并批准备款，成交条款摘要随备款交易上链。若显示「尚未锁款」，请在备款确认后回原订单点击「继续锁款」。领取和退款期限从锁款入块开始计算。订单详情与对账文件可查看摘要和存证交易号。RC2 结算只支持整包买断，演示模式可体验按次付费。

链下挂单仅在同一社区可见。接入持久化环境时需保存社区数据库、签名和订单全文，链上摘要无法恢复这些记录。详见[社区 RC2 说明](market/community/rc2/README.md)。

## 启动本机隔离环境

完整包适用于 Intel macOS，使用 Node.js 22.13.1 或更新版本及 Python 3.12。首次解压后在本目录执行以下命令。如果 Python 不在 PATH，用 `WEB3AI_PYTHON` 指定解释器的绝对路径。以后只需执行第二行。

```sh
bash scripts/install-runtime.sh
node start.mjs
```

打开 [数据市场](http://127.0.0.1:4178/)，在左侧选择「数据工具」下的功能或进入 xChain。默认运行本机隔离测试链，使用临时测试身份和测试币。退出时在启动终端按 Ctrl+C。数据提炼的本机存储目录位于 `.runtime/mindpack-home`。隔离链及其订单随服务重启重置。

### 连接钱包

1. 默认隔离链在[我的钱包](http://127.0.0.1:4178/wallet.html)展示测试身份的可用余额、预留、订单和手续费。隔离链按需备款，与团队测试链分开。请勿把团队链测试币发到隔离链地址。
2. 团队链工作台与扩展分别保管签名密钥。团队链模式下，使用工作台「收款」中的普通地址和扩展进行双向转账。扩展的普通转账使用 P2PQH 地址，订单备款专用授权页可向买家 P2SH32 市场账户备款。锁款和退款使用工作台授权。工作台和扩展均以测试币为单位，最多输入 8 位小数。例如发布价格为 0.01 测试币时，直接填写 `0.01`。
3. 在桌面 Chrome 120 或更新版本的 `chrome://extensions/` 开启开发者模式，点击「加载已解压的扩展程序」，选择运行包内的 `wallet/dist` 或解压后的[联调版 ZIP](wallet/Web3AI-xChain-Chrome-1.2.0.zip)目录。在同一 Chrome 配置打开钱包页，点击「重新检测」，再点击「打开团队钱包」。
4. 已装旧版联调扩展的用户请先导出加密备份，保留浏览器配置，更新原目录并重新加载扩展。联调版仅连接本机 127.0.0.1 的 24961 端口，启动团队钱包服务后可用，此版不提供水龙头。官方独立版继续使用自己的网关和存储，扩展不会自动导入其他账户。
5. 广播超时先按原交易编号核账。必要时在原交易详情中选择「仅提交原交易」。请参阅[钱包安装、服务和签名恢复说明](wallet/RECOVERY.md)。

### 快速演示

需要快速预览界面时运行 `node start.mjs --demo`，然后打开 [本地演示](http://127.0.0.1:4173/)。数据提炼仍使用端口 4789，数据评估和市场使用端口 4173。演示用样例身份和模拟回执。可在「数据工具 → 数据提炼 → 连接与外发 → 上架到社区」交接已审核且已授权分享的经验。

## 用合成数据验收

启动空白本机隔离链后，可以在第二个终端运行 `node scripts/prepare-review.mjs`。该脚本仅向全新隔离市场发布 3 条挂单和 2 条需求，不创建订单或扣款。若已有挂单或交易，脚本会退出。

1. 在市场右上角选择「测试买家」，查看样本、评估或发起交易。下单窗口列出锁款前和结清后各自能核对的内容。关掉弹窗即可退出。
2. 检查直传时，买家在「我的交易」开始接收。另开一个标签页切换为「测试卖家」，在同一订单选择「发送数据」。销售表对应 [retail.csv](samples/retail.csv)，商圈客流对应 [traffic](samples/traffic/) 下的两份 CSV，可同时选择这两个文件。脚本没有在你的浏览器保存卖方原件，首次发送需关联文件。餐饮点评按约定交付分析结果，不能把 [reviews.csv](samples/reviews.csv) 本身当结果发送。
3. 对照 AI 匹配时，卖家在「数据工具 → 数据评估」选择 [two-months.csv](samples/two-months.csv)，填写标题「华东便利店月度销售表」，目标需求选择「华东便利店全年销售数据」。该例只有两个月，且一条销售额为空。可选本机 Qwen。已准备好模型文件的机器另开终端运行 `bash market/community/start-llm.sh`，该服务只监听本机 18081 端口。
4. 从左侧导航进入 [xChain 状态](http://127.0.0.1:4178/chain.html)。自动刷新可选 15 秒、30 秒、每分钟或关闭。浏览器在本站记住选择。页面隐藏时暂停定时查询，连接异常时清空当前高度并保留上次成功时间。

## 保存运行配置

可选文件 `.runtime/config.json` 支持 `mode`、`node`、`python` 和 `libcrypto`。最简示例为 `{"mode":"isolated"}`。模式限 `isolated` 或 `demo`，路径可用绝对路径或相对于包根目录的路径。命令行模式以及环境变量 `XCHAIN_BIN`、`XCHAIN_PYTHON`、`XCHAIN_OPENSSL_LIB` 优先。该文件不保存模型密钥、钱包资料、订单或隔离链状态。

## 从源码构建

准备 Node.js、npm、Python 3.12、pip、setuptools 和 wheel，并按 [xChain 节点说明](xchain/01-node/README.md)安装本机 C++ 开发依赖。Intel macOS 复验可参照 [依赖版本清单](scripts/macos-intel-deps.txt)创建 Conda 环境，令 `XCHAIN_DEPS` 指向该环境。macOS 需要 Xcode 命令行工具，清单使用 Clang 18。

```sh
bash scripts/build-apps.sh
XCHAIN_DEPS=/absolute/path/to/native-deps JOBS=4 bash scripts/build-node.sh
XCHAIN_OPENSSL_LIB=/absolute/path/to/libcrypto node start.mjs
```

MindPack 编译为 JavaScript，社区前端直接加载 ES Modules，构建脚本检查语法。SDK 构建 wheel 后装入独立环境。工作台页面共用 `ui/workspace.css` 和 `ui/workspace.js`。钱包构建使用系统 unzip、patch、Python 3、Node.js 22 和 npm 10。Vite 先从 React 源码重建官方发布包并比对全部 10 个文件，随后在临时副本应用联调补丁、重新编译并加入主题和唤起逻辑。任何不匹配都会停止构建。仅修改上游源码进行开发时，在 `wallet/upstream/extension` 内执行上游的 `npm run build` 可生成单独的本地测试版。

### 单独离线构建钱包和复测

首次安装会创建两个隔离环境。市场使用 `.runtime/python`，钱包使用 `.runtime/wallet-python`。两个 SDK 版本号同为 1.0.0rc2，不能用版本号区分。脚本固定钱包包体的完整摘要，安装前验证源码，安装后校验 25 个模块并导入 TeamReader。仅重建钱包环境可执行 `bash scripts/install-wallet-runtime.sh`。

在 Intel macOS 解压副本内完成首次安装后执行下列命令。钱包扩展编译和钱包 API 测试所需的 34 个 npm 归档与 17 个 Python wheel 已随包提供。其他平台需另行准备依赖。完整应用重编所需的工具与依赖见上节。

```sh
shasum -a 256 -c wallet/upstream.sha256
bash scripts/build-wallet.sh
bash scripts/qa/verify-wallet-native.sh
export XCHAIN_OPENSSL_LIB="$PWD/.runtime/lib/libcrypto.3.dylib"
wp=.runtime/wallet-python/bin/python
"$wp" -IB -m unittest discover -s wallet/upstream/sdk/tests
"$wp" -IB wallet/upstream/backend/tests/test_api.py
"$wp" -IB wallet/upstream/edge/test_bridge.py
node wallet/upstream/edge/check.mjs
"$wp" -IB scripts/qa/verify-wallet-backend.py
"$wp" -IB scripts/qa/verify-wallet-api.py
```

后端启动测试只在 127.0.0.1 的 24961 端口空闲时运行，使用临时索引和模拟跟随节点。下一项使用禁用 P2P 的本机节点验证实际索引、转账、超时预留、原交易恢复和重复提交。隔离模式不会自动连接团队链。团队链读账需要已授权并完成同步的独立跟随节点。参见[官方接入说明](wallet/upstream/docs/开发与验证.md)和[R9 联调钱包说明](wallet/RECOVERY.md)。

## 复测

```sh
(cd market/community && node --test)
node --test scripts/runtime-config.test.mjs scripts/qa/mode-matrix.test.mjs
npm --prefix mindpack ci
npm --prefix mindpack test
export XCHAIN_OPENSSL_LIB="$PWD/.runtime/lib/libcrypto.3.dylib"
export XCHAIN_BIN="$PWD/.runtime/node/src/bitcoind"
.runtime/python/bin/python -B -m unittest discover -s xchain/04-sdk-python/tests -v
(cd market/community && ../../.runtime/python/bin/python -B -m unittest discover -s rc2 -v)
```

团队环境补充测试可执行以下命令。扩展订单脚本使用隔离节点，需安装 Playwright，并将 WALLET_QA_CHROME 指向本机 Chrome for Testing 可执行文件。

```sh
python3 -IB scripts/qa/test_team_start.py -v
.runtime/wallet-python/bin/python -IB scripts/qa/test_team_remote.py -v
node scripts/qa/verify-wallet-funding.cjs
```

浏览器复测需要 Chrome 和 Playwright，并使用临时测试身份及仓库示例。配置 `NODE_PATH` 以使脚本能加载 Playwright。SDK、隔离链和浏览器链上测试均使用 OpenSSL 3.5 或更高版本，预编译包内的相对位置为 `.runtime/lib/libcrypto.3.dylib`。

```sh
export XCHAIN_OPENSSL_LIB="$PWD/.runtime/lib/libcrypto.3.dylib"
bash scripts/verify-isolated.sh ui
bash scripts/verify-isolated.sh market
bash scripts/verify-isolated.sh network
```

本地模型可按原社区脚本 [prepare-models.sh](market/community/prepare-models.sh) 和 [start-llm.sh](market/community/start-llm.sh) 独立准备。归档省略模型权重和浏览器。云盘密文流程、签收条件、外部挂单导入参见 [MindPack 联调说明](market/community/MINDPACK.md)。
