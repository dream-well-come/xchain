"""Offline XCAI protocol checks. Real-node counterpart: 03-protocol/verify_protocol.py."""
from dataclasses import replace
from secrets import token_bytes
import unittest

from xchain import Key, Transaction, TxInput, TxOutput, p2pqh, sha256
from xchain.protocol import Account, Coin, CREDENTIAL, Grant, Payment, ProtocolIndex, Record, Reference, period, split


class ProtocolFormat(unittest.TestCase):
    def test_ref_endianness(self):
        ref = Reference(bytes(range(32)).hex(), 513)
        self.assertEqual(ref.encode(), bytes(range(31,-1,-1)) + b'\x01\x02')
        self.assertEqual(Reference.decode(ref.encode()), ref)
        with self.assertRaises(ValueError):
            Reference("00"*32, 65536)

    def test_data(self):
        for ref in (None, Reference("24"*32, 4)):
            d = Record.data(b"abc", ref)
            self.assertTrue(d.matches(b"abc"))
            self.assertFalse(d.matches(b"xyz"))
            self.assertEqual(d.parent, ref)
            self.assertEqual(Record.parse(d.script), d)
            self.assertEqual(d.encode()[:7], b"XCAI\x01\x20\x00")

    def test_record_boundaries(self):
        for n in (0, 68, 69, 213):
            r = Record(254, bytes(n))
            self.assertEqual(Record.parse(r.script), r)
            self.assertLessEqual(len(r.script), 223)
        with self.assertRaises(ValueError):
            Record(254, bytes(214))

    def test_other_profiles_ignored(self):
        raw = Record.data(b"test").encode()
        for invalid in (b"TEST"+raw[4:], b"XCAI\x02"+raw[5:], raw[:6]+b"\x01"+raw[7:],
                        raw[:6], raw[:7]+b"\x01"+raw[8:], raw[:-1]):
            with self.assertRaises(ValueError):
                Record.decode(invalid)
        with self.assertRaises(ValueError):
            Record.parse(b"\x6a\x4c" + bytes([len(raw)]) + raw)

    def test_cycle(self):
        self.assertEqual([period(n) for n in [1,720,721,1440,1441]], [0,0,1,1,2])
        for n in (0,-1,500000000,True,1.5):
            with self.assertRaises(ValueError):
                period(n)


class ProtocolTemplates(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.keys = [Key.generate() for _ in range(6)]
        cls.phone, cls.computer, cls.card = cls.keys[:3]
        cls.a = Account.public(*(k.pubkey for k in cls.keys[:3]))
        cls.b = Account.public(*(k.pubkey for k in cls.keys[3:]))
        cls.g = Grant(cls.a.keys[0], cls.b.keys[0], cls.a.lock, 100_000, 2, 1440)
        cls.secret = token_bytes(32)
        cls.p = Payment(107, cls.b.keys[0], cls.a.keys[0], cls.a.lock, sha256(cls.secret),
                        split([(cls.b.lock, 201_000), (p2pqh(cls.card.pubkey), 99_000)]), 50_000)

    def coin(self, amount, script, i=0):
        return Coin("a1"*32, i, TxOutput(amount, script))

    def test_account(self):
        self.assertEqual(len(self.a.registration.encode()),72)
        self.assertNotEqual(self.a.lock, self.a.identity_lock)
        self.assertEqual(self.a.delay,1440)
        for d in (720,5040):
            self.assertNotEqual(replace(self.a, delay=d).lock, self.a.lock)
        for d in (719,5041,True):
            with self.assertRaises(ValueError):
                replace(self.a, delay=d)
        with self.assertRaises(ValueError):
            Account((self.a.keys[0],)*3)

    def test_duplicate_registration_and_rewind(self):
        first = Transaction((TxInput("01"*32,0),), (TxOutput(150000,p2pqh(self.phone.pubkey)),)*2)
        idx = ProtocolIndex(accounts=(self.a,))
        idx.connect(88,first)
        one = self.a.register(Coin.at(first), self.phone, 50_000)
        two = self.a.register(Coin.at(first,1), self.phone, 50_000)
        self.assertEqual(Coin.at(one).value, CREDENTIAL)
        idx.connect(89,one)
        idx.connect(89,two)
        self.assertEqual(list(idx.identities),[one.txid])
        self.assertEqual(len(idx.issues),1)
        idx.rewind(88)
        self.assertFalse(idx.issues or idx.identities)
        idx.connect(89,two)
        self.assertEqual(list(idx.identities),[two.txid])
        with self.assertRaises(ValueError):
            idx.connect(89,two)

    def test_migration_inventory(self):
        before = self.coin(4000,self.a.lock)
        after = self.coin(4000,self.a.lock,1)
        inventory = self.a.migration((before,after), before, ("pending",))
        self.assertEqual(inventory["remaining_amount"],4000)
        self.assertEqual(inventory["remaining"],(after,))
        self.assertEqual(inventory["unsettled"],("pending",))
        with self.assertRaises(ValueError):
            self.a.migration((after,), before)

    def test_wrong_credential(self):
        with self.assertRaises(ValueError):
            self.a.register(self.coin(150_000,p2pqh(self.card.pubkey)),self.card,50_000)
        with self.assertRaises(ValueError):
            self.a.publish(self.coin(99_999,self.a.identity_lock),self.coin(50000,self.a.lock,1),
                           self.phone, Record.data(b""),50000)
        with self.assertRaises(ValueError):
            self.a.transition("fa"*32, self.b, self.coin(CREDENTIAL,self.a.identity_lock),
                              self.coin(40000,self.a.lock,1),self.coin(50000,p2pqh(self.phone.pubkey),2),
                              self.phone,50000,phase="rotate",signers=(self.computer,self.card))

    def test_debit_and_reset(self):
        grant = self.g.advance(500_000,self.b.lock,90_000,10_000,714,720)
        self.assertEqual(grant.available(720), 0)
        self.assertEqual(grant.available(721), 100_000)
        second = grant.advance(400_000,self.b.lock,61_000,2000,721,721)
        self.assertEqual((second.day,second.spent),(1,63_000))
        self.assertEqual(second.redeem[13:], self.g.redeem[13:])
        self.assertNotEqual(grant.lock, second.lock)
        self.assertIsNone(self.g.advance(100_000,self.b.lock,99_999,1,720,720))

    def test_confirmed_zero_fee_grant_replay_and_rewind(self):
        # Synthetic confirmed inputs. The index does not validate block membership or signatures.
        funding = Transaction((TxInput("01"*32, 0),), (TxOutput(150_000, self.a.lock),))
        auth = self.g.create(Coin.at(funding), self.phone, 50_000, account=self.a)
        index = ProtocolIndex(accounts=(self.a,), grants=(self.g,))
        index.connect(718, funding)
        index.connect(719, auth)
        original = index.authorizations[auth.txid]
        coin = Coin.at(auth)
        self.assertEqual((original.status, original.coin.value), ("active", 100_000))
        successor = replace(self.g, spent=40_000)
        debit = Transaction((coin.input(),), (TxOutput(40_000, self.b.lock),
                            TxOutput(60_000, successor.lock)), locktime=719, expiry=720)
        self.assertEqual(debit.fee([coin.prevout]), 0)
        index.connect(720, debit)
        active = index.authorizations[auth.txid]
        self.assertEqual(active.status, "active")
        self.assertEqual(active.coin, Coin.at(debit, 1))
        self.assertEqual((active.grant.available(720), active.grant.available(721)), (60_000, 100_000))
        final = Transaction((active.coin.input(),), (TxOutput(60_000, self.b.lock),),
                            locktime=720, expiry=721)
        index.connect(721, final)
        exhausted = index.authorizations[auth.txid]
        self.assertEqual((exhausted.status, exhausted.coin), ("exhausted", None))
        self.assertFalse(index.issues)
        index.rewind(720)
        self.assertEqual(index.authorizations[auth.txid], active)
        index.rewind(719)
        self.assertEqual(index.authorizations[auth.txid], original)
        index.connect(720, debit)
        self.assertEqual(index.authorizations[auth.txid], active)
        self.assertFalse(index.issues)

    def test_grant_sender_still_requires_positive_fee(self):
        coin = self.coin(100_000, self.g.lock)
        for fee in (0, -1):
            with self.assertRaises(ValueError):
                self.g.advance(coin.value, self.b.lock, 40_000, fee, 720, 720)
            with self.assertRaises(ValueError):
                self.g.spend(coin, self.keys[3], self.b.lock, 40_000, fee, 720, 720)
        signed, successor = self.g.spend(coin, self.keys[3], self.b.lock, 40_000, 1_000, 720, 720)
        self.assertEqual((signed.fee([coin.prevout]), successor.spent), (1_000, 41_000))

    def test_invalid_grant_spend(self):
        for start,end in ((1,1),(101,100),(100,107),(720,721),(1440,1441)):
            with self.assertRaises(ValueError):
                self.g.advance(400_000,self.b.lock,1000,5000,start,end)
        with self.assertRaises(ValueError):
            self.g.advance(400_000,self.b.lock,100_000,1,200,200)
        with self.assertRaises(ValueError):
            replace(self.g,recipient=self.a.lock).advance(400_000,self.b.lock,1000,5000,2,2)
        with self.assertRaises(ValueError):
            self.g.revoke(self.coin(400_000,self.g.lock),self.keys[3],5000)

    def test_split(self):
        self.assertEqual(self.p.principal,300_000)
        for values in ([],[(self.a.lock,0)],[(self.a.lock,1),(self.a.lock,20)],
                       [(b"\x6a",100)],[(self.b.lock,1.1)]):
            with self.assertRaises(ValueError):
                split(values)
        recipient = self.p.payments[0]
        self.assertNotEqual(replace(self.p,payments=(recipient,)).output,self.p.output)

    def test_payment(self):
        lock = self.p.create(self.coin(400_000,self.a.lock), self.phone, 50_000, account=self.a)
        self.assertTrue(self.p.accepts(lock,107))
        self.assertFalse(self.p.accepts(lock,108))
        coin = Coin.at(lock)
        claim = self.p.claim(coin,self.keys[3],self.secret)
        refund = self.p.refund(coin,self.phone)
        self.assertEqual((claim.inputs[0].sequence, claim.expiry, refund.locktime), (6,143,143))
        self.assertEqual(claim.outputs[:-1], self.p.payments)
        self.assertEqual(refund.outputs[0].amount,self.p.principal)
        self.assertEqual(Record.parse(claim.outputs[-1].script).parent,coin.ref)
        self.assertEqual(Transaction.parse(claim.serialize()),claim)
        with self.assertRaises(ValueError):
            self.p.claim(coin,self.keys[3],b"abc")
        with self.assertRaises(ValueError):
            replace(self.p,wait=5)
        with self.assertRaises(ValueError):
            replace(self.p,margin=4)
        with self.assertRaises(ValueError):
            self.p.refund(coin,self.card)


if __name__ == "__main__":
    unittest.main()
