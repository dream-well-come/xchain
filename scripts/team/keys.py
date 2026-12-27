"""Dedicated xctest2 test accounts; secrets stay on the Mac, outside release files."""
import ctypes as ct
import json, os, secrets, sys
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PrivateKey
from xchain import address
from xchain.protocol import Account
from market import Wallet
ROOT=Path(__file__).resolve().parents[2]
HOME=Path(os.environ['WEB3AI_HOME']).resolve()
ROLES={'seller':'团队测试卖家','buyer':'团队测试买家','refund':'到期退款验收账户'}
def private():
    os.umask(0o077)
    HOME.mkdir(mode=0o700,parents=True,exist_ok=True)
    if HOME.stat().st_uid!=os.getuid() or HOME.stat().st_mode&0o077:raise PermissionError('验收目录须私有')
def write(name,item):
    path=HOME/name
    with path.open('x',encoding='utf8') as f:
        json.dump(item,f,ensure_ascii=False,indent=2)
        f.flush();os.fsync(f.fileno())
def read(name):
    p=HOME/name
    if not p.is_file() or p.is_symlink() or p.stat().st_mode&0o077 or p.stat().st_uid!=os.getuid():raise PermissionError(name)
    return json.loads(p.read_bytes())
def seed(account,create=False):
    if sys.platform!='darwin':raise OSError('Requires macOS Keychain')
    service=b'org.web3ai.community.xctest2.R9'
    api=ct.CDLL('/System/Library/Frameworks/Security.framework/Security')
    label=account.encode()
    fields=(None,len(service),service,len(label),label)
    n=ct.c_uint32()
    buf=ct.c_void_p()
    rc=api.SecKeychainFindGenericPassword(*fields,ct.byref(n),ct.byref(buf),None)
    if rc==-25300 and create:
        data=secrets.token_bytes(32)
        if api.SecKeychainAddGenericPassword(*fields,32,data,None):raise PermissionError('无法创建测试钱包')
        return seed(account)
    if rc:raise PermissionError('请在钥匙串授权本机测试钱包')
    try:
        if n.value!=32:raise ValueError('invalid test wallet')
        return ct.string_at(buf,n.value)
    finally:api.SecKeychainItemFreeContent(None,buf)
class Signer:
    def __init__(self,name,create=False):
        self.key=MLDSA44PrivateKey.from_seed_bytes(seed(name,create))
        self.pubkey=b'\1'+self.key.public_key().public_bytes_raw()
    def sign(self,digest,network='xctest2'):
        if network!='xctest2' or type(digest)!=bytes or len(digest)!=32:raise ValueError('invalid signing domain')
        return self.key.sign(digest,context=b'XCHAIN-xctest2-tx-v1')+b'\x41'
def accounts(create=False):
    private()
    result={}
    for role,name in ROLES.items():
        keys=[Signer(role+'/'+k,create) for k in ['spend','computer','recovery']]
        result[role]=Wallet(name,Account.public(*(k.pubkey for k in keys)),keys[0],None)
    observed={role:dict(address=address(w.signer.pubkey),keys=[k.hex() for k in w.account.keys]) for role,w in result.items()}
    if create and not (HOME/'profiles.json').exists():write('profiles.json',observed)
    if read('profiles.json')!=observed:raise ValueError('测试账户描述不匹配')
    return result
