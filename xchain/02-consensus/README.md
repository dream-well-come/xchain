# xChain Testnet 2 共识规范（V1 演练候选）

本说明只适用于 2026-12-20 RC2 的 `xchain-v1-testnet2` 候选，描述本包 [BCHN 分支源码](../01-node/node/src/) 在默认激活配置下的行为。以下源码路径均相对该目录。网络参数见 [network.json](../05-testnet/network.json)，源码清单见 [SOURCE.sha256](../SOURCE.sha256)。

**容量的关键区别**　普通交易与顶层脚本均取消独立的共识字节上限。每笔交易仍须完整装入当时允许的区块，且每个输入、每笔交易、整个区块都要通过相应资源检查。节点还可以对进入交易池的未确认交易施加更严格的本地策略。

## 1. 链身份、创世与生效高度

| 项目 | 本候选取值 |
| --- | --- |
| 网络参数、目录、地址前缀 | `-xctest2`、`xctest2`、`xctesttwo` |
| 消息魔数、磁盘魔数，按字节顺序 | `d3 4f b8 72`、`a7 45 62 9d` |
| 默认 P2P、RPC 端口 | 41833、41832，演练无内置 DNS 或固定种子节点 |
| 创世区块 ID，按 RPC 显示顺序 | `514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e` |
| 创世 Merkle 根，按 RPC 显示顺序 | `0ca994872d2130115a077d8829d8fa60d7cecc3303e59d477bce31226b53038a` |
| 创世版本、时间、难度位、nonce | 1、1797584400（2026-12-18 09:00 UTC）、`0x1d00ffff`、0 |
| 创世交易 | 只含一笔 coinbase，唯一输出为 50 测试币、脚本 `OP_RETURN`，不可花费。完整区块共 204 字节 |
| 交易签名上下文 | ASCII `XCHAIN-xctest2-tx-v1`，区分大小写，无末尾 NUL |

用 [genesis.py](../05-testnet/genesis.py) 重建并逐字节比对 [genesis.hex](../05-testnet/genesis.hex)。创世只作演练锚点。启动必须指定独立的数据目录，核对 `xchain-v1.id`、创世和网络。此版本的守护程序仅允许 `xctest2`、`xcpriv` 和 `regtest`。后两者用于回归，链状态和签名上下文独立。不可复用旧链目录或将旧网节点混入本轮。

创世为高度 0。从高度 1 开始，默认启用 P2SH、BIP34、CLTV、CSV、FORKID、规范交易排序、最小压入、纯压入解锁脚本、清栈、签名次数限制、原生代币规则、P2SH32、ABLA、2025 与 2026 虚拟机规则、PQ 签名和到期高度。数项源码参数为 0，是因为判断对象为父块高度。继承的 2027 升级默认未安排在可达的时间激活。

源码依据为 `chainparams.cpp` 中的 `CXChainTestParams` 和 `CXChainTest2Params`，以及 `chainparamsbase.cpp`、`bitcoind.cpp`、`consensus/activation.cpp`、`validation.cpp::GetNextBlockScriptFlags`。

## 2. 区块头、工作量与难度

区块头沿用 BCHN 的 80 字节格式。按顺序写入版本 4 字节、父块 ID 32 字节、Merkle 根 32 字节、时间 4 字节、nBits 4 字节、nonce 4 字节。整数字段按小端序，哈希按内部 32 字节写入，与 RPC 显示的十六进制字节顺序相反。区块 ID 是区块头的双 SHA-256。区块内交易 ID 也取完整序列化交易的双 SHA-256。

1. 高度 1 起要求区块版本至少为 4。时间严格大于父块的过去时间中位数 MTP，计算时包含父块，最多取 11 块，排序后取下标 `数量 // 2`。节点暂时拒收超过其校准时间 7,200 秒的区块。
2. 用 RandomX v1 标准配置计算同一 80 字节的工作量证明。创世使用全零的 32 字节种子。高度 `h >= 1` 使用本分支祖先区块 ID 的内部字节，祖先高度为 `max(0, (h - 65) // 2048) * 2048`。因此 1 至 2112 使用创世 ID，2113 至 4160 使用第 2048 块的 ID。
3. nBits 必须等于下述 ASERT 计算值。解出的目标 T 必须为正、无溢出、至多为 `2^224 - 1`。把 RandomX 的 32 字节结果按无符号小端整数解释，右移 32 位后必须小于等于 T。每个区块计入的链工作量仍为 `floor(2^256 / (T + 1))`，按有效分支累计工作量选链。
4. ASERT 锚定创世高度、时间和 nBits，目标间隔 120 秒，半衰期 3,600 秒。无超时最小难度豁免。计算高度 h 的目标仅使用父块时间 t 和锚点，不用候选块自己的时间。

下列伪代码中的 `trunc` 向零截断，`>>` 对有符号数作算术右移。须保留中间精度、移位和取整次序，最后按 BCHN Compact 格式压缩。

```text
T0 = SetCompact(0x1d00ffff)
e  = trunc((t - 1797584400 - 120*h) * 65536 / 3600)
k  = e >> 16
f  = e - k*65536
q  = 65536 + ((195766423245049*f + 971821376*f*f + 5127*f*f*f + 2^47) >> 48)
T  = clamp(floor(T0*q * 2^(k-16)), 1, 2^224 - 1)
nBits = GetCompact(T)
```

高度 1 的验算值为 `e = -2184`、`q = 128086`、`nBits = 0x1d00fa2a`。源码见 `pow.cpp::CalculateASERT`、`pow_randomx.cpp`、`chain.cpp::GetBlockProof` 和 `validation.cpp::ContextualCheckBlockHeader`。

## 3. 区块体、金额与 UTXO

- 区块头后写入 CompactSize 编码的交易数及完整交易列表。首笔且仅首笔为 coinbase，输入脚本为 2 至 100 字节，以脚本整数编码的本块高度开头。其余交易按 txid 数值严格递增，拒绝重复。Merkle 根按该顺序计算，节点检查重复导致的 Merkle 歧义。
- 节点先登记全块输出，再检查输入和花费，所以同块有依赖的普通交易也按 txid 排序。输入与输出不能为空。普通输入须引用存在、可花费且未用过的输出，禁止空前序引用、重复输入及重复花费。原生代币另按 `consensus/tokens.cpp` 校验。coinbase 输出最早可在产生高度加 100 的块内花费。
- 金额采用最小单位整数，1 测试币等于 100,000,000 最小单位。沿用 `MAX_MONEY = 21,000,000 * COIN` 的范围检查，适用于单项金额、单笔输入和输出总和、费用等。输入总额必须覆盖输出总额，差额是费用。块内累计费用同样受范围检查。
- 高度 h 的补贴上限以最小单位计算，`n = h // 1,050,000`，当 n 小于 64 时取 `5,000,000,000 >> n`，否则取 0。coinbase 输出总和不得高于当块补贴加手续费。按此公式累计各期名义补贴上限，含不可花费的创世名义补贴，合计 104,999,999.8845 测试币。这个推算与单笔金额范围是两个不同的量，实际可花费数量还受创世、少领及销毁等影响。本候选不定义主网发行安排。

源码见 `amount.h`、`consensus/consensus.h`、`consensus/tx_check.cpp`、`consensus/tx_verify.cpp`、`validation.cpp` 的 `GetBlockSubsidy`、`ContextualCheckBlock` 和 `ConnectBlock`。

## 4. 交易格式与时间窗口

从高度 1 开始，交易序列化长度至少 65 字节。定长整数用小端序。变长计数和字节串长度均用规范 CompactSize。

| 顺序 | 编码 |
| --- | --- |
| 1 | `nVersion`，int32，仅允许 1、2、`0x58430001`（1480785921） |
| 2 | 输入数。每个输入依次为前序 txid 内部 32 字节、输出下标 uint32、解锁脚本长度和字节、nSequence uint32 |
| 3 | 输出数。每个输出为金额 int64、锁定字节串长度和字节。带原生代币的输出沿用 BCHN 的代币前缀编码 |
| 4 | `nLockTime`，uint32 |
| 5 | 仅 `0x58430001` 版本追加 `nExpiryHeight`，uint32。即使值为 0 也必须写这 4 字节 |

普通版本没有到期字段。扩展版本的 0 表示不设到期高度。非零 E 允许打包的最后一个高度为 E，候选高度大于 E 时拒绝，返回 `bad-txns-expired`。交易池用下一高度判断，链尖推进时会清除已过期交易和后代。撤块后应按新链重新检查输入和有效期。

`OP_TXEXPIRYHEIGHT`（`0xbf`）压入当前交易声明的 E，缺省为 0。该指令不提供当前链高。到期不自动执行退款、释放其他 UTXO 或触发合约。

`nLockTime` 为 0 或所有输入的 nSequence 都为 `0xffffffff` 时不做绝对时间锁限制。其余情况下，小于 500,000,000 的锁定值必须严格小于区块高度，更大的值必须严格小于父块 MTP。版本 2 和扩展版本还检查 BIP68 相对锁。nSequence 第 31 位为 1 时忽略相对锁，否则用低 16 位表示等待量，第 22 位为 0 时按高度差，为 1 时按 512 秒的 MTP 时间差计算。另需满足脚本的 CLTV、CSV 等条件。

例如存在非最终输入，绝对锁定高度为 102、到期高度为 103，且相对锁及其他条件均满足，则只能在第 103 块打包。即使所有输入都为最终序号，非零到期高度仍生效。

源码见 `primitives/transaction.h`、`consensus/tx_verify.cpp`、`script/interpreter.cpp`、`validation.cpp`。编码参考见 [Python 交易实现](../04-sdk-python/xchain/transaction.py)。

## 5. 签名与脚本

PQ 规则仅启用 ML-DSA-44 作为交易验签算法。无验签操作的脚本仍按自身条件执行。旧的 CHECKSIG、CHECKMULTISIG、CHECKDATASIG 及各自 VERIFY 变体均禁用，即使出现在未执行的分支内也会失败。

| 对象 | 编码与行为 |
| --- | --- |
| 公钥栈元素 | `01` 算法字节加 1,312 字节原始公钥，共 1,313 字节。其他算法号当前无效 |
| 非空签名栈元素 | 2,420 字节原始签名加 1 字节签名哈希类型，共 2,421 字节 |
| `OP_CHECKPQSIG`（`0xbd`） | 依次取签名和栈顶公钥，成功压入真。空签名仍检查公钥编码，结果为假。非空签名验证失败直接使脚本失败 |
| `OP_CHECKPQSIGVERIFY`（`0xbe`） | 验签后要求结果为真并移除该结果 |
| P2PQH | `OP_DUP OP_SHA256 <SHA256(完整公钥元素)> OP_EQUALVERIFY OP_CHECKPQSIG`。解锁脚本依次压入签名和公钥，均用 PUSHDATA2。完整普通输入为 3,783 字节 |
| P2SH32 | `OP_HASH256 <双 SHA-256(赎回脚本)> OP_EQUAL`。赎回脚本作为最后一个解锁栈元素，仍受单值限制 |

地址采用 CashAddr，SDK 对 P2PQH、P2SH32 分别使用版本字节 `0x23`、`0x0b` 配 32 字节散列。地址是对锁定脚本的客户端编码。节点实际验证交易里的脚本。这两种模板的解锁脚本只允许压入数据，执行完毕须只余一个真值。实现其他继承模板时，还须对照 `script/interpreter.cpp::VerifyScript` 的完整分支。

### 签名摘要

签名类型低五位取 ALL（1）、NONE（2）或 SINGLE（3），必须置 FORKID（`0x40`）。可加 UTXOS（`0x20`）或 ANYONECANPAY（`0x80`），两者不得同时使用。参考 SDK 使用 `0x41`，其范围小于节点支持的组合。

以下各个 H 都表示双 SHA-256，序列拼接不带额外元素个数。签署第 i 个输入时，按以下顺序串接字段，再对整体取 H。用该 32 字节摘要作为纯 ML-DSA-44 的消息，单独传入本网络的签名上下文。

```text
nVersion || hashPrevouts || [hashUtxos] || hashSequence ||
outpoint[i] || [tokenPrefixAndData] || CompactSize(len(scriptCode)) || scriptCode ||
spentValue[i] || nSequence[i] || hashOutputs || nLockTime ||
[nExpiryHeight] || uint32(sighashType)
```

- `hashPrevouts` 为全部前序引用的 H，ANYONECANPAY 时改为 32 字节零。仅 UTXOS 类型插入 `hashUtxos`，它是按输入顺序串接全部被花费输出序列化结果的 H。
- `hashSequence` 在 ALL 且未置 ANYONECANPAY 时为全部序号的 H，其他情况为 32 字节零。
- 仅本输入花费代币输出时插入其代币前缀和数据。scriptCode 从最近一次执行的 CODESEPARATOR 之后至当前脚本末尾，未遇到分隔符时取整个当前脚本。保留签名字节。被花费金额按 int64 写入。
- `hashOutputs` 在 ALL 时取全部输出的 H。SINGLE 且存在同下标输出时取该输出的 H。其余情况为 32 字节零。只有扩展版本插入到期高度。签名类型在摘要内写为 uint32，在签名栈元素末尾只写 1 字节。

源码见 `consensus/pq_domain.h`、`script/pqsig.cpp`、`script/sigencoding.cpp`、`script/interpreter.cpp::SignatureHash` 和 [SDK 地址编码](../04-sdk-python/xchain/address.py)。节点使用可移植实现做区块验签。交易池可用的加速路径不改变共识。

## 6. 动态区块容量与验证预算

### 6.1 区块字节上限 B

使用 BCHN 的 ABLA。创世状态包含实际大小 204、控制量 C 与弹性缓冲 R，二者各为 16,000,000 字节。求下一块上限时，用父块状态和父块实际大小 S，所有除法均向下取整。乘除须保留中间精度。

```text
A = 192 * min(S, C + R) // 128
if A > C:
    D = A - C
    offset = ((192 * R // 128) * D) // ((192 * (C + R) // 128) - C)
    C1 = C + (D - offset) // 37938
else:
    C1 = max(16000000, C - (C - A) // 37938)
R1 = max(16000000, R - R // 37938 + 10 * max(0, C1 - C))
C1 = min(C1, epsilonMax)
R1 = min(R1, betaMax)
B  = max(32000000, min(2000000000, C1 + R1))
```

`epsilonMax` 与 `betaMax` 用 `consensus/abla.cpp::Config::SetMax` 的 64 位安全边界。记录下一块实际大小及 C1、R1 作为分支状态。B 的下限是 32,000,000 字节，另有 2,000,000,000 字节的区块绝对上限。实际区块的 80 字节头、交易数量编码、coinbase 和所有普通交易合计不可超过 B。链重组后使用新分支父块的状态重算。

### 6.2 整块额外校验工作量

对每笔普通交易 t，令 L 为其完整序列化长度，N 为输入数。全块累加下式，coinbase 不计入，累计值不得超过 `2 * B`，超过时拒绝并返回 `bad-blk-validation-budget`。

```text
W(t) = sum(各输入所花费输出的 scriptPubKey 字节数)
       + max(0, L - 1000000) * (N - 1)
```

这里的 1,000,000 是重复处理的计费起点。单输入交易的第二项为 0。命中脚本缓存不免除该预算。独立的验签次数上限仍为每笔 3,000 次、每块 `B // 141` 次。B 为 32,000,000 时全块上限为 226,950 次。

### 6.3 每输入执行预算

同一输入的解锁、锁定和可能的赎回脚本共用计数。令 `U = 41 + len(scriptSig) + max(0, len(所花费输出的 scriptPubKey) - 10000)`。

| 项目 | 区块共识 | 默认标准交易池 |
| --- | --- | --- |
| 综合执行点数 | 至多 `min(64000000, 800 * U)` | 同一上限，哈希计费较高 |
| 哈希迭代次数 | 至多 `min(524288, 7 * U // 2)` | 至多 `min(524288, U // 2)` |
| 每次哈希迭代成本 | 64 点 | 192 点 |
| 每次 PQ 验签成本 | 48,000 点，另计相关哈希及指令 | 相同 |
| 单个数据值 | 32 MiB，即 33,554,432 字节 | 相同，另受交易池大小策略约束 |
| 累计压入字节 | 48 MiB，即 50,331,648 字节 | 相同 |
| 大整数操作数 | 最多 10,000 字节，特定操作另有约束 | 相同 |
| 主栈、备用栈、函数表合计 | 最多 1,000 项 | 相同 |
| 控制栈深度、函数标识长度 | 最多 100 层、7 字节 | 相同 |

综合点数为基础操作成本、哈希成本和验签成本之和。每条解析的指令基础收费 100 点，压入结果按字节追加，复制结果即使随后弹出仍累计。乘法等指令另按解释器逐项计费。一个长度为 m 字节的哈希消息计 `1 + (m + 8) // 64` 次，双轮哈希再加 1 次。旧验签成本 26,000 点仅为保留的计量常量，本网络已禁用对应验签指令。以上点数均为确定性验证单位，与手续费、实际耗时、机器内存分开计算。

源码见 `consensus/capacity.h`、`consensus/consensus.h`、`consensus/abla.cpp`、`validation.cpp::RepeatedInputBytes`、`script/vm_limits.h`、`script/script_metrics.h` 与 `script/interpreter.cpp`。旧常量 10,000、20,000、1,000,000 仍有历史、计量或读写用途。判断字节上限时须看实际执行分支。

## 7. 本地策略、协议层与升级边界

- 普通节点默认按 100,000 字节转发。大交易演练节点显式设 `-xchainrelaybytes=32000000`，这个值不会随 ABLA 自动增长。节点还会检查标准脚本、费率、尘埃、祖先链和交易池空间等条件。交易池初筛要求 `L + 81 + 65 <= B`，打包时还要计入实际区块开销。矿工可设置更小的本地出块目标。
- `getxchainrules` 返回针对下一块的参数。`script_bytes`、`pq_unlock_bytes`、`transaction_bytes` 为 null 表示无独立字节上限。`next_block_bytes`、`next_block_validation_bytes` 分别给出 B、2B。`standard_transaction_bytes` 只代表查询节点的标准交易策略。转发被拒不直接决定包含该交易的区块能否被接受。
- XCAI 记录、账户、授权、恢复、锁款和分账由[开放协议](../03-protocol/README.md)定义。链上执行实际脚本并检查 UTXO，客户端解释记录。参考协议载荷限制和 SDK 支持的签名类型不会收窄共识。
- 演练使用默认激活表。当前候选对 PQ、到期高度、升级 11 和 12 的非零覆盖作启动限制。xctest2 同时拒绝指定升级 9、10 的激活高度及 Axion、2027 的激活时间。正式发行前需复核所有共识配置入口和发布参数。未来变更必须定义历史激活边界、重放、UTXO 存储、交易池重验和 ABLA 状态处理，当前没有已安排的下一次规则切换。

> 本页节选候选版的规则说明，调整了公开目录引用。未收录内部验收材料。涉及资金、签名及钥匙的设计需要独立专家审查。
