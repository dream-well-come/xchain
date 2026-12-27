from unittest import TestCase, mock
from xchain import Client,NetworkError
from xchain.team import GENESIS, CHECKPOINT, TeamReader, TeamWaiting
from xchain.protocol.local import anchor

class TestTeam(TestCase):
    def setUp(self):
        self.r=TeamReader(41832,cookie='unused')
        self.tip='3a'*32
        self.peer=dict(addr='127.0.0.1:24690',subver='/Bitcoin Cash Node:29.2.0(XCR2Team102119)/',
                       version=80000,inbound=False,synced_headers=121,synced_blocks=120,startingheight=102)
        self.chain=dict(initialblockdownload=False,blocks=122,headers=122,bestblockhash=self.tip)
        self.info=dict(connections=1,networkactive=True)
        self.peers=[self.peer]
        self.pinned=CHECKPOINT
        self.genesis=GENESIS
        self.latest=self.tip
        def query(method,*a):
            if method=='getblockhash':return self.pinned if a[0]==102 else self.genesis
            return dict(getnetworkinfo=self.info,getpeerinfo=self.peers,getblockchaininfo=self.chain,
                        getbestblockhash=self.latest,
                        getxchainrules=dict(signature_context='XCHAIN-xctest2-tx-v1',network='xctest2',
                            profile='xchain-v1-testnet2',pq_active=True,expiry_active=True,
                            genesis=GENESIS,pq_check_points=48000,expiry_version=0x58430001,
                            vm_budget_active=True,transaction_bytes=None,script_bytes=None,
                            pq_unlock_bytes=None,tip=self.tip,next_height=123))[method]
        m=mock.patch.object(Client,'call',side_effect=query)
        m.start()
        self.addCleanup(m.stop)

    def test_local_producer_may_lead(self):
        self.assertEqual(anchor(self.r),(122,self.tip))
    def test_normal_mode_offline_only(self):
        with self.assertRaises(NetworkError):anchor(Client(41832,cookie='unused',genesis=GENESIS))
    def test_disconnect(self):
        self.peers.clear()
        with self.assertRaises(TeamWaiting):anchor(self.r)
    def test_await_handshake(self):
        self.peer['subver']=''
        with self.assertRaises(TeamWaiting):anchor(self.r)
    def test_single_endpoint(self):
        self.peers.append(self.peer.copy())
        with self.assertRaises(NetworkError):anchor(self.r)
    def test_wrong_checkpoint(self):
        self.pinned='bc'*32
        with self.assertRaises(NetworkError):anchor(self.r)
    def test_wrong_genesis(self):
        self.genesis='a1'*32
        with self.assertRaises(NetworkError):anchor(self.r)
    def test_stale_headers(self):
        self.chain['headers']=124
        with self.assertRaises(TeamWaiting):anchor(self.r)
    def test_stale_response(self):
        self.latest='cc'*32
        with self.assertRaises(TeamWaiting):anchor(self.r)
    def test_wrong_peer(self):
        for k,bad in [('addr','127.0.0.1:1234'),('inbound',True),('subver','/other/')]:
            with self.subTest(k=k),mock.patch.dict(self.peer,{k:bad}):
                with self.assertRaises(NetworkError):anchor(self.r)
    def test_writes_refused(self):
        for m in ['generatetoaddress','stop','sendrawtransaction','invalidateblock']:
            with self.assertRaises(NetworkError):self.r.call(m)
    def test_bad_ports(self):
        for v in [None,0,41832,-1,True,65536]:
            with self.assertRaises(ValueError):TeamReader(41832,cookie='unused',peer_port=v)

