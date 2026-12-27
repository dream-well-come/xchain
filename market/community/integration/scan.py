"""从第二节点逐块读取，不接收 JS 宿主的事件表、交易 ID 或密钥。仅识别本实验的格式。"""
import json
import os
import sys

sys.path.insert(0, sys.argv[1])
from xc_explorer.node import Node
from xc_explorer.parse import address_of, block_hash, parse_block


def scan(node):
    assert node.getblockchaininfo()["chain"] == "xcpriv"
    utxos, events = {}, []
    previous = bytes(32)
    for height in range(node.getblockcount() + 1):
        block = node.getblockhash(height)
        raw = bytes.fromhex(node.getblock(block, 0))
        header, txs = parse_block(raw)
        assert block_hash(raw).hex() == block and header.prev_hash == previous
        previous = bytes.fromhex(block)
        for index, tx in enumerate(txs):
            spent = [] if tx.is_coinbase else [utxos.pop((i.prev_txid, i.prev_vout)) for i in tx.inputs]
            for n, out in enumerate(tx.outputs):
                utxos[tx.txid, n] = out
                script = out.script
                if not spent or len(script) < 3 or script[0] != 0x6a:
                    continue
                start = 3 if script[1] == 0x4c else 2
                data = script[start:]
                if len(data) == script[start - 1] and data.startswith(b'DS1/'):
                    kind, payload = data[4:].split(b'\0', 1)
                    events.append(dict(id=tx.txid.hex(), block=block, height=height, index=index,
                                       type=kind.decode(), digest=payload[:32].hex(),
                                       did=address_of(spent[-1].script, "xcpriv"),
                                       fee=sum(i.value for i in spent) - sum(o.value for o in tx.outputs)))
    return events


print(json.dumps(scan(Node(os.environ["XCHAIN_RPC"], timeout=15))))
