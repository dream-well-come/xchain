# 社区与 xChain 双节点联调

2026-12-16 实测。**当前基础版本不能直接完成生产交易闭环。** 通过社区既有接口接入实验宿主和挂单脚本后，两版节点均能完成真实签名、广播、分账、出块、第二节点复核和回滚。加密交付与按次分析在同一测试进程内完成。未使用真实资金，未连接外网节点，也未改动两个上游仓库的源码。

## 环境与结论

基线为 [xchain 8200f8c](https://github.com/chocolateJL/xchain/tree/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0)，使用 JS SDK 和 Python 浏览器解析器。[仓库说明](https://github.com/chocolateJL/xchain/blob/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0/README.md#L105)指定的集成分支与克隆时远端 HEAD 不同，因此分别启动两组同版节点。没有混跑版本。

| 每组独立从创世块启动 | 集成分支 [xchain/main · ef81d8a](https://github.com/chocolateJL/xchain-node/tree/ef81d8a58828a7ab07f59c4099db81bba9fcb279) | 默认分支 [xchain/w3-bench · f26a454](https://github.com/chocolateJL/xchain-node/tree/f26a454b2c5fb133878758dd94e9a8b527d1d6a8) |
| --- | --- | --- |
| 两节点最终高度 / 链尖 | 422 / 一致 | 422 / 一致 |
| SDK 测试，含 3 项真实节点测试 | 28 通过，0 跳过 | 28 通过，0 跳过 |
| 社区业务入块 / 独立扫块复核 | 11 / 11 | 11 / 11 |
| 重新签名的错误付款 | 7 笔全部被脚本拒绝 | 7 笔全部被脚本拒绝 |
| 普通 P2PQH 收款下限 | 3,829 聪 | 582 聪 |
| 6 种样例价格单独作为收款输出预检 | 全部被拒 | 78、465 被拒，620、775、1,080、1,240 通过 |
| 交易哈希、区块、手续费和原始结果 | [main.txt](main.txt) | [w3-bench.txt](w3-bench.txt) |

两版均使用 [xcpriv 私有开发网](https://github.com/chocolateJL/xchain/blob/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0/spec/networks.md)，低难度 SHA-256d 出块。上游此提交的主网参数仍为预留。本次未测公开网络、RandomX、吞吐量、节点全量 C++ 测试或生产最终性。社区原有测试另跑 60 项，全部通过。

## 实际经过的路径

[联调入口](verify.mjs)调用已有的 [数据评估](../src/assessment.js)、[社区服务](../src/community.js)、[SQLite 需求板](../src/board.js) 和 [信誉计算](../src/reputation.js)。未加载 AI，未使用演示回执。两组得到相同结论。

1. 买家发 60,000 聪预算的需求。卖家选择两条记录的 CSV，按文件字节取 SHA-256，检查质量、敏感信息、摘要、匹配和市场参考。命中 1 条需求，成交样本初始为零。保存资产元数据，签名挂单、发布声明，链下提交报价，买家确认。
2. SDK 使用一次性 ML-DSA-44 密钥。[实验宿主](market-host.mjs)执行预检和广播，先返回 `pending`。出块后从另一个节点核查活跃分支、块内位置、前序输出、签名、收款脚本、金额和实际手续费。未确认时拒绝交付和评价。
3. 整包成交 50,000 聪，卖家收 45,000，示例客户端收 5,000。另退卖家挂单时锁入的 10,000 聪。第二节点撤销付款块后再次阻止交付，恢复原块后模拟通道离线，付款保持已确认、交付保持未完成。重试成功后 AES-256-GCM 解密，逐字节比对原件并验证指纹。重复交付被拦截。双方互评，被评方回复一次，重复评价和回复均被拦截。
4. 同一买家按次购买两次，每次付卖家 20,000 聪，无抽佣。第二笔使用第一笔续挂的输出。按交易编号分别核对销售额合计 400 和门店数 2。原始行标记、私密请求、文件名和链下需求编号未出现在公开记录或交易字节中。
5. 卖家的信誉为 `(5×50000 + 3×20000 + 4×20000) / 90000 = 4.33`。第二节点撤销最后一条评价后为 4.43，恢复后为 4.33。只作展示。用另一个指纹查询同类整包成交，样本中位数 50,000 聪。
6. [独立扫描](scan.py)从第二节点的高度 0 扫到 114，调用上游 [parse_block](https://github.com/chocolateJL/xchain/blob/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0/explorer/xc_explorer/parse.py)，自行追踪 UTXO。从原始块找到 2 次挂单、1 次声明、3 笔购买、4 条评价、1 条回复。逐条核对交易号、区块和位置、类型、付款输入地址、内容哈希和手续费。随后 SDK 的钱包、多签、代币测试继续出块至 422。

### 费用为何会影响业务

本次固定 2 聪/字节，付款采用一个普通签名输入和一个挂单输入。以下是实际输入减输出，价格、锁定额和网络费分别计量。

| 操作 | 笔数 | 每笔字节 | 每笔网络费（聪） |
| --- | ---: | ---: | ---: |
| 挂单 | 2 | 3,967 | 7,934 |
| 声明 | 1 | 3,929 | 7,858 |
| 整包分账付款 | 1 | 4,319 | 8,638 |
| 按次无佣付款 | 2 | 4,187 | 8,374 |
| 评价 | 4 | 3,925 | 7,850 |
| 回复 | 1 | 3,924 | 7,848 |

三次购买合计 90,000 聪，付款交易网络费合计 25,386 聪。连同挂单、声明、互评和回复，11 笔网络费共 **88,360 聪**，由不同发送方承担。单次 20,000 聪付款的网络费占价格 41.87%。续挂中的 10,000 聪仍锁在合约里。金额、抽佣和锁定额都是实验取值，费率和交易大小也会变动。

## 直接接入会在哪里失败，如何改

### 1. 金额和数据大小先在应用层拦截

- [社区金额校验](../src/community.js)接受正整数字符串。[SDK 的 buildPayment](https://github.com/chocolateJL/xchain/blob/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0/sdk/js/src/wallet.js#L95-L144)对代币和找零考虑粉尘，普通收款仍可签出 78 聪。两版的 `sendrawtransaction` 均实际返回 `dust`。预检 100,000 聪单收款通过，改为 99,922 + 78 即失败。按[旧策略](https://github.com/chocolateJL/xchain-node/blob/f26a454b2c5fb133878758dd94e9a8b527d1d6a8/src/policy/policy.cpp#L19-L41)是 `3 × (46 + 148)`，按[集成版 D17](https://github.com/chocolateJL/xchain-node/blob/ef81d8a58828a7ab07f59c4099db81bba9fcb279/src/policy/policy.cpp#L19-L45)是 `46 + 3783`，均按节点默认粉尘费率 1 聪/字节计算。这是节点中继策略，不能当作全网共识或所有输出类型的统一下限。
- 建议先锁定集成版。让报价接口返回每个实际输出、费率、预计字节数、网络费和最终扣款。挂单、付款前分别校验最小输出，签名后再用目标节点 `testmempoolaccept`。小额抽佣可由客户端明示免收或重新报价。按次过低可提供多次包报价，保留逐笔权益和消耗记录，明确这会改变一用一付的结算语义。未获用户同意不得改价或合并。
- [节点统计所有 OP_RETURN 的完整脚本长度](https://github.com/chocolateJL/xchain-node/blob/ef81d8a58828a7ab07f59c4099db81bba9fcb279/src/policy/policy.cpp#L150-L166)。两版实测 223 字节通过、224 被拒，单次推入最多 220 字节内容。把本轮两份公开挂单直接转成 JSON 分别达 374、377 字节，预检均被拒。分成同一交易内的多个输出也不会扩大总额度。

### 2. 定义能由第三方复核的开放格式

实验在 `OP_RETURN` 中写入 `DS1/类型 + NUL + SHA-256(JSON) + 可选文件指纹 + 可选关联交易号`。挂单脚本占 75 字节。完整公开记录只在内存，扫描器能发现承诺和验证已知副本，无法从哈希还原价格、授权、评价分数和正文。当前地址临时代替身份，尚无稳定 DID。

建议给协议固定版本、网络标识、字段顺序、字节序和规范编码。挂单内至少保留指纹、卖方身份引用、条款版本、计价与交付方式、价格和内容哈希。购买绑定挂单版本及当前未花费输出、买方和本次结算条件。将可重放计算信誉必需的成交引用、评分、作者身份及回复引用纳入短记录。较长公开文字按哈希存取、验证和备份，规定副本缺失的展示与恢复。若要求完整评价文本永久上链，需另定分片格式、重组规则及费用。私密分析请求、原文、密钥和存储路径不放入公开协议。

### 3. 合约能约束付款，不能单独证明成交或交付

[实验合约](contract.mjs)用 P2SH32、[原生输出检查指令](https://github.com/chocolateJL/xchain-node/blob/ef81d8a58828a7ab07f59c4099db81bba9fcb279/src/script/interpreter.cpp#L2086-L2158)和签全部输出的付款输入。固定挂单在输入 0，输入总数为 2，逐项检查输出金额和脚本。整包成交退回挂单 UTXO，按次成交原额续挂。每组 7 笔负例都重新签了有效签名，少付或漏分账触发 `OP_NUMEQUALVERIFY`，错误收款地址或未续挂触发 `OP_EQUALVERIFY`。

**两项关键反例均只做预检，没有广播。** 分账正确但去掉购买记录，实验脚本仍放行。指向不存在交易的评价承诺，基础节点也放行。节点接受付款或数据载体仅说明符合当前交易校验和中继规则。可按以下顺序补足业务约束。

1. 收紧模板或使用双方签署的订单，绑定买家、订单版本、收款输出、成交记录及找零，按已选模板强制履约。保留零抽佣交易路径。实验中的两种费率在挂单时固定，正式版应允许客户端在下单时提出零佣或分账方案，由双方明确确认，不能按交付种类固定收费。
2. 增加卖家授权撤单和超时取回。当前未成交或续挂的 10,000 聪缺少取回路径，单一续挂输出还会造成并发买家竞争。售罄或冲突时重新取最新状态，禁止自动重复扣款。实验的整包一次成交即下架也是测试选择。
3. 索引器只采信活跃链中花费合法挂单、金额脚本和身份都吻合的成交。按 `(网络, 成交, 作者身份)` 去重评价，每条评价只接收一条被评方回复，以块高和块内位置确定顺序。若要求节点直接阻止重复使用评价资格，可验证每方一枚一次性可花费的评价凭证，另计凭证持有和花费成本。
4. 以上基本付款约束已用现有脚本验证，无需为了这项分账先改共识。未验证完整合约、代付、代理限额、身份恢复或交易原子性，不应将实验脚本用于真实资产。

### 4. 把确认和交付分开维护

- [网页演示](../demo/adapter.js)的预置样例交付只改内存标志。自行发布的本地文件已有独立的 [WebRTC 加密传输](../README.md#发布样例与交付)，订单及结算仍为模拟。[isConfirmed](../src/trade.js)只检查快照字段。正式宿主应实现 `submit / snapshot / deliver`，钱包签名后广播，跟踪交易池、入块、失败和重组。按目标网络和风险设交付确认门槛，放行前重查区块哈希、挂单花费和付款条件。本次用一确认和第二节点的 `invalidateblock / reconsiderblock` 检验同一块撤销与恢复，未测试竞争链重打包。
- 业务宿主目前只重放本轮已知事件。持久化索引须按块维护可逆变更，回滚时同步撤回成交、评价、信誉和市场样本，重新入块按新位置识别。上游 [Indexer.sync](https://github.com/chocolateJL/xchain/blob/8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0/explorer/xc_explorer/indexer.py#L286-L305) 代码中，本地索引高度超过目标时提前返回。接入时应区分主动指定较低扫描上限与节点实际回退，对后者回退到共同祖先，节点落后或不一致时暂停交付。本轮使用原始块解析器，未启动 PostgreSQL 索引服务。
- 按设计文档 §4.2、§4.3，交换通道与不交付处置仍待定。建议先实现设备间加密通道，绑定成交号、买家接收密钥和内容指纹，保存签收凭据，按成交号幂等重试。只给结果时在卖家侧执行限定任务。明确向用户区分已付款、待交付、已签收和交付失败。若要求未交付可退款，需单独设计限时锁款、释放条件与退款分支。密钥披露本身不能证明数据质量或分析结果正确，已经给出的明文也不能随回滚收回。

## 复现

需要 Node.js 24、Python 3、完整 xchain 仓库（包括 `explorer`）和可执行的 xchain-node `bitcoind`。本机用 Node.js 24.24.0 和 Python 3.9.6。从 WEB3AI 根目录执行下列命令。将 base 指向已准备好的构建目录后可复跑，两次各自启动与关闭一对节点。

```bash
base=/path/to/your/xchain-build
export LC_ALL=C XCHAIN_SDK="$base/xchain/sdk/js"
XCHAIN_NODE="$base/main18/src/bitcoind" node community/integration/verify.mjs
XCHAIN_NODE="$base/w318/src/bitcoind" node community/integration/verify.mjs
(cd community && node --test)
```

[启动器](xcpriv.mjs)仅启动回环地址的全新 `-xcpriv -txindex=1` 节点，核验网络和创世块，使用一次性凭据及密钥，退出时关闭节点并清理测试链。不需要传入现有 RPC、钱包或助记词。结果中的交易号和区块哈希每次不同，历史哈希不在公共浏览器中。成功时看到 11 条独立复核记录、28 项 SDK 测试通过、两节点同链尖，进程退出码为 0。脚本按上述固定提交检查策略，升级后如边界变化需先核实再改断言。

### 从源代码重新准备

临时目录可能随系统清理。若已有其他构建，直接替换 `XCHAIN_SDK` 和 `XCHAIN_NODE` 的绝对路径即可。以下在新的独立目录中准备本次提交，需有相应仓库的读取权限。

```bash
git clone https://github.com/chocolateJL/xchain.git xchain
git -C xchain checkout --detach 8200f8c61be6369d4cbd85a613b2edfdb5b2c5f0
git clone https://github.com/chocolateJL/xchain-node.git node-main
git -C node-main checkout --detach ef81d8a58828a7ab07f59c4099db81bba9fcb279
git clone https://github.com/chocolateJL/xchain-node.git xchain-node
git -C xchain-node checkout --detach f26a454b2c5fb133878758dd94e9a8b527d1d6a8
(cd xchain/sdk/js && pnpm install --ignore-scripts --lockfile=false --registry https://registry.npmjs.org/)
```

本轮 SDK 依赖的 5 个包已与仓库 `package-lock.json` 的 SHA-512 核对。Linux 可参考[上游构建环境](https://github.com/chocolateJL/xchain-node/blob/ef81d8a58828a7ab07f59c4099db81bba9fcb279/.github/workflows/xchain-ci.yml#L32-L55)编译 `bitcoind`。本轮在 Intel macOS 13 用 Command Line Tools 和 conda-forge 临时依赖构建。以下为对应的构建选项，完成后将上述 `base` 换成此目录的绝对路径。

```bash
micromamba create --no-rc -y -p "$PWD/deps" -c conda-forge cmake=4.0.3 ninja pkg-config \
  libboost-devel=1.85 gmp libevent=2.1.13 openssl zlib clang=18 clangxx=18 libcxx=18 libcxx-devel=18
export PATH="$PWD/deps/bin:$PATH" PKG_CONFIG_PATH="$PWD/deps/lib/pkgconfig"
export LC_ALL=C CMAKE_PREFIX_PATH="$PWD/deps" SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
build_xcpriv_node() {
  cmake -S "$1" -B "$2" -GNinja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_CXX_FLAGS_RELEASE=-O0 -DCMAKE_C_FLAGS_RELEASE=-O1 \
    -DBUILD_BITCOIN_WALLET=OFF -DBUILD_BITCOIN_QT=OFF -DBUILD_BITCOIN_ZMQ=OFF \
    -DBUILD_BITCOIN_SEEDER=OFF -DENABLE_TEST=OFF -DENABLE_UPNP=OFF -DENABLE_NATPMP=OFF -DENABLE_MAN=OFF \
    -DOPENSSL_ROOT_DIR="$PWD/deps" -DGMP_ROOT="$PWD/deps" -DPython_EXECUTABLE=/usr/bin/python3 \
    -D__IS_NATIVE_BUILD=1 -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_C_COMPILER=/usr/bin/clang -DCMAKE_CXX_COMPILER="$PWD/deps/bin/clang++" \
    -DCMAKE_OSX_SYSROOT="$SDKROOT" -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0 \
    -DEvent_event_LIBRARY="$PWD/deps/lib/libevent_extra.dylib" \
    -DCMAKE_CXX_STANDARD_LIBRARIES="$(/usr/bin/clang -print-resource-dir)/lib/darwin/libclang_rt.osx.a $PWD/deps/lib/libevent_core.dylib" &&
    ninja -C "$2" -j3 bitcoind
}
build_xcpriv_node node-main main18
build_xcpriv_node xchain-node w318
```

本机系统 Clang 14 缺少所需的 C++ 标准库能力，改用 Clang++ 18，并补上系统编译器运行库。初次构建同时链接完整 libevent 与拆分的 libevent_core，出现单个 RPC 请求长时间等待的问题。用同一套 `libevent_extra + libevent_pthreads + libevent_core` 重新链接后，两版均通过。可用 `otool -L` 检查。以上是本机构建处理，不更改节点协议。
