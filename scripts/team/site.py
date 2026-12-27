"""Authenticated team provider. Only application sessions cross SSH; no keys leave this computer."""
from contextlib import contextmanager
from pathlib import Path
import sys,os
sys.path.insert(0,str(Path(__file__).resolve().parent))
from remote import Remote,ANCHOR,CHECKPOINT
from keys import accounts,HOME,read
from claimant import exclusive, request
from terms import require, Policy
from market import Market
from chain import Chain
from team_funds import Funds

@contextmanager
def connect():
    require(os.environ.get('WEB3AI_TEAM')=='1','需要明确启用团队链')
    roles=accounts()
    ids=read('identities.json')
    require(set(ids)==set(roles) and len(set(ids.values()))==3,'钱包配置不完整')
    wallets={ids[k]:w for k,w in roles.items()}
    db=HOME/'chain.db'
    sock=HOME/'claim.sock'
    public=bytes.fromhex(read('operator.json'))
    require(request(sock)['pubkey']==public.hex(),'领款方身份不匹配')
    client=Remote()
    require(client.call('getblockhash',102)==CHECKPOINT and client.call('getblockhash',2073)==ANCHOR,'团队锚点不一致')
    with exclusive(db):
        chain=Chain(client,db,[w.account for w in wallets.values()])
        market=Market(chain,wallets,public,lambda **data:request(sock,**data),Policy())
        market.team_funds={did:Funds(chain,w) for did,w in wallets.items()}
        for did,w in wallets.items():
            require(chain.index.identities[did].account==w.account,'原身份与钱包不匹配')
    def session(registered):
        require(type(registered)==str and registered in wallets,'会话失效')
        return registered
    try:
        yield market,db,session
    finally:
        chain.close()
        client.close()
