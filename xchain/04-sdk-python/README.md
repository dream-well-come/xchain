# xChain Python 开发包 1.0.0rc2

> **2026-12-22 增补**　[接入和自检](integration.md) · [身份与索引](../03-protocol/identity.md) · [付款与费用](../03-protocol/payment.md)。两个版本的包名与版本号相同。用本次提交的源码在新环境中构建。示例里的底层构造方法只展示编码和脚本。涉及身份的操作需要先按有效链历史做归属预检。

使用 Python 3.9 或更高版本。签字示例需本地可信的 OpenSSL 3.5 或更高版本。若系统默认链接到旧库，可以把 `XCHAIN_OPENSSL_LIB` 设为已有 libcrypto 动态库的绝对路径。Python 包不会代为下载该库。

在仓库根目录运行以下示例。它们无需访问节点，协议示例仅使用内存中的临时材料。

```bash
PYTHONPATH="$PWD/04-sdk-python" python3 -B 04-sdk-python/examples/vectors.py
PYTHONPATH="$PWD/04-sdk-python" python3 -B 04-sdk-python/examples/protocols.py
```

如需离线构建安装文件，先备好 Python 的 setuptools、wheel、venv 与 pip。下面为独立目录的构建方法。

```bash
RUN="$(mktemp -d)"
bash 04-sdk-python/build-wheel.sh "$RUN/dist"
python3 -m venv "$RUN/env"
"$RUN/env/bin/python" -IB -m pip install --no-index --no-deps "$RUN"/dist/*.whl
"$RUN/env/bin/python" -IB 04-sdk-python/examples/protocols.py
```

[八模块约定](../03-protocol/) · [参考实现](xchain/protocol/) · [本机演练环境](../05-testnet/)

## 编写首个转账

[真实节点示例](examples/verify_node.py)从空白 xctest2 开始。测试模式下先出 102 块，取成熟奖励，在第 103 块核验三种交易。若使用已有隔离节点，由调用方提供它的本地 RPC 端口、Cookie 文件路径、创世块哈希和持有测试资金的签名器。无需在源码中存放任何密钥。

```python
from xchain import Client, Transaction, TxInput, TxOutput, address_script


def prepare(port, cookie_path, genesis_hash, txid, vout, destination, fee, signer, confirm):
    client = Client(port, cookie=cookie_path, genesis=genesis_hash)
    rules = client.rules()
    prev = client.get_output(txid, vout)
    if prev is None or type(fee) is not int or not 0 < fee < prev.amount:
        raise ValueError("核对可用余额和手续费")
    # 示例将这个输出按扣费后的全部余额转给指定地址。
    tx = Transaction([TxInput(txid, vout)],
                     [TxOutput(prev.amount - fee, address_script(destination))],
                     expiry=rules["next_height"] + 5)
    # confirm 由钱包提供，向用户展示并核对本笔交易。
    if confirm(tx, destination, prev.amount - fee, fee) is not True:
        raise ValueError("用户未确认")
    signed = tx.sign(0, prev, signer)
    return client, signed, client.preflight(signed)
```

仅在用户已确认、预检允许并再次核对交易无误时调用 `client.broadcast(signed)`。广播超时时先按 `signed.txid` 查询当前节点和有效链，避免重复提交。过期时不自动重签。重建前先核对每次尝试和原资金的状态，参见[付款核对](../03-protocol/payment.md)。

## 接口速查

| 接口 | 行为 |
|---|---|
| `Key.generate()` | 生成一次性内存钥匙，程序退出后不可恢复。正式设备托管需另行接入。 |
| `key.pubkey`、`key.sign(digest, network)` | 签名器适配接口。公钥含算法编号 01，签名含签名范围字节 41（十六进制）。 |
| `verify(pubkey, digest, signature, network)` | 用对应网络签名标签及 ML-DSA-44 验证交易摘要签名。 |
| `address(pubkey)`、`script_address(redeem)` | 编码 P2PQH、P2SH32 地址。默认网络为 xctest2，前缀为 xctesttwo。 |
| `address_script(addr)` | 校验前缀、大小写及校验和，返回支付脚本。 |
| `TxInput(txid, vout, script, sequence)` | 交易编号使用通常显示顺序的十六进制文本，序列化自动转换线序。 |
| `TxOutput(amount, script)` | 金额为原生币的整数最小单位。每币 100,000,000 个单位。 |
| `Transaction(inputs, outputs, locktime, expiry, version)` | 不变对象，正截止高度自动选择扩展版。若按高度限制最早入块，至少一个输入的 sequence 必须非终值。 |
| `tx.serialize()`、`Transaction.parse(raw)` | 原生币交易与字节串互转，暂不解码通证输出。 |
| `tx.sighash(i, prevout, script_code)` | 默认签全部交易内容。P2SH32 时校验赎回脚本与原锁相符。 |
| `tx.sign(i, prevout, key)` | 签署 P2PQH 输入并验证本地结果，返回新交易。 |
| `tx.fee(prevouts)` | 根据对应的全部原输出和新输出复核差额。调用方需核验所给原输出与链上一致。 |
| `Client.rules()` | 核验签名标签、目标网络、扩容和到期规则。指定 genesis 时还会核验创世块。 |
| `client.get_output(txid, vout)` | 当前节点视图中的原生币输出，已花费或不存在时返回 None。 |
| `client.preflight(tx)`、`client.broadcast(tx)` | 核对到期条件和转发大小，询问节点是否接收。广播成功返回交易编号。普通节点超转发上限应改连获准的大交易节点。 |
| `client.status(tx, block_hash=...)` | 返回 pending、confirmed、detached 或 unknown，另报确认数和是否已过最后允许高度。建议提供曾确认的区块哈希。 |
| `client.call(method, *args)` | 本机底层 RPC，按位置传入参数。小数响应使用 Decimal，传入币值时使用十进制字符串。 |

网络参数支持 xctest2、xcpriv 和 regtest。其余网络直接拒绝。SDK 签名器仅实现签全部内容的默认方式，节点的签名范围选择不变。创建不带截止字段的交易使用版本 2。显式带零截止字段使用 `version=TX_EXPIRY_VERSION, expiry=0`，正截止高度所在块仍能入块。普通付款的 `expiry` 不会自动添加等待条件。

## 八个模块如何组合

| 协议 | Python 入口 |
|---|---|
| 身份 | `IdentityClient.register(...)` 核对登记并创建凭证，`ProtocolIndex` 跟踪延续 |
| 账户 | `Account.pay`、`IdentityClient.transition`、`Account.migration` |
| 授权 | `Grant.create`、`revoke` |
| 交易 | `Transaction`、`Coin.at`、`fund` |
| 条件支付 | `Payment.create`、`claim`、`refund` |
| 多方分账 | `split([(script, amount), ...])` |
| 周期限额 | `Grant.spend`、`available`、`period` |
| 公开记录 | `IdentityClient.publish`、`Record.data`、`Record.parse`、`Reference`、`ProtocolIndex.rewind` |

涉及金额的模板使用明确的输入和手续费，需自行列明找零。额度周期从第 1 块开始，每 720 块重算。只有在确认状态经节点核对后才应更新本地授权余额。交易已过截止高度与交易此前已经确认可以同时成立。撤块后需按有效链重新计算。
