"""Team xctest2 market and independent claimant for the Lite wallet plugin."""
from contextlib import contextmanager
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ADAPTER = Path(os.environ.get('WEB3AI_TEAM_ADAPTER', str(HERE)))
if not ADAPTER.is_absolute() or not (ADAPTER/'remote.py').is_file():
    raise SystemExit('请指定可信团队适配器目录')
sys.path[:0] = [str(HERE.parents[1]/'market/community/rc2'), str(ADAPTER), str(HERE)]
from remote import Remote, ANCHOR, CHECKPOINT
from keys import Signer, read, HOME
from claimant import exclusive, request, serve
from chain import Chain
from market import Market, Wallet
from xchain.protocol import Account
from terms import require, Policy


def private_home():
    root = Path(os.environ['WEB3AI_LITE_HOME'])
    require(root.is_absolute() and root.is_dir() and not root.is_symlink()
            and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077
            and root.resolve() != HOME.resolve(), '请设置独立的私有 Lite 团队目录')
    return root


@contextmanager
def team():
    client = Remote()
    try:
        client.rules()
        require(client.call('getblockhash',102)==CHECKPOINT and client.call('getblockhash',2073)==ANCHOR,
                '团队链检查点不一致')
        yield client
    finally:
        client.close()


@contextmanager
def connect():
    require(os.getenv('WEB3AI_PLUGIN')=='team' and os.getenv('PORT')=='4178'
            and os.getenv('WEB3AI_TEAM')!='1', '仅支持团队插件入口 4178')
    root = private_home()
    database, sock = root/'chain.db', root/'claim.sock'
    public = bytes.fromhex(read('operator.json'))
    require(request(sock)['pubkey']==public.hex(), '独立领款方不匹配')
    # A read-only placeholder for the anonymous snapshot. No device keys or funding.
    did = read('identities.json')['seller']
    account = Account(tuple(map(bytes.fromhex,read('profiles.json')['seller']['keys'])))
    with team() as client:
        with exclusive(database):
            chain = Chain(client,database,[account])
            wallets = {did:Wallet('访客',account,None,None,supports_data=True)}
            market = Market(chain,wallets,public,lambda **data:request(sock,**data),Policy())
        try:
            yield market,database,None
        finally:
            chain.close()


if __name__=='__main__':
    require(sys.argv[1:]==['--claim'],'需指定 --claim')
    root = private_home()
    with team() as client:
        signer = Signer('claimant')
        require(signer.pubkey.hex()==read('operator.json'),'独立领款人不符')
        serve(root/'claim.sock',root/'chain.db',client,[],signer,root/'operator.db',interval=6,team_health=True)
