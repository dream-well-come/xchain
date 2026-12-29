"""RC2 原件订单的错时交付。仅保存设备公钥和密封的下载资料，不接收文件或明文地址。"""
import json
import re
from cryptography.hazmat.primitives.asymmetric import ec
from terms import require


def _public(value):
    require(isinstance(value, str) and re.fullmatch('04[0-9a-f]{128}', value), '交付公钥格式无效')
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), bytes.fromhex(value))
    except ValueError:
        require(False, '交付公钥无效')


def exchange(db, order, action, data):
    """买家按单绑定设备，卖家只能向该设备投递。seal 返回待与签单一并提交的密封包。"""
    oid = order['id']
    require(order['delivery']=='key' and order['fingerprint'].startswith('dataset-v1:'),
            '仅数据集原件支持云盘密文交付')
    if action=='cloudRequest':
        receiver, draw = data.get('receiver'), data.get('draw')
        _public(receiver)
        require(type(draw) is int and 0<=draw<2**32, '接收参数无效')
        with db:
            db.execute('INSERT OR IGNORE INTO cloud_orders(id,receiver,draw) VALUES(?,?,?)', (oid,receiver,draw))
    row = db.execute('SELECT * FROM cloud_orders WHERE id=?', (oid,)).fetchone()
    if action=='cloudReceiver':
        return dict(receiver=row['receiver'], draw=row['draw']) if row else dict(receiver=None)
    require(row and (row['receiver'],row['draw'])==(data.get('receiver'),data.get('draw')),
            '请使用原接收设备，或取消后重新下单')
    if action=='cloudRequest':
        return dict(cloud=json.loads(row['package']) if row['package'] else None)
    package = data.get('cloud')
    require(isinstance(package,dict) and set(package)=={'sender','iv','cipher'}
            and isinstance(package['iv'],str) and re.fullmatch('[0-9a-f]{24}',package['iv'])
            and isinstance(package['cipher'],str) and 34<=len(package['cipher'])<=(76000 if order.get('proofPolicy') else 8192)
            and len(package['cipher'])%2==0 and re.fullmatch('[0-9a-f]+',package['cipher']),
            '云盘密封包格式无效')
    _public(package['sender'])
    return json.dumps(package)
