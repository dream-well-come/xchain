"""Separate, persistent claimant. A QA-only option withholds just one known refund fixture."""
import sys, json, os
from keys import Signer, read, private, HOME
from remote import Remote
from xchain.protocol import Account
from claimant import serve
from terms import require
def main():
    private()
    require(sys.argv[1:] in ([],['--qa-refund']),'invalid option')
    op=Signer('claimant')
    require(op.pubkey.hex()==read('operator.json'),'领款签名器不匹配')
    ids=read('identities.json')
    profiles=read('profiles.json')
    descriptors=[Account(tuple(bytes.fromhex(k) for k in row['keys'])) for row in profiles.values()]
    def qa_pause(oid,body):
        order=json.loads(body)
        if order['buyer']!=ids['refund'] or order['seller']!=ids['seller']:return False
        if not (HOME/'team-trade-receipt.json').exists():return False
        target=read('team-trade-receipt.json')
        return (target.get('mode')=='--team' and order['amount']=='1000000'
                and target.get('orders',{}).get('refund',{}).get('id')==oid
                and order['listingId']==target.get('listing'))
    serve(HOME/'claim.sock',HOME/'chain.db',Remote(),descriptors,op,HOME/'operator.db',
          pause_test_order=qa_pause if sys.argv[1:] else None,interval=6,team_health=True)
if __name__=='__main__':main()
