# 在 RC2 社区导入外部签发的挂单

普通发布无需 `importTxId`，卖家按 [RC2 社区流程](README.md)在链下签名后立即上架。本文仅适用于已在同一条 xctest2 上签发外部 DATA 挂单的客户端。成交时的备款交易号 `termsTxId` 不能用于导入挂单。

卖家须已通过社区宿主登录，宿主能核对其身份、公开账户和后续签单设备。普通演示模式没有链上导入能力。社区根据交易号和卖家提供的原文核验，单凭链上摘要无法恢复标题、价格或样本。

## 先固定资产与挂单

1. 通过 `GET /api/community` 取得当前卖家 `did` 和链上结算范围。用该身份向 `POST /api/community` 提交 `type: "asset"`，已有同指纹资产可直接复用。请求使用宿主认证和 `Content-Type: application/json`。
2. 对确定性的 STORE ZIP32 计算 `dataset-v1:` 加 64 位小写十六进制摘要。摘要为 `SHA256(UTF8("DataSovereign/dataset-v1") || 0x00 || ZIP 全部字节)`，文件格式见 [fingerprint.js](../src/fingerprint.js)。单份经验可独立打包为一个数据集，整包交易统一用 `bundle`。
3. 在签名前按 [prepare](../src/community.js) 生成最终的 `record`。下表给出 HTTP 输入与挂单正文的关系。

| 正文字段 | 取值 |
| --- | --- |
| type、seller | 固定为 `list`，卖家是登录身份 `did`，必须与请求的 `actor` 和链上 DATA 发布人一致 |
| fingerprint、level | 当前卖家名下的资产指纹，以及资产的 `raw` 或 `processed` 等级 |
| title、summary | 挂单标题可覆盖资产标题，限 80 个 UTF-16 码元。摘要必填，限 500 个码元。文本去首尾空白 |
| tags | 取 `listingTags` 或原资产标签，空列表也要写入。最多 8 个，每个最多 20 个码元，按 [tag-names.js](../src/tag-names.js) 规范化并按首次出现顺序去重 |
| price、mode | 以聪计的正整数字符串，无前导零，符合宿主结算范围。交易模式为 `bundle` |
| license、delivery | 授权为 `use`、`train` 或 `resell`。数据集原件用 `key`，最终结果用 `result`，仅 `link-v1` 地址交易用 `link` |
| evidence | 可选的公开来源证据引用，限 500 个码元，空白时完全省略 |

## 签发无父引用的 DATA

外层对象仅有 `record` 与 `schema` 两个字段，后者固定为 `community/1`。每层对象的 ASCII 键升序排列，保留数组顺序，使用无额外空格、换行或 BOM 的 UTF-8 JSON，中文直接编码。样本、会话信息、`actor`、`importTxId`、私有地址和原件均不进入正文。

以下 Python 片段使用 2026-12-22 候选 SDK。由原客户端核对并提供有效身份的现有凭证、单独的手续费输入和签名设备，并保证同一身份的发布串行执行。签名器对 SDK 构造的交易签字。对正文另签一段消息不能代替链上发布。

```python
import json
from xchain.protocol import Record
from xchain.protocol.guard import IdentityClient

body = json.dumps({"schema": "community/1", "record": record}, sort_keys=True,
                  ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
tx = IdentityClient(client, index).publish(
    did, index.identities[did].credential, fee_coin, signer, Record.data(body), fee)
if not client.preflight(tx).get("allowed"):
    raise ValueError("挂单交易预检失败")
client.broadcast(tx)
# 保存 tx.txid 和完整正文。广播超时先按原交易号对账。
```

以下测试向量含虚构的卖家和数据指纹。代码块内的单行正文不含末尾换行，共 367 字节，SHA-256 为 `1bf1897f7761065acbc4eb64e3e2e38a5d2e6adac0bbe3aed305e00a44cdb55a`。

```json
{"record":{"delivery":"key","fingerprint":"dataset-v1:0101010101010101010101010101010101010101010101010101010101010101","level":"processed","license":"use","mode":"bundle","price":"1000000","seller":"abababababababababababababababababababababababababababababababab","summary":"脱敏摘录","tags":["经验"],"title":"经验包","type":"list"},"schema":"community/1"}
```

旧客户端发布的 `Record.data_hash(dataset_digest)` 只能承诺文件摘要，缺少授权、金额等交易条款。此类记录不能直接导入。卖家可选择普通链下发布。若需通过本接口导入，则须另行授权签发带完整挂单承诺的 DATA。社区不会自动补发。

## 确认后导入

等到节点确认且协议索引认可这笔发布，再以同一卖家会话提交原挂单，额外携带 64 位小写十六进制 `importTxId`。以下示例假定已登记上述资产，变量 `did`、`fingerprint`、`txId` 使用实际值。

```js
const input = {
  type: 'list', actor: did, fingerprint, importTxId: txId,
  title: '经验包', summary: '脱敏摘录', listingTags: ['经验'],
  mode: 'bundle', delivery: 'key', license: 'use', price: '1000000'
}
const response = await fetch('/api/community', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(input)
})
const receipt = await response.json()
if (!response.ok || receipt.status !== 'confirmed' || receipt.txId !== txId) {
  throw new Error(receipt.error || '请核对原交易')
}
```

- 首次导入可另附 `sample`，例如 `{rate:10,unit:"行",total:10,count:1,text:"已脱敏的样本行"}`。仅提交卖家同意公开的内容。样本正文留在社区库，链上 DATA 不证明样本来自原件。买家通过 `POST /api/sample` 提交 `{listingId:txId}` 查看。
- 宿主逐笔核对链上作者、有效身份、无父引用的 DATA、完整正文、转售权及价格。冒名、未确认、已撤块、修改原条款或夹带换版请求均会失败。请保留原交易号重试，删除 `importTxId` 会变成普通发布请求。
- 同一交易、正文与样本重复导入只返回原回执。同一挂单正文已有社区签名记录时，不再接受外部导入。撤块后挂单停止交易，原交易在有效链恢复后重新核验。已换版或撤销的旧单不能通过导入恢复。社区不代替外部客户端重播，导入本身不收取费用。
- 导入只登记交易和展示信息，原件交接、逐单加密、签单和买家付款仍按 [RC2 交易流程](README.md) 执行。已有文件指纹或 DATA 承诺也无法独立证明卖家拥有合法转售权。
