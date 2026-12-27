"""Explicit read-only adapter for the RC2 team node via its one loopback peer."""
from .network import NetworkError
from .rpc import Client

GENESIS = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'
CHECKPOINT = 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'


class TeamWaiting(NetworkError):
    """No live peer or synchronization still in progress."""


class TeamReader(Client):
    """Use only with the team's authenticated SSH tunnel. Never a signing endpoint."""
    reads = frozenset(('getnetworkinfo','getpeerinfo','getblockchaininfo','getxchainrules',
                       'getblockhash','getbestblockhash','getblock','gettxout','getrawtransaction'))

    def __init__(self, port, *, cookie, peer_port=24690, timeout=30):
        if type(peer_port) is not int or not 1024 <= peer_port <= 65535 or peer_port == port:
            raise ValueError('invalid local tunnel endpoint')
        super().__init__(port, cookie=cookie, network='xctest2', genesis=GENESIS, timeout=timeout)
        self.peer = '127.0.0.1:' + str(peer_port)

    def call(self, method, *args):
        if method not in self.reads:
            raise NetworkError('team reader is read-only')
        return super().call(method, *args)

    def rules(self):
        rules = super().rules()
        info = self.call('getnetworkinfo')
        peers = self.call('getpeerinfo')
        if info.get('networkactive') is not True or not peers:
            raise TeamWaiting('disconnected')
        if len(peers) != 1 or info.get('connections') != 1:
            raise NetworkError('one team tunnel required')
        peer = peers[0]
        if peer.get('addr') != self.peer or peer.get('inbound') is not False:
            raise NetworkError('unexpected team endpoint')
        if not peer.get('subver') or not peer.get('version'):
            raise TeamWaiting('peer handshake')
        if 'XCR2Team102119' not in peer.get('subver',''):
            raise NetworkError('unexpected team endpoint')
        # synced_* is the last common history reported by this peer. The
        # local producer can legitimately be ahead of that announcement.
        chain = self.call('getblockchaininfo')
        h = rules['next_height'] - 1
        if (h < 102 or chain.get('initialblockdownload') is not False
                or chain.get('blocks') != h or chain.get('headers') != h
                or chain.get('bestblockhash') != rules['tip']
                or not 102 <= peer.get('synced_headers', -1) <= h
                or not 102 <= peer.get('synced_blocks', -1) <= h
                or peer.get('startingheight',-1) > h):
            raise TeamWaiting('team synchronization in progress')
        if self.call('getblockhash',102) != CHECKPOINT:
            raise NetworkError('wrong RC2 team history')
        if self.call('getbestblockhash') != rules['tip']:
            raise TeamWaiting('tip changed')
        return rules

