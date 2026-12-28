"""Single-domain team deployment. Only the independent claim process opens claim.key."""
from contextlib import closing
import json
import os
from pathlib import Path
import resource
import secrets
import sqlite3
import stat

from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from xchain import Client, sha256
from xchain.team import GENESIS, TeamReader
from remote import ANCHOR, Remote
from terms import require
from web_proof import team_origin, valid_port


def _private(path, *, directory=False):
    st = path.lstat()
    correct = stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode) and st.st_nlink == 1
    require(correct and st.st_uid == os.getuid() and not st.st_mode & 0o077,
            '服务数据须为当前用户独占的普通文件或目录，不允许链接')
    return path


def _home(name, create):
    root = Path(os.environ.get(name, ''))
    require(root.is_absolute() and root.resolve() == root and root != Path.home().resolve(),
            f'请设置独立的绝对路径 {name}')
    if create:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    return _private(root, directory=True)


def _database(path):
    for suffix in ('', '-journal', '-shm', '-wal', '.lock'):
        file = path.with_name(path.name + suffix)
        if file.exists() or file.is_symlink():
            _private(file)


class ClaimKey:
    def __init__(self, seed):
        self.key = MLDSA44PrivateKey.from_seed_bytes(seed)
        self.pubkey = b'\x01' + self.key.public_key().public_bytes_raw()

    def sign(self, digest, network='xctest2'):
        require(network == 'xctest2' and type(digest) is bytes and len(digest) == 32, '领款签名域无效')
        return self.key.sign(digest, context=b'XCHAIN-xctest2-tx-v1') + b'\x41'


def _write(path, data):
    with path.open('xb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def configure(*, claim=False, initialize=False):
    """Create exactly one new installation or verify an existing origin/key binding."""
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    require('WEB3AI_PUBLIC_ORIGIN' in os.environ and valid_port() and os.getenv('WEB3AI_PLUGIN') == 'team'
            and not os.getenv('WEB3AI_TEAM') and os.getenv('WALLET_ISOLATED', '0') == '0',
            '服务器仅支持指定 HTTPS 域名的团队钱包模式')
    site = team_origin().decode()
    root = _home('WEB3AI_LITE_HOME', initialize)
    manifest, database = root / 'seed.json', root / 'chain.db'
    if claim or initialize:
        vault = _home('WEB3AI_CLAIM_HOME', initialize)
        require(root != vault and root not in vault.parents and vault not in root.parents,
                '领款目录与交易目录必须互相独立')
        key, storage = vault / 'claim.key', vault / 'operator.db'
        _database(storage)
    else:
        require('WEB3AI_CLAIM_HOME' not in os.environ, '网页进程不可配置领款密钥目录')
    if initialize:
        require(not any(root.iterdir()) and not any(vault.iterdir()), '仅可初始化两个空目录，禁止覆盖旧密钥或数据')
        material = secrets.token_bytes(64)
        public = ClaimKey(material[:32]).pubkey
        _write(key, material)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('CREATE TABLE seed_scope(origin TEXT PRIMARY KEY, pubkey BLOB NOT NULL)')
            db.execute('INSERT INTO seed_scope VALUES (?,?)', (site, public))
        _write(manifest, json.dumps(dict(origin=site, pubkey=public.hex(), keyHash=sha256(material).hex())).encode())
        return
    config = json.loads(_private(manifest).read_bytes())
    public = bytes.fromhex(config['pubkey'])
    require(config['origin'] == site and len(public) == 1313 and public[0] == 1, '部署域名或领款公钥不匹配')
    _database(database)
    with closing(sqlite3.connect(_private(database).as_uri()+'?mode=ro', uri=True)) as db:
        require(db.execute('SELECT origin, pubkey FROM seed_scope').fetchall() == [(site, public)],
                '交易数据库与本站配置不匹配')
    if not claim:
        return root, public
    material = _private(key).read_bytes()
    require(len(material) == 64 and sha256(material).hex() == config['keyHash'], '领款密钥文件不匹配')
    signer = ClaimKey(material[:32])
    require(signer.pubkey == public, '领款密钥与本站不匹配')
    return root, signer, storage, AESGCM(material[32:])


class LocalFollower(Client):
    """Use a walletless local follower with the SDK's authenticated team tunnel checks."""
    def __init__(self):
        cookie = Path(os.environ['WEB3AI_FOLLOWER_COOKIE'])
        rpc = int(os.getenv('WEB3AI_FOLLOWER_RPC', '42832'))
        peer = int(os.getenv('WEB3AI_FOLLOWER_PEER', '24680'))
        require(cookie.is_absolute() and cookie.resolve() == cookie and 1024 <= rpc <= 65535,
                '请指定本机跟随节点的私有认证文件与 RPC 端口')
        super().__init__(rpc, cookie=_private(cookie), genesis=GENESIS)
        self.reader = TeamReader(rpc, cookie=cookie, peer_port=peer)

    def rules(self):
        rules = self.reader.rules()
        require(rules['next_height'] > 2073 and self.reader.call('getblockhash', 2073) == ANCHOR
                and self.reader.call('getbestblockhash') == rules['tip'], '团队链检查点或链尖不匹配')
        return rules

    def call(self, method, *args):
        require(method in ('getbestblockhash','getblockhash','getrawmempool','getnetworkinfo','getmempoolinfo',
                           'gettxout','getrawtransaction','testmempoolaccept','sendrawtransaction'), '节点接口不可用')
        if method == 'sendrawtransaction':
            self.rules()
        return super().call(method, *args)

    def close(self):
        pass  # The SDK opens one HTTP connection per request.


def transport():
    if any(name in os.environ for name in ('WEB3AI_FOLLOWER_COOKIE','WEB3AI_FOLLOWER_RPC','WEB3AI_FOLLOWER_PEER')):
        return LocalFollower()
    return Remote()
